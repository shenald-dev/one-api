// Multi-Tenant Governance Engine: Scoped Virtual Keys, Token/Budget Limits & Agent Runaway-Loop Breaker
const crypto = require('crypto');

const VIRTUAL_KEY_PREFIX = 'sk-oa-';
const DEFAULT_LOOP_THRESHOLD = 6;
const DEFAULT_LOOP_WINDOW_MS = 60 * 1000;
const MAX_LOOP_CLIENTS = 5000;
const MAX_LOOP_EVENTS_PER_CLIENT = 64;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function fnv1a64Hex(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function maskKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') return `${VIRTUAL_KEY_PREFIX}****`;
  if (rawKey.length <= 12) return `${rawKey.slice(0, 6)}****`;
  return `${rawKey.slice(0, 10)}...${rawKey.slice(-4)}`;
}

function isModelAllowed(allowedModels, requestedModel) {
  if (!requestedModel || allowedModels === '*' || !allowedModels) return true;
  if (!Array.isArray(allowedModels) || allowedModels.length === 0) return true;
  for (const pattern of allowedModels) {
    if (pattern === '*' || pattern === requestedModel) return true;
    if (typeof pattern === 'string' && pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (requestedModel.startsWith(prefix)) return true;
    }
  }
  return false;
}

class GovernanceEngine {
  constructor(options = {}) {
    this.keys = new Map(); // id -> keyRecord
    this.keyHashIndex = new Map(); // sha256Hex -> id
    this.loopWindows = new Map(); // clientKey -> Array<{ sig, ts }>

    this.loopThreshold = options.loopThreshold ??
      parseInt(process.env.LOOP_BREAKER_THRESHOLD || String(DEFAULT_LOOP_THRESHOLD), 10);
    this.loopWindowMs = options.loopWindowMs ?? DEFAULT_LOOP_WINDOW_MS;
    this.maxLoopClients = options.maxLoopClients ?? MAX_LOOP_CLIENTS;
    this.hasEnvConfiguredKeys = false;

    const initialKeysJson = options.virtualKeysJson ?? process.env.ONE_API_VIRTUAL_KEYS;
    if (initialKeysJson) {
      this._loadFromJson(initialKeysJson);
    }
  }

  _loadFromJson(rawJson) {
    try {
      const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
      const entries = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' ? Object.values(parsed) : []);

      for (const item of entries) {
        if (!item || typeof item !== 'object') continue;
        this._registerRecord(item);
        this.hasEnvConfiguredKeys = true;
      }
    } catch (err) {
      console.error('Failed to parse ONE_API_VIRTUAL_KEYS:', err.message);
    }
  }

  _registerRecord(input) {
    const rawKey = typeof input.key === 'string' && input.key.length > 0 ? input.key : null;
    const keyHash = typeof input.keyHash === 'string' && input.keyHash.length === 64
      ? input.keyHash.toLowerCase()
      : (rawKey ? sha256Hex(rawKey) : null);

    if (!keyHash) return null;

    const id = input.id || `vk_${crypto.randomBytes(8).toString('hex')}`;
    const record = {
      id,
      name: input.name || id,
      keyHash,
      keyHashBuf: Buffer.from(keyHash, 'hex'),
      keyPrefix: input.keyPrefix || (rawKey ? maskKey(rawKey) : `${VIRTUAL_KEY_PREFIX}hash:${keyHash.slice(0, 6)}`),
      models: input.models ?? '*',
      rpm: Number.isFinite(Number(input.rpm)) ? Number(input.rpm) : 0,
      tpm: Number.isFinite(Number(input.tpm)) ? Number(input.tpm) : 0,
      budgetUsd: input.budgetUsd !== undefined && input.budgetUsd !== null ? Number(input.budgetUsd) : null,
      softBudgetUsd: input.softBudgetUsd !== undefined && input.softBudgetUsd !== null ? Number(input.softBudgetUsd) : null,
      spentUsd: Number(input.spentUsd) || 0,
      tokensUsed: Number(input.tokensUsed) || 0,
      role: input.role === 'admin' ? 'admin' : 'developer',
      revoked: Boolean(input.revoked),
      createdAt: input.createdAt || new Date().toISOString(),
      requestTimestamps: [],
      tokenEvents: []
    };

    this.keys.set(id, record);
    if (!record.revoked) {
      this.keyHashIndex.set(keyHash, id);
    }
    return record;
  }

  _sanitizeKey(record) {
    if (!record) return null;
    return {
      id: record.id,
      name: record.name,
      keyPrefix: record.keyPrefix,
      models: Array.isArray(record.models) ? [...record.models] : record.models,
      rpm: record.rpm,
      tpm: record.tpm,
      budgetUsd: record.budgetUsd,
      softBudgetUsd: record.softBudgetUsd,
      spentUsd: record.spentUsd,
      tokensUsed: record.tokensUsed,
      role: record.role,
      revoked: record.revoked,
      createdAt: record.createdAt
    };
  }

