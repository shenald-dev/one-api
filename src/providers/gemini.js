// Google Gemini Provider Adapter (Multi-Key Pooling & Full Tool Calling Translation)
const crypto = require('crypto');
const BaseProvider = require('./base');
const KeyPool = require('../engine/key-pool');
const { formatOpenAIChunk } = require('../engine/sse');
const { hasTools, toGeminiTools, extractGeminiToolCalls } = require('../engine/tools');

function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) {
    return schema.map(sanitizeGeminiSchema);
  }
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === 'additionalProperties' || key === '$id') {
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = sanitizeGeminiSchema(propSchema);
      }
      result.properties = props;
    } else if (key === 'items' && value && typeof value === 'object') {
      result.items = sanitizeGeminiSchema(value);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      result[key] = value.map(sanitizeGeminiSchema);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function buildGeminiUsage(usageMetadata) {
  const promptTokens = usageMetadata?.promptTokenCount || 0;
  const completionTokens = usageMetadata?.candidatesTokenCount || 0;
  const totalTokens = usageMetadata?.totalTokenCount || (promptTokens + completionTokens);
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens
  };

  if (usageMetadata && usageMetadata.cachedContentTokenCount !== undefined) {
    usage.prompt_tokens_details = {
      cached_tokens: Number(usageMetadata.cachedContentTokenCount || 0)
    };
  }

  return usage;
}

function mapGeminiFinishReason(finishReason, hasToolCalls) {
  if (hasToolCalls) return 'tool_calls';
  if (!finishReason || finishReason === 'STOP') return 'stop';
  if (finishReason === 'MAX_TOKENS') return 'length';
  return finishReason.toLowerCase();
}

class GeminiProvider extends BaseProvider {
  constructor(config = {}) {
    super('gemini', config);
    this.keyPool = new KeyPool(config.apiKey || '');
    this.baseUrl = config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta';
  }

  isConfigured() {
    return this.keyPool.hasKeys();
  }

  transformMessages(messages) {
    let systemInstruction = null;
    const contents = [];

    for (const msg of messages) {
      if (msg.role === 'system') {
        const text = typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((p) => p.text || '').join('\n')
            : '';
        if (text) {
          const prevText = systemInstruction?.parts?.[0]?.text;
          systemInstruction = { parts: [{ text: prevText ? `${prevText}\n\n${text}` : text }] };
        }
      } else if (msg.role === 'tool') {
        let responseContent = {};
        try {
          responseContent = typeof msg.content === 'string' ? JSON.parse(msg.content) : msg.content;
        } catch {
          responseContent = { content: msg.content };
        }
        contents.push({
          role: 'function',
          parts: [
            {
              functionResponse: {
                name: msg.name || 'tool_response',
                response: responseContent
              }
            }
          ]
        });
      } else {
        const role = msg.role === 'assistant' ? 'model' : 'user';
        const parts = [];

        if (role === 'model' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
          if (msg.content) {
            parts.push({ text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) });
          }
          for (const tc of msg.tool_calls) {
            let parsedArgs = {};
            try {
              parsedArgs = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments;
            } catch {
              parsedArgs = {};
            }
            parts.push({
              functionCall: {
                name: tc.function.name,
                args: parsedArgs
              }
            });
          }
        } else if (typeof msg.content === 'string') {
          parts.push({ text: msg.content });
        } else if (Array.isArray(msg.content)) {
          for (const item of msg.content) {
            if (typeof item === 'string') {
              parts.push({ text: item });
            } else if (item && item.type === 'text') {
              parts.push({ text: item.text || '' });
            } else if (item && item.type === 'image_url') {
              const url = item.image_url?.url || '';
              const match = url.match(/^data:(image\/[a-zA-Z]+);base64,(.+)$/);
              if (match) {
                parts.push({
                  inlineData: {
                    mimeType: match[1],
                    data: match[2]
                  }
                });
              }
            }
          }
        }

        if (parts.length > 0) {
          contents.push({ role, parts });
        }
      }
    }

