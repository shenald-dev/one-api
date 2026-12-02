// Resilience Engine: Circuit Breakers, Intelligent Fallbacks & Exponential Backoff Retries

class CircuitBreaker {
  constructor(options = {}) {
    this.failureThreshold = options.failureThreshold || 3;
    this.resetTimeoutMs = options.resetTimeoutMs || 30000;
    this.circuits = new Map();
  }

  getCircuit(providerName) {
    let circuit = this.circuits.get(providerName);
    if (!circuit) {
      circuit = {
        state: 'CLOSED', // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
        failures: 0,
        lastFailureTime: 0,
        successCount: 0
      };
      this.circuits.set(providerName, circuit);
    }
    return circuit;
  }

  isOpen(providerName) {
    const circuit = this.getCircuit(providerName);
    if (circuit.state === 'OPEN') {
      const elapsed = Date.now() - circuit.lastFailureTime;
      if (elapsed > this.resetTimeoutMs) {
        circuit.state = 'HALF_OPEN';
        circuit.successCount = 0;
        return false;
      }
      return true;
    }
    return false;
  }

  recordSuccess(providerName) {
    const circuit = this.getCircuit(providerName);
    if (circuit.state === 'HALF_OPEN') {
      circuit.successCount++;
      if (circuit.successCount >= 2) {
        circuit.state = 'CLOSED';
        circuit.failures = 0;
        circuit.successCount = 0;
      }
    } else {
      circuit.failures = 0;
      circuit.state = 'CLOSED';
    }
  }

  recordFailure(providerName, error) {
    const circuit = this.getCircuit(providerName);
    const status = error?.status || error?.statusCode || 500;

    // Only trip on server errors (5xx) or network timeouts, not client 4xx (except 429)
    const isServerOrNetwork =
      status >= 500 ||
      status === 429 ||
      error?.code === 'ECONNRESET' ||
      error?.code === 'ETIMEDOUT' ||
      error?.name === 'AbortError';
    if (!isServerOrNetwork) return;

    circuit.failures++;
    circuit.successCount = 0;
    circuit.lastFailureTime = Date.now();

    if (circuit.failures >= this.failureThreshold) {
      circuit.state = 'OPEN';
    }
  }

  getStatus() {
    const status = {};
    for (const [provider, c] of this.circuits.entries()) {
      status[provider] = {
        state: c.state,
        failures: c.failures,
        lastFailure: c.lastFailureTime ? new Date(c.lastFailureTime).toISOString() : null
      };
    }
    return status;
  }

  reset(providerName) {
    if (providerName) {
      this.circuits.delete(providerName);
    } else {
      this.circuits.clear();
    }
  }
}

function createAbortError(reason) {
  const err = new Error(reason instanceof Error ? reason.message : (reason || 'Operation aborted'));
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  if (reason !== undefined) err.cause = reason;
  return err;
}

/**
 * AbortSignal-aware sleep helper
 */