  hasActiveKeys() {
    return this.keyHashIndex.size > 0;
  }

  createKey(options = {}) {
    const rawKey = typeof options.key === 'string' && options.key.length > 0
      ? options.key
      : `${VIRTUAL_KEY_PREFIX}${crypto.randomBytes(24).toString('hex')}`;

    const record = this._registerRecord({
      ...options,
      key: rawKey
    });

    return {
      ...this._sanitizeKey(record),
      key: rawKey
    };
  }

  revokeKey(idOrKey) {
    if (!idOrKey || typeof idOrKey !== 'string') return null;

    let record = this.keys.get(idOrKey);
    if (!record) {
      const hash = sha256Hex(idOrKey);
      const id = this.keyHashIndex.get(hash);
      if (id) record = this.keys.get(id);
    }
    if (!record) return null;

    record.revoked = true;
    this.keyHashIndex.delete(record.keyHash);
    return { ok: true, id: record.id, revoked: true };
  }

  listKeys() {
    const list = [];
    for (const record of this.keys.values()) {
      list.push(this._sanitizeKey(record));
    }
    return list;
  }

  getKeyUsage(id) {
    const record = this.keys.get(id);
    if (!record) return null;

    const now = Date.now();
    const windowStart = now - 60 * 1000;
    this._pruneWindow(record, windowStart);

    let tpmCurrent = 0;
    for (const ev of record.tokenEvents) {
      tpmCurrent += ev.tokens;
    }

    return {
      ...this._sanitizeKey(record),
      currentWindow: {
        rpmUsed: record.requestTimestamps.length,
        rpmRemaining: record.rpm > 0 ? Math.max(0, record.rpm - record.requestTimestamps.length) : null,
        tpmUsed: tpmCurrent,
        tpmRemaining: record.tpm > 0 ? Math.max(0, record.tpm - tpmCurrent) : null
      },
      remainingBudgetUsd: record.budgetUsd !== null
        ? Number(Math.max(0, record.budgetUsd - record.spentUsd).toFixed(6))
        : null
    };
  }

  authenticate(token) {
    if (!token || typeof token !== 'string') return null;

    const candidateBuf = sha256Buffer(token);
    let matchedRecord = null;

    for (const record of this.keys.values()) {
      if (record.revoked) continue;
      if (
        record.keyHashBuf.length === candidateBuf.length &&
        crypto.timingSafeEqual(candidateBuf, record.keyHashBuf)
      ) {
        matchedRecord = record;
      }
    }

    if (!matchedRecord) return null;

    return {
      authenticated: true,
      isMaster: false,
      keyId: matchedRecord.id,
      keyName: matchedRecord.name,
      role: matchedRecord.role,
      keyConfig: this._sanitizeKey(matchedRecord)
    };
  }

  _pruneWindow(record, windowStart) {
    let tsStart = 0;
    while (tsStart < record.requestTimestamps.length && record.requestTimestamps[tsStart] <= windowStart) {
      tsStart++;
    }
    if (tsStart > 0) {
      record.requestTimestamps.splice(0, tsStart);
    }

    let tokStart = 0;
    while (tokStart < record.tokenEvents.length && record.tokenEvents[tokStart].ts <= windowStart) {
      tokStart++;
    }
    if (tokStart > 0) {
      record.tokenEvents.splice(0, tokStart);
    }
  }