    return { systemInstruction, contents };
  }

  cleanModelName(model) {
    return model.replace(/^(gemini|google)\//i, '');
  }

  buildRequestBody(params) {
    const { messages, temperature, max_tokens, top_p, stop, seed, tools, response_format } = params;
    const { systemInstruction, contents } = this.transformMessages(messages);

    const generationConfig = {
      ...(temperature !== undefined && { temperature }),
      ...(max_tokens !== undefined && { maxOutputTokens: max_tokens }),
      ...(top_p !== undefined && { topP: top_p }),
      ...(seed !== undefined && { seed }),
      ...(stop !== undefined && { stopSequences: Array.isArray(stop) ? stop : [stop] })
    };

    if (response_format && typeof response_format === 'object') {
      if (response_format.type === 'json_object') {
        generationConfig.responseMimeType = 'application/json';
      } else if (response_format.type === 'json_schema') {
        generationConfig.responseMimeType = 'application/json';
        const schema = response_format.json_schema?.schema || response_format.schema;
        if (schema && typeof schema === 'object') {
          generationConfig.responseSchema = sanitizeGeminiSchema(schema);
        }
      }
    }

    const body = {
      contents,
      ...(systemInstruction && { systemInstruction }),
      generationConfig
    };

    if (hasTools(tools)) {
      body.tools = toGeminiTools(tools);
    }

    return body;
  }

  async complete(params, options = {}) {
    const { model } = params;
    const targetModel = this.cleanModelName(model);
    const body = this.buildRequestBody(params);
    const externalSignal = this.resolveSignal(options, params);

    const apiKey = this.keyPool.getNextKey();
    const url = `${this.baseUrl}/models/${targetModel}:generateContent`;
    const { signal, cleanup } = this.createRequestSignal(externalSignal);
    let data;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(body),
        signal
      });

      if (!response.ok) {
        this.keyPool.recordFailure(apiKey, response.status);
        const errText = await response.text();
        let errJson;
        try { errJson = JSON.parse(errText); } catch (_) {}
        const msg = errJson?.error?.message || errText || `Gemini API error (${response.status})`;
        const error = new Error(msg);
        error.status = response.status;
        throw error;
      }

      this.keyPool.recordSuccess(apiKey);
      data = await response.json();
    } finally {
      cleanup();
    }

    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const content = parts.filter((p) => p.text).map((p) => p.text).join('');

    const toolCalls = extractGeminiToolCalls(parts);
    const finishReason = mapGeminiFinishReason(candidate?.finishReason, Boolean(toolCalls));

    const message = {
      role: 'assistant',
      content: content || (toolCalls ? null : '')
    };

    if (toolCalls) {
      message.tool_calls = toolCalls;
    }

    return {
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: Math.trunc(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: finishReason
        }
      ],
      usage: buildGeminiUsage(data.usageMetadata)
    };
  }

  async stream(params, onChunk, signalOrOptions) {
    const { model, id = Date.now() } = params;
    const targetModel = this.cleanModelName(model);
    const body = this.buildRequestBody(params);
    const externalSignal = this.resolveSignal(signalOrOptions, params);
    const stallTimeoutMs = (signalOrOptions && typeof signalOrOptions === 'object' && signalOrOptions.stallTimeoutMs) || 0;
    const stallController = new AbortController();

    const apiKey = this.keyPool.getNextKey();
    const url = `${this.baseUrl}/models/${targetModel}:streamGenerateContent?alt=sse`;
    const { signal: reqSignal, clearTimer, cleanup } = this.createRequestSignal(
      externalSignal ? [externalSignal, stallController.signal] : stallController.signal
    );
    let watchdog = null;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(body),
        signal: reqSignal
      });
      clearTimer();

      if (!response.ok) {
        this.keyPool.recordFailure(apiKey, response.status);
        const errText = await response.text();
        const error = new Error(`Gemini stream error: ${errText}`);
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
      let latestUsageMetadata = null;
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
          if (!trimmed || !trimmed.startsWith('data: ')) continue;
          const jsonStr = trimmed.slice(6);

          try {
            const chunkData = JSON.parse(jsonStr);
            const candidate = chunkData.candidates?.[0];
            const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];

            if (chunkData.usageMetadata) {
              latestUsageMetadata = chunkData.usageMetadata;
            }

            let textBuf = '';
            for (const part of parts) {
              if (part.text) {
                textBuf += part.text;
              }
              if (part.functionCall) {
                if (textBuf) {
                  onChunk(formatOpenAIChunk(id, model, textBuf, null));
                  textBuf = '';
                }
                sawToolCalls = true;
                let argsStr = '{}';
                try {
                  argsStr = JSON.stringify(part.functionCall.args || {});
                } catch {
                  argsStr = '{}';
                }
                const callId = `call_${crypto.randomBytes(6).toString('hex')}`;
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
                            id: callId,
                            type: 'function',
                            function: {
                              name: part.functionCall.name,
                              arguments: argsStr
                            }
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

            if (textBuf) {
              onChunk(formatOpenAIChunk(id, model, textBuf, null));
            }

            if (candidate?.finishReason) {
              const usage = buildGeminiUsage(latestUsageMetadata);
              const finishReason = mapGeminiFinishReason(candidate.finishReason, sawToolCalls);
              onChunk(formatOpenAIChunk(id, model, '', finishReason, usage));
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

module.exports = GeminiProvider;
