// Adaptive Intelligence Router: Lexical Complexity Scoring, Thompson Sampling Bandit & TTFT Hedging
const { getModelPricing } = require('./cost');

const REASONING_KEYWORDS = [
  'prove', 'theorem', 'derive', 'derivation', 'step by step', 'step-by-step',
  'chain of thought', 'architecture', 'distributed', 'concurrency', 'race condition',
  'deadlock', 'algorithm', 'complexity', 'optimize', 'optimization', 'refactor',
  'tradeoff', 'trade-off', 'security audit', 'vulnerability', 'formal verification',
  'calculus', 'integral', 'differential', 'matrix', 'eigenvalue', 'probability',
  'bayesian', 'stochastic', 'regex', 'sql query', 'system design', 'root cause',
  'analyze', 'compare', 'synthesize', 'debug', 'benchmark', 'invariants'
];

const FAST_MODEL_RE = /\b(mini|flash|nano|haiku|instant|8b|3\.5-turbo|gemma)\b/i;
const REASONING_MODEL_RE = /\b(o1|o3|o4|r1|reasoner|opus|pro|thinking)\b/i;

function clamp01(val) {
  if (val <= 0) return 0;
  if (val >= 1) return 1;
  return val;
}

function sampleStandardNormal() {
  const u1 = Math.max(1e-12, Math.random());
  const u2 = Math.random();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function extractMessageText(messages) {
  if (!Array.isArray(messages)) return '';
  const parts = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    if (typeof msg.content === 'string') {
      parts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (let j = 0; j < msg.content.length; j++) {
        const part = msg.content[j];
        if (part && typeof part.text === 'string') {
          parts.push(part.text);
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (let j = 0; j < msg.tool_calls.length; j++) {
        const tc = msg.tool_calls[j];
        if (tc?.function?.arguments && typeof tc.function.arguments === 'string') {
          parts.push(tc.function.arguments);
        }
      }
    }
  }
  return parts.join('\n');
}

function inferModelTier(modelName) {
  if (!modelName || typeof modelName !== 'string') return 'smart';
  if (FAST_MODEL_RE.test(modelName)) return 'fast';
  if (REASONING_MODEL_RE.test(modelName)) return 'reasoning';
  return 'smart';
}

function coldStartLatencyMs(modelName) {
  const tier = inferModelTier(modelName);
  if (tier === 'fast') return 450;
  if (tier === 'reasoning') return 2200;
  return 950;
}

function createAbortError(reason) {
  const err = new Error(reason instanceof Error ? reason.message : (reason || 'Operation aborted'));
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  if (reason !== undefined) err.cause = reason;
  return err;
}

const STRATEGY_WEIGHTS = {
  balanced: { rel: 0.45, fast: 0.35, cheap: 0.20 },
  fastest: { rel: 0.25, fast: 0.65, cheap: 0.10 },
  cheapest: { rel: 0.25, fast: 0.15, cheap: 0.60 },
  reliable: { rel: 0.75, fast: 0.15, cheap: 0.10 }
};

class AdaptiveRouter {
  constructor(options = {}) {
    this.fastThreshold = options.fastThreshold ?? 0.35;
    this.reasoningThreshold = options.reasoningThreshold ?? 0.68;
    this.emaAlpha = options.emaAlpha ?? 0.25;
    this.maxPosteriorWeight = options.maxPosteriorWeight ?? 200;

    // Hedge token-bucket budget
    this.hedgeBudgetRatio = options.hedgeBudgetRatio ?? 0.10;
    this.hedgeBudgetCapacity = options.hedgeBudgetCapacity ?? 5.0;
    this.hedgeTokens = options.initialHedgeTokens ?? 1.0;
    this.hedgedCount = 0;
    this.hedgeTotalCalls = 0;

    // Per-model bandit state
    this.models = new Map();
  }

  getModelState(model) {
    const key = String(model || 'default').trim();
    let state = this.models.get(key);
    if (!state) {
      state = {
        alpha: 1,
        beta: 1,
        emaLatencyMs: 0,
        emaTtftMs: 0,
        latencyVar: 0,
        emaCostUsd: 0,
        samples: 0,
        lastUpdatedAt: 0
      };
      this.models.set(key, state);
    }
    return state;
  }

  /**
   * Sub-millisecond lexical & structural complexity scorer.
   */
  scoreComplexity(messages, options = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const text = extractMessageText(list);
    const totalChars = text.length;
    const turns = list.length;

    // Count markdown code fences (pairs of ```)
    let fenceCount = 0;
    let idx = 0;
    while ((idx = text.indexOf('```', idx)) !== -1) {
      fenceCount++;
      idx += 3;
    }
    const codeBlocks = Math.floor(fenceCount / 2);

    // Lightweight JSON / structured block detection (no backtracking)
    let jsonBlocks = 0;
    const trimmed = text.trim();
    if (
      (trimmed.includes('{') && trimmed.includes('}') && /"[^"\n]{1,64}"\s*:/.test(trimmed)) ||
      (trimmed.includes('[') && trimmed.includes(']') && /\{\s*"[^"\n]{1,64}"\s*:/.test(trimmed))
    ) {
      jsonBlocks = 1;
      const braceMatches = trimmed.match(/\{[^{}]{0,256}"[^"\n]{1,40}"\s*:/g);
      if (braceMatches) {
        jsonBlocks = Math.min(5, braceMatches.length);
      }
    }

    // Reasoning / math / architecture keyword hits (bounded scan on lowercased text)
    const scanText = totalChars > 16000 ? text.slice(0, 16000).toLowerCase() : text.toLowerCase();
    let reasoningKeywordHits = 0;
    for (let i = 0; i < REASONING_KEYWORDS.length; i++) {
      if (scanText.includes(REASONING_KEYWORDS[i])) {
        reasoningKeywordHits++;
      }
    }

    const toolsCount = Array.isArray(options?.tools) ? options.tools.length : 0;
    const hasResponseFormat = Boolean(
      options?.response_format &&
      (options.response_format.type === 'json_schema' || options.response_format.type === 'json_object')
    );

    const charScore = Math.min(1, totalChars / 8000) * 0.24;
    const turnScore = Math.min(1, Math.max(0, turns - 1) / 10) * 0.12;
    const codeScore = Math.min(1, codeBlocks * 0.45 + jsonBlocks * 0.25) * 0.20;
    const keywordScore = (1 - Math.exp(-0.65 * reasoningKeywordHits)) * 0.32;
    const toolScore = Math.min(1, toolsCount / 4) * 0.12;
    const formatBoost = hasResponseFormat ? 0.04 : 0;

    const rawScore = charScore + turnScore + codeScore + keywordScore + toolScore + formatBoost;
    const score = Number(clamp01(rawScore).toFixed(4));

    let tier = 'smart';
    if (score < this.fastThreshold && toolsCount === 0 && codeBlocks === 0 && reasoningKeywordHits < 2) {
      tier = 'fast';
    } else if (score >= this.reasoningThreshold || reasoningKeywordHits >= 4) {
      tier = 'reasoning';
    }

    return {
      score,
      tier,
      signals: {
        totalChars,
        turns,
        codeBlocks,
        jsonBlocks,
        reasoningKeywordHits,
        toolsCount,
        hasResponseFormat
      }
    };
  }

  /**
   * Samples a scalar utility score from the model's posterior distribution.
   */
  samplePosterior(model, strategy = 'balanced') {
    const state = this.getModelState(model);
    const weights = STRATEGY_WEIGHTS[strategy] || STRATEGY_WEIGHTS.balanced;

    // 1. Reliability posterior via Beta normal approximation
    const total = state.alpha + state.beta;
    const meanRel = state.alpha / total;
    const varRel = (state.alpha * state.beta) / (total * total * (total + 1));
    const sampledRel = clamp01(meanRel + sampleStandardNormal() * Math.sqrt(Math.max(0, varRel)));

    // 2. Latency posterior via Normal approximation
    const priorLat = coldStartLatencyMs(model);
    const meanLat = state.samples > 0 && state.emaLatencyMs > 0 ? state.emaLatencyMs : priorLat;
    const effN = Math.max(1, Math.min(state.samples, 20));
    const varLat = state.samples > 1 && state.latencyVar > 0
      ? state.latencyVar / effN
      : (priorLat * 0.35) ** 2;
    const sampledLat = Math.max(10, meanLat + sampleStandardNormal() * Math.sqrt(varLat));
    const fastScore = 1 / (1 + sampledLat / 1000);

    // 3. Cost component (observed EMA or pricing catalog prior for ~1k in + 500 out)
    let costEstimate = state.samples > 0 && state.emaCostUsd > 0 ? state.emaCostUsd : 0;
    if (costEstimate <= 0) {
      const pricing = getModelPricing(model);
      costEstimate = (1000 / 1_000_000) * pricing.promptPerMillion + (500 / 1_000_000) * pricing.completionPerMillion;
    }
    const cheapScore = 1 / (1 + costEstimate * 200);

    return Number((
      weights.rel * sampledRel +
      weights.fast * fastScore +
      weights.cheap * cheapScore
    ).toFixed(6));
  }

  /**
   * Selects the best candidate model using Thompson Sampling + optional complexity affinity.
   */
  selectCandidate(candidates, options = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return null;
    }

    const strategy = options.strategy || 'balanced';
    const complexity = options.complexity || null;
    const targetTier = typeof complexity === 'string'
      ? complexity
      : complexity?.tier || null;
    const excludeSet = new Set(
      Array.isArray(options.exclude)
        ? options.exclude.map((m) => String(m).toLowerCase())
        : []
    );

    let pool = candidates.filter((c) => {
      const name = typeof c === 'string' ? c : c?.model;
      if (!name) return false;
      if (excludeSet.has(name.toLowerCase())) return false;
      if (typeof options.isAvailable === 'function' && !options.isAvailable(name, c)) {
        return false;
      }
      return true;
    });

    if (pool.length === 0) {
      pool = candidates.filter((c) => Boolean(typeof c === 'string' ? c : c?.model));
    }
    if (pool.length === 0) return null;

    let bestItem = null;
    let bestScore = -Infinity;

    for (let i = 0; i < pool.length; i++) {
      const item = pool[i];
      const modelName = typeof item === 'string' ? item : item.model;
      let score = this.samplePosterior(modelName, strategy);

      if (targetTier) {
        const candidateTier = (typeof item === 'object' && item.tier) || inferModelTier(modelName);
        if (candidateTier === targetTier) {
          score += 0.12;
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestItem = {
          model: modelName,
          score: Number(score.toFixed(6)),
          strategy,
          tier: targetTier || inferModelTier(modelName),
          ...(typeof item === 'object' ? { candidate: item } : {})
        };
      }
    }

    return bestItem;
  }

  /**
   * Records an execution outcome to update the online bandit posteriors.
   */
  recordOutcome(model, outcome = {}) {
    if (!model || typeof model !== 'string') return null;
    const state = this.getModelState(model);
    const success = outcome.success !== false;

    // Gentle non-stationary decay so posteriors remain responsive
    if (state.alpha + state.beta >= this.maxPosteriorWeight) {
      state.alpha = Math.max(1, state.alpha * 0.95);
      state.beta = Math.max(1, state.beta * 0.95);
    }

    if (success) {
      state.alpha += 1;
    } else {
      state.beta += 1;
    }

    const alpha = this.emaAlpha;
    if (typeof outcome.latencyMs === 'number' && Number.isFinite(outcome.latencyMs) && outcome.latencyMs >= 0) {
      if (state.samples === 0 || state.emaLatencyMs === 0) {
        state.emaLatencyMs = outcome.latencyMs;
        state.latencyVar = 0;
      } else {
        const delta = outcome.latencyMs - state.emaLatencyMs;
        state.emaLatencyMs = state.emaLatencyMs + alpha * delta;
        state.latencyVar = (1 - alpha) * state.latencyVar + alpha * delta * delta;
      }
    }

    if (typeof outcome.ttftMs === 'number' && Number.isFinite(outcome.ttftMs) && outcome.ttftMs >= 0) {
      state.emaTtftMs = state.samples === 0 || state.emaTtftMs === 0
        ? outcome.ttftMs
        : state.emaTtftMs + alpha * (outcome.ttftMs - state.emaTtftMs);
    }

    if (typeof outcome.costUsd === 'number' && Number.isFinite(outcome.costUsd) && outcome.costUsd >= 0) {
      state.emaCostUsd = state.samples === 0
        ? outcome.costUsd
        : state.emaCostUsd + alpha * (outcome.costUsd - state.emaCostUsd);
    }

    state.samples += 1;
    state.lastUpdatedAt = Date.now();
    return state;
  }

  refillHedgeBudget(amount) {
    const add = typeof amount === 'number' && Number.isFinite(amount) ? amount : this.hedgeBudgetRatio;
    this.hedgeTokens = Math.min(this.hedgeBudgetCapacity, Math.max(0, this.hedgeTokens + add));
    return this.hedgeTokens;
  }

  getStats() {
    const models = {};
    for (const [model, s] of this.models.entries()) {
      const denom = s.alpha + s.beta;
      models[model] = {
        alpha: Number(s.alpha.toFixed(3)),
        beta: Number(s.beta.toFixed(3)),
        successRate: Number((s.alpha / denom).toFixed(4)),
        emaLatencyMs: Number(s.emaLatencyMs.toFixed(2)),
        emaTtftMs: Number(s.emaTtftMs.toFixed(2)),
        latencyVar: Number(s.latencyVar.toFixed(2)),
        emaCostUsd: Number(s.emaCostUsd.toFixed(6)),
        samples: s.samples,
        lastUpdatedAt: s.lastUpdatedAt ? new Date(s.lastUpdatedAt).toISOString() : null
      };
    }

    return {
      models,
      hedgeBudget: {
        tokens: Number(this.hedgeTokens.toFixed(4)),
        capacity: this.hedgeBudgetCapacity,
        ratio: this.hedgeBudgetRatio,
        hedgedCount: this.hedgedCount,
        totalCalls: this.hedgeTotalCalls
      }
    };
  }

  /**
   * TTFT-triggered hedged request executor with token-bucket budget and clean AbortController cancellation.
   */
  async executeHedged(primaryFn, hedgeFn, options = {}) {
    if (typeof primaryFn !== 'function') {
      throw new TypeError('executeHedged requires primaryFn to be a function');
    }

    const externalSignal = options.signal || null;
    if (externalSignal?.aborted) {
      throw createAbortError(externalSignal.reason);
    }

    const ratio = options.hedgeBudgetRatio ?? this.hedgeBudgetRatio;
    this.hedgeTotalCalls += 1;
    this.hedgeTokens = Math.min(this.hedgeBudgetCapacity, this.hedgeTokens + ratio);

    // Determine hedge trigger delay (explicit or adaptive in [150ms, 1500ms])
    let hedgeDelayMs;
    if (typeof options.hedgeDelayMs === 'number' && Number.isFinite(options.hedgeDelayMs) && options.hedgeDelayMs >= 0) {
      hedgeDelayMs = options.hedgeDelayMs;
    } else {
      const modelState = options.model ? this.models.get(options.model) : null;
      const basisMs = modelState && (modelState.emaTtftMs > 0 || modelState.emaLatencyMs > 0)
        ? (modelState.emaTtftMs > 0 ? modelState.emaTtftMs : modelState.emaLatencyMs) * 1.15
        : 600;
      hedgeDelayMs = Math.min(1500, Math.max(150, Math.round(basisMs)));
    }

    const primaryController = new AbortController();
    const hedgeController = new AbortController();

    const onExternalAbort = () => {
      const reason = createAbortError(externalSignal.reason);
      primaryController.abort(reason);
      hedgeController.abort(reason);
    };
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let hedgeStarted = false;
      let hedgeTimer = null;
      let primaryError = null;
      let primaryFailed = false;
      let hedgeFailed = false;
      let hedgeError = null;

      const cleanup = () => {
        if (hedgeTimer) {
          clearTimeout(hedgeTimer);
          hedgeTimer = null;
        }
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      };

      const finishWin = (result, winner) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (winner === 'primary' && hedgeStarted) {
          hedgeController.abort(createAbortError('Primary completed first'));
        } else if (winner === 'hedge') {
          primaryController.abort(createAbortError('Hedge completed first'));
        }
        resolve({
          result,
          hedged: hedgeStarted,
          winner
        });
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const launchHedge = () => {
        if (settled || hedgeStarted || typeof hedgeFn !== 'function') return;
        if (this.hedgeTokens < 1.0) return;

        this.hedgeTokens -= 1.0;
        this.hedgedCount += 1;
        hedgeStarted = true;

        const hedgePromise = Promise.resolve().then(() => hedgeFn(hedgeController.signal));
        hedgePromise.then(
          (res) => finishWin(res, 'hedge'),
          (err) => {
            hedgeFailed = true;
            hedgeError = err;
            if (primaryFailed) {
              finishReject(primaryError || hedgeError);
            }
          }
        );
      };

      if (typeof hedgeFn === 'function' && this.hedgeTokens >= 1.0) {
        hedgeTimer = setTimeout(() => {
          launchHedge();
        }, hedgeDelayMs);
      }

      const primaryPromise = Promise.resolve().then(() => primaryFn(primaryController.signal));
      primaryPromise.then(
        (res) => finishWin(res, 'primary'),
        (err) => {
          primaryFailed = true;
          primaryError = err;

          if (externalSignal?.aborted) {
            finishReject(err);
            return;
          }

          // If hedge has not started yet and fallbackOnError isn't disabled, attempt hedge if budget allows
          if (!hedgeStarted && typeof hedgeFn === 'function' && options.fallbackOnPrimaryError !== false && this.hedgeTokens >= 1.0) {
            if (hedgeTimer) {
              clearTimeout(hedgeTimer);
              hedgeTimer = null;
            }
            launchHedge();
            return;
          }

          if (!hedgeStarted || hedgeFailed) {
            finishReject(err);
          }
        }
      );
    });
  }
}

module.exports = {
  AdaptiveRouter,
  adaptiveRouter: new AdaptiveRouter(),
  inferModelTier
};
