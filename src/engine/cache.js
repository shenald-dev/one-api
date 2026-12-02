// Advanced Tiered Hybrid Cache: Canonical Exact Match + Sub-Linear 64-bit SimHash & 4-Band LSH Semantic Cache
const crypto = require('crypto');

function extractShingles(text) {
  if (!text || typeof text !== 'string') return new Set();
  // Normalize accents and support international Unicode characters (Latin, CJK, Cyrillic, Arabic, etc.)
  const normalized = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const shingles = new Set();
  if (!normalized) return shingles;

  // Word unigrams
  const words = normalized.split(' ');
  for (const w of words) {
    if (w.length > 0) shingles.add(`w:${w}`);
  }

  // Character 2-grams and 3-grams with full Unicode code point support
  const chars = Array.from(normalized);
  for (let i = 0; i <= chars.length - 2; i++) {
    shingles.add(`c2:${chars[i]}${chars[i + 1]}`);
  }
  for (let i = 0; i <= chars.length - 3; i++) {
    shingles.add(`c3:${chars[i]}${chars[i + 1]}${chars[i + 2]}`);
  }

  return shingles;
}

function calculateJaccardSimilarity(shinglesA, shinglesB) {
  if (!shinglesA || !shinglesB || shinglesA.size === 0 || shinglesB.size === 0) return 0;
  let smaller = shinglesA;
  let larger = shinglesB;
  if (shinglesA.size > shinglesB.size) {
    smaller = shinglesB;
    larger = shinglesA;
  }
  let intersection = 0;
  for (const s of smaller) {
    if (larger.has(s)) {
      intersection++;
    }
  }
  const union = shinglesA.size + shinglesB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function hashShinglePair(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  // Avalanche mix
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 16;
  return [h1 >>> 0, h2 >>> 0];
}

function computeSimHash(shingles) {
  const weights = new Int32Array(64);
  for (const s of shingles) {
    const [h1, h2] = hashShinglePair(s);
    for (let b = 0; b < 32; b++) {
      weights[b] += ((h1 >>> b) & 1) ? 1 : -1;
      weights[32 + b] += ((h2 >>> b) & 1) ? 1 : -1;
    }
  }

  const bands = [0, 0, 0, 0];
  for (let band = 0; band < 4; band++) {
    let val = 0;
    const offset = band * 16;
    for (let bit = 0; bit < 16; bit++) {
      if (weights[offset + bit] > 0) {
        val |= (1 << bit);
      }
    }
    bands[band] = val;
  }

  return { bands, weights };
}

class ResponseCache {
  constructor(options = {}) {
    this.maxEntries = options.maxEntries || 1000;
    this.defaultTTL = (options.ttlSeconds || 300) * 1000;
    this.semanticEnabled = options.semanticEnabled ?? (process.env.SEMANTIC_CACHE_ENABLED !== 'false');
    this.semanticThreshold = options.semanticThreshold ?? parseFloat(process.env.SEMANTIC_CACHE_THRESHOLD || '0.80');

    this.map = new Map();
    this.lshBands = [new Map(), new Map(), new Map(), new Map()];
    this.stats = {
      hits: 0,
      misses: 0,
      exactHits: 0,
      semanticHits: 0,
      evictions: 0
    };
  }

  _removeFromLsh(key, entry) {
    if (!entry || !entry.bands) return;
    for (let b = 0; b < 4; b++) {
      const bucketKey = entry.bands[b];
      const bucket = this.lshBands[b].get(bucketKey);
      if (bucket) {
        bucket.delete(key);
        if (bucket.size === 0) {
          this.lshBands[b].delete(bucketKey);
        }
      }
    }
  }

  _addToLsh(key, bands) {
    if (!bands) return;
    for (let b = 0; b < 4; b++) {
      const bucketKey = bands[b];
      let bucket = this.lshBands[b].get(bucketKey);
      if (!bucket) {
        bucket = new Set();
        this.lshBands[b].set(bucketKey, bucket);
      }
      bucket.add(key);
    }
  }

  generateKey(model, messages, options = {}) {
    const canonicalMessages = Array.isArray(messages)
      ? messages.map((m) => ({
          role: String(m.role || '').toLowerCase().trim(),
          content: typeof m.content === 'string' ? m.content.trim() : m.content
        }))
      : messages;

    const keyObj = {
      model,
      messages: canonicalMessages,
      temperature: options.temperature ?? 1,
      max_tokens: options.max_tokens ?? null,
      top_p: options.top_p ?? 1,
      tools: options.tools || null
    };

    if (options.response_format !== undefined && options.response_format !== null) {
      keyObj.response_format = options.response_format;
    }
    if (options.seed !== undefined && options.seed !== null) {
      keyObj.seed = options.seed;
    }
    if (options.stop !== undefined && options.stop !== null) {
      keyObj.stop = options.stop;
    }
    if (options.presence_penalty !== undefined && options.presence_penalty !== null) {
      keyObj.presence_penalty = options.presence_penalty;
    }
    if (options.frequency_penalty !== undefined && options.frequency_penalty !== null) {
      keyObj.frequency_penalty = options.frequency_penalty;
    }

    const payload = JSON.stringify(keyObj);
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  generateContextKey(messages, options = {}) {
    const nonUserMessages = Array.isArray(messages)
      ? messages
          .filter((m) => m && m.role !== 'user')
          .map((m) => ({
            role: String(m.role || '').toLowerCase().trim(),
            content: typeof m.content === 'string' ? m.content.trim() : m.content,
            ...(m.tool_calls && { tool_calls: m.tool_calls }),
            ...(m.tool_call_id && { tool_call_id: m.tool_call_id })
          }))
      : [];

    const ctxObj = {
      nonUserMessages,
      max_tokens: options.max_tokens ?? null,
      top_p: options.top_p ?? 1,
      tools: options.tools || null,
      tool_choice: options.tool_choice || null
    };
    if (options.response_format !== undefined && options.response_format !== null) {
      ctxObj.response_format = options.response_format;
    }

    const payload = JSON.stringify(ctxObj);
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  extractPromptText(messages) {
    if (!Array.isArray(messages)) return '';
    return messages
      .filter((m) => m && m.role === 'user' && typeof m.content === 'string')
      .map((m) => m.content)
      .join(' ');
  }

  get(key) {
    const result = this.getWithMeta(key);
    return result ? result.value : null;
  }

  _evaluateCandidateSet(candidateKeys, queryShingles, model, contextKey, now) {
    let bestKey = null;
    let bestCached = null;
    let highestSimilarity = 0;

    for (const candidateKey of candidateKeys) {
      const cached = this.map.get(candidateKey);
      if (!cached) continue;

      if (now > cached.expiresAt) {
        this._removeFromLsh(candidateKey, cached);
        this.map.delete(candidateKey);
        continue;
      }

      if (!cached.shingles) continue;
      if (model && cached.model !== model) continue;
      if (contextKey !== null && cached.contextKey !== contextKey) continue;

      const sim = calculateJaccardSimilarity(queryShingles, cached.shingles);
      if (sim >= this.semanticThreshold && sim > highestSimilarity) {
        highestSimilarity = sim;
        bestKey = candidateKey;
        bestCached = cached;
      }
    }

    return bestKey ? { key: bestKey, cached: bestCached, similarity: highestSimilarity } : null;
  }

  _collectBandCandidates(bands, probeNeighbors = false, weights = null) {
    const candidateKeys = new Set();
    for (let b = 0; b < 4; b++) {
      const bucket = this.lshBands[b].get(bands[b]);
      if (bucket) {
        for (const k of bucket) candidateKeys.add(k);
      }
    }

    if (probeNeighbors) {
      // 1-bit flip probes across each 16-bit band
      for (let b = 0; b < 4; b++) {
        const base = bands[b];
        for (let bit = 0; bit < 16; bit++) {
          const bucket = this.lshBands[b].get(base ^ (1 << bit));
          if (bucket) {
            for (const k of bucket) candidateKeys.add(k);
          }
        }
      }

      // 2-bit flip probes over the weakest 10 bits (or all 120 pairs on the 2 weakest bands)
      if (weights) {
        for (let b = 0; b < 4; b++) {
          if (this.lshBands[b].size === 0) continue;
          const offset = b * 16;
          const weakBits = [];
          for (let bit = 0; bit < 16; bit++) {
            weakBits.push({ bit, mag: Math.abs(weights[offset + bit]) });
          }
          weakBits.sort((a, b2) => a.mag - b2.mag);
          const limit = Math.min(12, weakBits.length);
          const base = bands[b];
          for (let i = 0; i < limit; i++) {
            for (let j = i + 1; j < limit; j++) {
              const mask = (1 << weakBits[i].bit) | (1 << weakBits[j].bit);
              const bucket = this.lshBands[b].get(base ^ mask);
              if (bucket) {
                for (const k of bucket) candidateKeys.add(k);
              }
            }
          }
        }
      }
    }

    return candidateKeys;
  }

  getWithMeta(key, promptText = '', options = {}) {
    const now = Date.now();

    // 1. Tier 1: Canonical Exact Match
    const entry = this.map.get(key);
    if (entry) {
      if (now > entry.expiresAt) {
        this._removeFromLsh(key, entry);
        this.map.delete(key);
        this.stats.misses++;
        return null;
      }

      // Refresh LRU position in O(1)
      this.map.delete(key);
      this.map.set(key, entry);
      this.stats.hits++;
      this.stats.exactHits++;
      return {
        value: entry.value,
        type: 'EXACT',
        similarity: 1.0
      };
    }

    // 2. Tier 2: Sub-Linear 64-bit SimHash + 4-Band LSH Semantic Similarity Match
    if (this.semanticEnabled && promptText && (options.temperature === 0 || options.allowSemanticCache)) {
      const model = options.model;
      const contextKey = options.contextKey ?? null;
      const queryShingles = extractShingles(promptText);

      if (queryShingles.size > 0) {
        const { bands, weights } = computeSimHash(queryShingles);

        // Fast path: 4 exact 16-bit band lookups (O(1))
        const exactCandidates = this._collectBandCandidates(bands, false, null);
        let match = exactCandidates.size > 0
          ? this._evaluateCandidateSet(exactCandidates, queryShingles, model, contextKey, now)
          : null;

        // Multi-probe fallback: 1-bit & weak 2-bit LSH neighbors (still O(1) bounded)
        if (!match) {
          const probeCandidates = this._collectBandCandidates(bands, true, weights);
          if (probeCandidates.size > 0) {
            match = this._evaluateCandidateSet(probeCandidates, queryShingles, model, contextKey, now);
          }
        }

        // Tiny-cache deterministic guard (<= 16 entries, strictly O(1) bounded)
        if (!match && this.map.size <= 16) {
          match = this._evaluateCandidateSet(this.map.keys(), queryShingles, model, contextKey, now);
        }

        if (match) {
          // Refresh LRU position of matched semantic entry
          this.map.delete(match.key);
          this.map.set(match.key, match.cached);
          this.stats.hits++;
          this.stats.semanticHits++;
          return {
            value: match.cached.value,
            type: 'SEMANTIC',
            similarity: parseFloat(match.similarity.toFixed(4))
          };
        }
      }
    }

    this.stats.misses++;
    return null;
  }

  set(key, value, ttlMs, promptText = '', model = null, contextKey = null) {
    const existing = this.map.get(key);
    if (existing) {
      this._removeFromLsh(key, existing);
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      const oldestEntry = this.map.get(oldestKey);
      this._removeFromLsh(oldestKey, oldestEntry);
      this.map.delete(oldestKey);
      this.stats.evictions++;
    }

    const expiresAt = Date.now() + (ttlMs || this.defaultTTL);
    let shingles = null;
    let bands = null;

    if (this.semanticEnabled && promptText && typeof promptText === 'string') {
      const extracted = extractShingles(promptText);
      if (extracted.size > 0) {
        shingles = extracted;
        bands = computeSimHash(extracted).bands;
      }
    }

    const entry = {
      value,
      expiresAt,
      model,
      contextKey,
      shingles,
      bands
    };

    this.map.set(key, entry);
    if (bands) {
      this._addToLsh(key, bands);
    }
  }

  getEmbedding(key) {
    if (!key) return null;
    return this.get(`emb:${key}`);
  }

  setEmbedding(key, value, ttlMs) {
    if (!key) return;
    this.set(`emb:${key}`, value, ttlMs);
  }

  clear() {
    this.map.clear();
    for (let b = 0; b < 4; b++) {
      this.lshBands[b].clear();
    }
    this.stats = {
      hits: 0,
      misses: 0,
      exactHits: 0,
      semanticHits: 0,
      evictions: 0
    };
  }

  getStats() {
    const total = this.stats.hits + this.stats.misses;
    const hitRate = total > 0 ? (this.stats.hits / total) * 100 : 0;
    return {
      size: this.map.size,
      maxEntries: this.maxEntries,
      hits: this.stats.hits,
      misses: this.stats.misses,
      exactHits: this.stats.exactHits,
      semanticHits: this.stats.semanticHits,
      semanticEnabled: this.semanticEnabled,
      hitRate: parseFloat(hitRate.toFixed(2)),
      evictions: this.stats.evictions
    };
  }
}

ResponseCache.extractShingles = extractShingles;
ResponseCache.calculateJaccardSimilarity = calculateJaccardSimilarity;
ResponseCache.jaccardSimilarity = calculateJaccardSimilarity;
ResponseCache.computeSimHash = computeSimHash;

module.exports = ResponseCache;
