// Base Provider Interface
const config = require('../config');

class BaseProvider {
  constructor(name, configObj = {}) {
    this.name = name;
    this.config = configObj;
  }

  isConfigured() {
    return true;
  }

  /**
   * Creates an AbortSignal combining config.requestTimeoutMs and an optional external signal.
   */
  createRequestSignal(externalSignal = null) {
    const timeoutMs = config.requestTimeoutMs > 0 ? config.requestTimeoutMs : 60000;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const err = new Error(`Upstream ${this.name} request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      controller.abort(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    const onExternalAbort = () => controller.abort(externalSignal.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    return {
      signal: controller.signal,
      clearTimer: () => clearTimeout(timer),
      cleanup: () => {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    };
  }

  /**
   * Execute non-streaming completion.
   * @param {Object} params - { model, messages, temperature, max_tokens, etc. }
   * @returns {Promise<Object>} Standard OpenAI chat completion object
   */
  async complete(params) {
    throw new Error(`complete() not implemented by ${this.name}`);
  }

  /**
   * Execute streaming completion via SSE.
   * @param {Object} params - { model, messages, etc. }
   * @param {Function} onChunk - callback(chunkString)
   * @param {AbortSignal} signal - abort signal from client disconnect
   * @returns {Promise<void>}
   */
  async stream(params, onChunk, signal) {
    throw new Error(`stream() not implemented by ${this.name}`);
  }
}

module.exports = BaseProvider;
