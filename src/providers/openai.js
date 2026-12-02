// OpenAI and OpenAI-Compatible Provider Adapter (Multi-Key Pooling & Native Tools)
const BaseProvider = require('./base');
const KeyPool = require('../engine/key-pool');

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return usage;
  const details = usage.prompt_tokens_details;
  const rawCached = details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens;
  if (!details && rawCached === undefined) {
    return usage;
  }
  return {
    ...usage,
    prompt_tokens_details: {
      ...(details || {}),
      cached_tokens: Number(rawCached || 0)
    }
  };
}

class OpenAIProvider extends BaseProvider {
  constructor(name = 'openai', config = {}) {
    super(name, config);
    this.keyPool = new KeyPool(config.apiKey || '');
    this.baseUrl = config.baseUrl || 'https://api.openai.com/v1';
  }

  isConfigured() {
    return this.keyPool.hasKeys();
  }

  buildRequestBody(params, isStreaming) {
    const {
      model,
      messages,
      temperature,
      max_tokens,
      top_p,
      stream,
      tools,
      tool_choice,
      response_format,
      seed,
      stop,
      presence_penalty,
      frequency_penalty,
      stream_options,
      signal: _signal,
      id: _id,
      ...rest
    } = params;

    const body = {
      model,
      messages,
      ...(temperature !== undefined && { temperature }),
      ...(max_tokens !== undefined && { max_tokens }),
      ...(top_p !== undefined && { top_p }),
      ...(tools !== undefined && { tools }),
      ...(tool_choice !== undefined && { tool_choice }),
      ...(response_format !== undefined && { response_format }),
      ...(seed !== undefined && { seed }),
      ...(stop !== undefined && { stop }),
      ...(presence_penalty !== undefined && { presence_penalty }),
      ...(frequency_penalty !== undefined && { frequency_penalty }),
      ...rest
    };

    if (isStreaming) {
      body.stream = true;
      body.stream_options = stream_options !== undefined
        ? { include_usage: true, ...stream_options }
        : { include_usage: true };
    }

    return body;
  }

  async complete(params, options = {}) {
    const url = `${this.baseUrl}/chat/completions`;
    const body = this.buildRequestBody(params, false);
    const externalSignal = this.resolveSignal(options, params);

    const apiKey = this.keyPool.getNextKey();
    const { signal, cleanup } = this.createRequestSignal(externalSignal);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(body),
        signal
      });

      if (!response.ok) {
        this.keyPool.recordFailure(apiKey, response.status);
        const errText = await response.text();
        let errJson;
        try { errJson = JSON.parse(errText); } catch (_) {}
        const msg = errJson?.error?.message || errText || `Upstream ${this.name} error (${response.status})`;
        const error = new Error(msg);
        error.status = response.status;
        throw error;
      }

      this.keyPool.recordSuccess(apiKey);
      const data = await response.json();
      if (data && data.usage) {
        data.usage = normalizeUsage(data.usage);
      }
      return data;
    } finally {
      cleanup();
    }
  }

  async stream(params, onChunk, signalOrOptions) {
    const url = `${this.baseUrl}/chat/completions`;
    const body = this.buildRequestBody(params, true);
    const externalSignal = this.resolveSignal(signalOrOptions, params);
    const stallTimeoutMs = (signalOrOptions && typeof signalOrOptions === 'object' && signalOrOptions.stallTimeoutMs) || 0;
    const stallController = new AbortController();

    const apiKey = this.keyPool.getNextKey();
    const { signal: reqSignal, clearTimer, cleanup } = this.createRequestSignal(
      externalSignal ? [externalSignal, stallController.signal] : stallController.signal
    );
    let watchdog = null;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(body),
        signal: reqSignal
      });
      clearTimer();

      if (!response.ok) {
        this.keyPool.recordFailure(apiKey, response.status);
        const errText = await response.text();
        const error = new Error(`Upstream ${this.name} stream error: ${errText}`);
        error.status = response.status;
        throw error;
      }

      this.keyPool.recordSuccess(apiKey);
      if (stallTimeoutMs > 0) {
        watchdog = this.createStreamWatchdog(stallTimeoutMs, (err) => stallController.abort(err));
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        if (reqSignal.aborted) {
          throw this.createAbortError(reqSignal);
        }
        const { done, value } = await reader.read();
        if (done) break;
        watchdog?.touch();

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          if (trimmed.startsWith('data: ')) {
            if (trimmed === 'data: [DONE]') {
              return;
            }
            if (trimmed.includes('usage')) {
              try {
                const parsed = JSON.parse(trimmed.slice(6));
                if (parsed && parsed.usage) {
                  parsed.usage = normalizeUsage(parsed.usage);
                  onChunk(`data: ${JSON.stringify(parsed)}\n\n`);
                  continue;
                }
              } catch (_) {}
            }
            onChunk(`${trimmed}\n\n`);
          }
        }
      }
    } finally {
      watchdog?.stop();
      cleanup();
    }
  }
}

module.exports = OpenAIProvider;