  checkBudgetAndLimits(authCtx, { model, estimatedTokens = 0 } = {}) {
    if (!authCtx || authCtx.isMaster || !authCtx.keyId) {
      return { allowed: true };
    }

    const record = this.keys.get(authCtx.keyId);
    if (!record || record.revoked) {
      return {
        allowed: false,
        status: 401,
        code: 'invalid_api_key',
        reason: 'Virtual key is invalid or revoked'
      };
    }

    if (model && !isModelAllowed(record.models, model)) {
      return {
        allowed: false,
        status: 403,
        code: 'model_not_allowed',
        reason: `Model '${model}' is not permitted for key '${record.name}'`
      };
    }

    if (record.budgetUsd !== null && record.spentUsd >= record.budgetUsd) {
      return {
        allowed: false,
        status: 402,
        code: 'budget_exceeded',
        reason: `Virtual key USD budget exceeded ($${record.spentUsd.toFixed(4)} / $${record.budgetUsd.toFixed(4)})`,
        spentUsd: record.spentUsd,
        budgetUsd: record.budgetUsd
      };
    }

    const now = Date.now();
    const windowStart = now - 60 * 1000;
    this._pruneWindow(record, windowStart);

    if (record.rpm > 0 && record.requestTimestamps.length >= record.rpm) {
      return {
        allowed: false,
        status: 429,
        code: 'rate_limit_exceeded',
        reason: `Virtual key RPM limit (${record.rpm}) exceeded`
      };
    }

    if (record.tpm > 0) {
      let currentTpm = 0;
      for (const ev of record.tokenEvents) {
        currentTpm += ev.tokens;
      }
      if (currentTpm >= record.tpm || (estimatedTokens > 0 && currentTpm + estimatedTokens > record.tpm)) {
        return {
          allowed: false,
          status: 429,
          code: 'tpm_limit_exceeded',
          reason: `Virtual key TPM limit (${record.tpm}) exceeded`
        };
      }
    }

    record.requestTimestamps.push(now);

    const softBudgetWarning = record.softBudgetUsd !== null && record.spentUsd >= record.softBudgetUsd;
    return {
      allowed: true,
      softBudgetWarning,
      remainingBudgetUsd: record.budgetUsd !== null
        ? Number(Math.max(0, record.budgetUsd - record.spentUsd).toFixed(6))
        : null
    };
  }

  reconcileUsage(authCtx, { tokens = 0, costUsd = 0 } = {}) {
    if (!authCtx || authCtx.isMaster || !authCtx.keyId) return null;

    const record = this.keys.get(authCtx.keyId);
    if (!record) return null;

    const numericTokens = Math.max(0, Number(tokens) || 0);
    const numericCost = Math.max(0, Number(costUsd) || 0);

    record.tokensUsed += numericTokens;
    if (numericCost > 0) {
      record.spentUsd = Number((record.spentUsd + numericCost).toFixed(8));
    }

    if (numericTokens > 0) {
      const now = Date.now();
      this._pruneWindow(record, now - 60 * 1000);
      record.tokenEvents.push({ ts: now, tokens: numericTokens });
    }

    return {
      keyId: record.id,
      tokensUsed: record.tokensUsed,
      spentUsd: record.spentUsd,
      budgetUsd: record.budgetUsd
    };
  }

  _computeLoopSignature(model, messages) {
    const normalized = Array.isArray(messages)
      ? messages.map((m) => {
          if (!m || typeof m !== 'object') return m;
          const item = {
            role: m.role || '',
            content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? null)
          };
          if (m.tool_calls) item.tool_calls = m.tool_calls;
          if (m.tool_call_id) item.tool_call_id = m.tool_call_id;
          if (m.name) item.name = m.name;
          return item;
        })
      : messages;

    const raw = JSON.stringify({ model: model || '', messages: normalized });
    return fnv1a64Hex(raw);
  }

  checkRunawayLoop(clientKey, { model, messages } = {}) {
    const threshold = this.loopThreshold;
    if (!threshold || threshold <= 0) {
      return { blocked: false, repeatCount: 0 };
    }

    const key = String(clientKey || 'anonymous');
    const now = Date.now();
    const windowStart = now - this.loopWindowMs;
    const sig = this._computeLoopSignature(model, messages);

    let events = this.loopWindows.get(key);
    if (events) {
      // Refresh LRU order
      this.loopWindows.delete(key);
      this.loopWindows.set(key, events);
    } else {
      if (this.loopWindows.size >= this.maxLoopClients) {
        const oldest = this.loopWindows.keys().next().value;
        this.loopWindows.delete(oldest);
      }
      events = [];
      this.loopWindows.set(key, events);
    }

    let pruneIdx = 0;
    while (pruneIdx < events.length && events[pruneIdx].ts <= windowStart) {
      pruneIdx++;
    }
    if (pruneIdx > 0) {
      events.splice(0, pruneIdx);
    }

    events.push({ sig, ts: now });
    if (events.length > MAX_LOOP_EVENTS_PER_CLIENT) {
      events.splice(0, events.length - MAX_LOOP_EVENTS_PER_CLIENT);
    }

    let repeatCount = 0;
    for (let i = 0; i < events.length; i++) {
      if (events[i].sig === sig) repeatCount++;
    }

    if (repeatCount >= threshold) {
      return {
        blocked: true,
        reason: 'AGENT_RUNAWAY_LOOP',
        repeatCount,
        signature: sig
      };
    }

    return {
      blocked: false,
      repeatCount,
      signature: sig
    };
  }

  reset() {
    this.keys.clear();
    this.keyHashIndex.clear();
    this.loopWindows.clear();
    this.hasEnvConfiguredKeys = false;
  }
}

const governanceEngine = new GovernanceEngine();

module.exports = {
  GovernanceEngine,
  governanceEngine
};