async function sleep(ms, signal = null) {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  return new Promise((resolve, reject) => {
    let onAbort = null;
    const timer = setTimeout(() => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);

    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        reject(createAbortError(signal.reason));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function retryWithBackoff(fn, options = {}) {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 2000;
  const retryableStatuses = new Set(options.retryableStatuses || [429, 500, 502, 503, 504]);
  const signal = options.signal || null;
  const onRetry = typeof options.onRetry === 'function' ? options.onRetry : null;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    try {
      return await fn(attempt, signal);
    } catch (err) {
      lastError = err;

      // Never retry explicit aborts
      if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        throw err;
      }

      const status = err?.status || err?.statusCode || 500;
      const isRetryable =
        retryableStatuses.has(status) ||
        err?.code === 'ECONNRESET' ||
        err?.code === 'ETIMEDOUT';

      if (!isRetryable || attempt === maxRetries) {
        throw err;
      }

      // Calculate jittered exponential backoff: min(maxDelay, baseDelay * 2^attempt) * random(0.5, 1.5)
      const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
      const jittered = Math.round(exponential * (0.5 + Math.random()));

      if (onRetry) {
        await onRetry({ attempt: attempt + 1, error: err, delayMs: jittered }, err, jittered);
      }

      await sleep(jittered, signal);
    }
  }
  throw lastError;
}

// Built-in Default Fallback Matrix (backward-compatible legacy + 2025/2026 models)
const DEFAULT_FALLBACKS = {
  // Legacy chains preserved with modern extensions
  'claude-3-5-sonnet-20241022': ['gpt-4o', 'gemini-1.5-pro', 'claude-sonnet-4', 'gpt-4.1'],
  'claude-3-5-haiku-20241022': ['gpt-4o-mini', 'gemini-1.5-flash', 'gpt-4.1-mini', 'gemini-2.5-flash'],
  'gpt-4o': ['claude-3-5-sonnet-20241022', 'gemini-1.5-pro', 'gpt-4.1', 'claude-sonnet-4'],
  'gpt-4o-mini': ['claude-3-5-haiku-20241022', 'gemini-1.5-flash', 'gpt-4.1-mini', 'gemini-2.5-flash'],
  'gemini-1.5-pro': ['gpt-4o', 'claude-3-5-sonnet-20241022', 'gemini-2.5-pro'],
  'gemini-1.5-flash': ['gpt-4o-mini', 'claude-3-5-haiku-20241022', 'gemini-2.5-flash'],
  'deepseek-chat': ['gpt-4o-mini', 'gemini-1.5-flash', 'gpt-4.1-mini', 'gemini-2.5-flash'],

  // Modern 2025/2026 models
  'gpt-4.1': ['claude-sonnet-4', 'gemini-2.5-pro', 'gpt-4o'],
  'gpt-4.1-mini': ['claude-haiku-4-5', 'gemini-2.5-flash', 'gpt-4o-mini'],
  'gpt-4.1-nano': ['gemini-2.0-flash', 'gpt-4o-mini', 'llama-3.1-8b-instant'],
  'o3': ['claude-opus-4', 'deepseek-r1', 'gemini-2.5-pro'],
  'o4-mini': ['deepseek-r1', 'gemini-2.5-flash', 'o3-mini'],
  'o3-mini': ['o4-mini', 'deepseek-reasoner', 'gemini-2.5-flash'],
  'claude-sonnet-4': ['gpt-4.1', 'gemini-2.5-pro', 'claude-3-7-sonnet'],
  'claude-sonnet-4-20250514': ['gpt-4.1', 'gemini-2.5-pro', 'claude-3-7-sonnet-20250219'],
  'claude-opus-4': ['o3', 'gemini-2.5-pro', 'claude-sonnet-4'],
  'claude-opus-4-20250514': ['o3', 'gemini-2.5-pro', 'claude-sonnet-4-20250514'],
  'claude-3-7-sonnet': ['gpt-4.1', 'gemini-2.5-pro', 'claude-sonnet-4'],
  'claude-3-7-sonnet-20250219': ['gpt-4.1', 'gemini-2.5-pro', 'claude-3-5-sonnet-20241022'],
  'claude-haiku-4-5': ['gpt-4.1-mini', 'gemini-2.5-flash', 'gpt-4o-mini'],
  'gemini-2.5-pro': ['claude-sonnet-4', 'gpt-4.1', 'o3'],
  'gemini-2.5-flash': ['gpt-4.1-mini', 'claude-haiku-4-5', 'gemini-2.0-flash'],
  'gemini-2.0-flash': ['gpt-4.1-mini', 'gpt-4o-mini', 'gemini-2.5-flash'],
  'gemini-2.0-flash-exp': ['gemini-2.0-flash', 'gpt-4.1-mini', 'gpt-4o-mini'],
  'deepseek-r1': ['o4-mini', 'deepseek-reasoner', 'gemini-2.5-pro'],
  'deepseek-reasoner': ['deepseek-r1', 'o4-mini', 'claude-3-7-sonnet'],
  'grok-3': ['claude-sonnet-4', 'gpt-4.1', 'gemini-2.5-pro'],
  'grok-3-mini': ['gpt-4.1-mini', 'o4-mini', 'gemini-2.5-flash']
};

/**
 * Returns a deduplicated ordered fallback chain for a given model.
 */
function getFallbackChain(model, extraFallbacks = []) {
  if (!model || typeof model !== 'string') {
    return Array.isArray(extraFallbacks) ? [...new Set(extraFallbacks.filter(Boolean))] : [];
  }

  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  const stripped = lower.includes('/') ? lower.slice(lower.indexOf('/') + 1) : lower;

  let baseChain = DEFAULT_FALLBACKS[trimmed] || DEFAULT_FALLBACKS[lower] || DEFAULT_FALLBACKS[stripped];
  if (!baseChain) {
    // Prefix family lookup (longest match)
    const keys = Object.keys(DEFAULT_FALLBACKS).sort((a, b) => b.length - a.length);
    for (const key of keys) {
      if (stripped.startsWith(key)) {
        baseChain = DEFAULT_FALLBACKS[key];
        break;
      }
    }
  }

  const combined = [
    ...(Array.isArray(baseChain) ? baseChain : []),
    ...(Array.isArray(extraFallbacks) ? extraFallbacks : [])
  ];

  const seen = new Set([lower, stripped]);
  const result = [];
  for (const candidate of combined) {
    if (!candidate || typeof candidate !== 'string') continue;
    const cTrim = candidate.trim();
    const cLower = cTrim.toLowerCase();
    if (!cLower || seen.has(cLower)) continue;
    seen.add(cLower);
    result.push(cTrim);
  }
  return result;
}

module.exports = {
  CircuitBreaker,
  retryWithBackoff,
  DEFAULT_FALLBACKS,
  getFallbackChain,
  circuitBreaker: new CircuitBreaker()
};
