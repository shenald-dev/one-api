// Base Provider Interface & Timeout/Abort Utilities
const config = require('../config');

function createAbortError(signal, message = 'The operation was aborted') {
  if (signal && signal.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(typeof signal?.reason === 'string' ? signal.reason : message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function normalizeSignals(externalSignal) {
  if (!externalSignal) return [];
  const list = Array.isArray(externalSignal) ? externalSignal : [externalSignal];
  return list.filter((s) => s && typeof s.aborted === 'boolean' && typeof s.addEventListener === 'function');
}

/**
 * Creates an AbortController with an optional timeout and chained external AbortSignal(s).
 * @param {number|null|undefined} timeoutMs - Timeout in ms; null/undefined uses config.requestTimeoutMs; 0 disables timer
 * @param {AbortSignal|AbortSignal[]|null} externalSignal - External signal(s) to chain
 * @param {string} label - Provider/request label for timeout error messages
 */
function createTimeoutController(timeoutMs, externalSignal = null, label = 'provider') {
  const effectiveTimeoutMs = timeoutMs === undefined || timeoutMs === null
    ? (config.requestTimeoutMs > 0 ? config.requestTimeoutMs : 60000)
    : timeoutMs;

  const controller = new AbortController();
  const signals = normalizeSignals(externalSignal);
  const listeners = [];
  let timer = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const cleanup = () => {
    clearTimer();
    for (const { sig, handler } of listeners) {
      sig.removeEventListener('abort', handler);
    }
    listeners.length = 0;
  };

  for (const sig of signals) {
    if (sig.aborted) {
      controller.abort(createAbortError(sig));
      return {
        controller,
        signal: controller.signal,
        clearTimer,
        cleanup
      };
    }
  }

  if (effectiveTimeoutMs > 0) {
    timer = setTimeout(() => {
      timer = null;
      const err = new Error(`Upstream ${label} request timed out after ${effectiveTimeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      controller.abort(err);
    }, effectiveTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  for (const sig of signals) {
    const handler = () => {
      clearTimer();
      controller.abort(createAbortError(sig));
    };
    sig.addEventListener('abort', handler, { once: true });
    listeners.push({ sig, handler });
  }

  return {
    controller,
    signal: controller.signal,
    clearTimer,
    cleanup
  };
}

/**
 * Executes fetch() with timeout and optional external AbortSignal chaining.
 * @param {string} url
 * @param {RequestInit} fetchOptions
 * @param {number|null|undefined} timeoutMs
 * @param {AbortSignal|AbortSignal[]|null} externalSignal
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, fetchOptions = {}, timeoutMs = undefined, externalSignal = null) {
  const chainedSignals = [];
  if (fetchOptions.signal) chainedSignals.push(fetchOptions.signal);
  if (externalSignal) {
    if (Array.isArray(externalSignal)) {
      chainedSignals.push(...externalSignal);
    } else {
      chainedSignals.push(externalSignal);
    }
  }

  const { signal, cleanup } = createTimeoutController(timeoutMs, chainedSignals);
  try {
    return await fetch(url, {
      ...fetchOptions,
      signal
    });
  } finally {
    cleanup();
  }
}

/**
 * Creates a mid-stream idle/stall watchdog that triggers when no chunk arrives within timeoutMs.
 * @param {number} timeoutMs - Idle timeout in milliseconds; <= 0 disables watchdog
 * @param {Function} onStall - Optional callback invoked with stall Error
 */
function createStreamStallWatchdog(timeoutMs, onStall) {
  const controller = new AbortController();
  let timer = null;
  let stopped = false;
  let stalled = false;

  const stop = () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = () => {
    if (stopped || stalled || !timeoutMs || timeoutMs <= 0) return;
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      stalled = true;
      const err = new Error(`Stream stalled: no data received for ${timeoutMs}ms`);
      err.code = 'ESTREAM_STALL';
      controller.abort(err);
      if (typeof onStall === 'function') {
        onStall(err);
      }
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  arm();

  return {
    touch: arm,
    reset: arm,
    stop,
    cleanup: stop,
    signal: controller.signal,
    isStalled: () => stalled
  };
}

class BaseProvider {
  constructor(name, configObj = {}) {
    this.name = name;
    this.config = configObj;
  }

  isConfigured() {
    return true;
  }

  /**
   * Resolves an AbortSignal from an AbortSignal instance, an options object, or request params.
   */
  resolveSignal(signalOrOptions = null, params = null) {
    if (signalOrOptions && typeof signalOrOptions.aborted === 'boolean' && typeof signalOrOptions.addEventListener === 'function') {
      return signalOrOptions;
    }
    if (signalOrOptions && typeof signalOrOptions === 'object' && signalOrOptions.signal) {
      return signalOrOptions.signal;
    }
    if (params && typeof params === 'object' && params.signal) {
      return params.signal;
    }
    return null;
  }

  createAbortError(signal, message) {
    return createAbortError(signal, message);
  }

  /**
   * Creates an AbortSignal combining config.requestTimeoutMs and an optional external signal.
   */
  createRequestSignal(externalSignal = null) {
    const timeoutMs = config.requestTimeoutMs > 0 ? config.requestTimeoutMs : 60000;
    return createTimeoutController(timeoutMs, externalSignal, this.name);
  }

  /**
   * Creates a stream-stall watchdog chained to an optional stall callback.
   */
  createStreamWatchdog(timeoutMs, onStall) {
    return createStreamStallWatchdog(timeoutMs, onStall);
  }

  /**
   * Execute non-streaming completion.
   * @param {Object} params - { model, messages, temperature, max_tokens, etc. }
   * @param {Object} options - Optional execution options ({ signal })
   * @returns {Promise<Object>} Standard OpenAI chat completion object
   */
  async complete(params, options = {}) {
    throw new Error(`complete() not implemented by ${this.name}`);
  }

  /**
   * Execute streaming completion via SSE.
   * @param {Object} params - { model, messages, etc. }
   * @param {Function} onChunk - callback(chunkString)
   * @param {AbortSignal|Object} signalOrOptions - abort signal or { signal, stallTimeoutMs }
   * @returns {Promise<void>}
   */
  async stream(params, onChunk, signalOrOptions) {
    throw new Error(`stream() not implemented by ${this.name}`);
  }
}

BaseProvider.BaseProvider = BaseProvider;
BaseProvider.createTimeoutController = createTimeoutController;
BaseProvider.fetchWithTimeout = fetchWithTimeout;
BaseProvider.createStreamStallWatchdog = createStreamStallWatchdog;

module.exports = BaseProvider;
