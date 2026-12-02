// Ollama / Local Model Adapter
const crypto = require('crypto');
const BaseProvider = require('./base');
const { formatOpenAIChunk } = require('../engine/sse');
const { hasTools } = require('../engine/tools');

function normalizeOllamaMessages(messages) {
  return messages.map((m) => {
    const out = {
      role: m.role,
      content: typeof m.content === 'string' ? m.content : (m.content == null ? '' : JSON.stringify(m.content))
    };
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      out.tool_calls = m.tool_calls.map((tc) => {
        let args = tc.function?.arguments;
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args);
          } catch {
            args = {};
          }
        }
        return {
          function: {
            name: tc.function?.name || tc.name,
            arguments: args || {}
          }
        };
      });
    }
    return out;
  });
}

function normalizeOllamaToolCalls(rawToolCalls) {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return undefined;
  return rawToolCalls.map((tc) => ({
    id: tc.id || `call_${crypto.randomBytes(6).toString('hex')}`,
    type: 'function',
    function: {
      name: tc.function?.name || tc.name,
      arguments: typeof tc.function?.arguments === 'string'
        ? tc.function.arguments
        : JSON.stringify(tc.function?.arguments || {})
    }
  }));
}

class OllamaProvider extends BaseProvider {
  constructor(config = {}) {
    super('ollama', config);
    this.baseUrl = config.baseUrl || 'http://localhost:11434';
  }

  isConfigured() {
    return true;
  }

  cleanModelName(model) {
    return model.replace(/^ollama\//i, '');
  }

  buildRequestBody(params, isStreaming) {
    const {
      model,
      messages,
      temperature,
      max_tokens,
      top_p,
      seed,
      stop,
      tools,
      response_format
    } = params;

    const targetModel = this.cleanModelName(model);
    const ollamaOptions = {
      ...(temperature !== undefined && { temperature }),
      ...(max_tokens !== undefined && { num_predict: max_tokens }),
      ...(top_p !== undefined && { top_p }),
      ...(seed !== undefined && { seed }),
      ...(stop !== undefined && { stop: Array.isArray(stop) ? stop : [stop] })
    };

    const body = {
      model: targetModel,
      messages: normalizeOllamaMessages(messages),
      stream: isStreaming,
      options: ollamaOptions
    };

    if (hasTools(tools)) {
      body.tools = tools;
    }

    if (response_format) {
      if (typeof response_format === 'string') {
        body.format = response_format;
      } else if (typeof response_format === 'object') {
        if (response_format.type === 'json_object') {
          body.format = 'json';
        } else if (response_format.type === 'json_schema') {
          body.format = response_format.json_schema?.schema || response_format.schema || 'json';
        }
      }
    }

    return body;
  }

  async complete(params, options = {}) {
    const { model } = params;
    const body = this.buildRequestBody(params, false);
    const externalSignal = this.resolveSignal(options, params);

    const { signal, cleanup } = this.createRequestSignal(externalSignal);
    let data;
    try {
      const response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal
      });

      if (!response.ok) {
        const errText = await response.text();
        const error = new Error(`Ollama error (${response.status}): ${errText}`);
        error.status = response.status;
        throw error;
      }

      data = await response.json();
    } finally {
      cleanup();
    }

    const toolCalls = normalizeOllamaToolCalls(data.message?.tool_calls);
    const promptTokens = data.prompt_eval_count || 10;
    const completionTokens = data.eval_count || 10;

    return {
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: Math.trunc(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: data.message?.content || (toolCalls ? null : ''),
            ...(toolCalls && { tool_calls: toolCalls })
          },
          finish_reason: toolCalls ? 'tool_calls' : 'stop'
        }
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens
      }
    };
  }

  async stream(params, onChunk, signalOrOptions) {
    const { model, id = Date.now() } = params;
    const body = this.buildRequestBody(params, true);
    const externalSignal = this.resolveSignal(signalOrOptions, params);
    const stallTimeoutMs = (signalOrOptions && typeof signalOrOptions === 'object' && signalOrOptions.stallTimeoutMs) || 0;
    const stallController = new AbortController();

    const { signal: reqSignal, clearTimer, cleanup } = this.createRequestSignal(
      externalSignal ? [externalSignal, stallController.signal] : stallController.signal
    );
    let watchdog = null;
    try {
      const response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: reqSignal
      });
      clearTimer();

      if (!response.ok) {
        const errText = await response.text();
        const error = new Error(`Ollama stream error: ${errText}`);
        error.status = response.status;
        throw error;
      }

      if (stallTimeoutMs > 0) {
        watchdog = this.createStreamWatchdog(stallTimeoutMs, (err) => stallController.abort(err));
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let toolCallIndex = 0;
      let sawToolCalls = false;

      onChunk(formatOpenAIChunk(id, model, '', null));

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

          try {
            const event = JSON.parse(trimmed);
            if (event.message?.content) {
              onChunk(formatOpenAIChunk(id, model, event.message.content, null));
            }
            const toolCalls = normalizeOllamaToolCalls(event.message?.tool_calls);
            if (toolCalls) {
              sawToolCalls = true;
              for (const tc of toolCalls) {
                const toolChunk = {
                  id: `chatcmpl-${id}`,
                  object: 'chat.completion.chunk',
                  created: Math.trunc(Date.now() / 1000),
                  model,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: toolCallIndex++,
                            id: tc.id,
                            type: 'function',
                            function: tc.function
                          }
                        ]
                      },
                      finish_reason: null
                    }
                  ]
                };
                onChunk(`data: ${JSON.stringify(toolChunk)}\n\n`);
              }
            }
            if (event.done) {
              const promptTokens = event.prompt_eval_count || 10;
              const completionTokens = event.eval_count || 10;
              const usage = {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: promptTokens + completionTokens
              };
              onChunk(formatOpenAIChunk(id, model, '', sawToolCalls ? 'tool_calls' : 'stop', usage));
            }
          } catch (_) {}
        }
      }
    } finally {
      watchdog?.stop();
      cleanup();
    }
  }
}

module.exports = OllamaProvider;
