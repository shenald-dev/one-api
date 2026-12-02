// Anthropic Claude Provider Adapter (Multi-Key Pooling & Full Tool Calling Translation)
const BaseProvider = require('./base');
const KeyPool = require('../engine/key-pool');
const { formatOpenAIChunk } = require('../engine/sse');
const {
  hasTools,
  toAnthropicTools,
  toAnthropicToolChoice,
  extractAnthropicToolCalls
} = require('../engine/tools');

function buildAnthropicUsage(rawUsage) {
  const inputTokens = rawUsage?.input_tokens || 0;
  const cacheRead = rawUsage?.cache_read_input_tokens || 0;
  const cacheCreation = rawUsage?.cache_creation_input_tokens || 0;
  const outputTokens = rawUsage?.output_tokens || 0;
  const totalPrompt = inputTokens + cacheRead + cacheCreation;

  const usage = {
    prompt_tokens: totalPrompt,
    completion_tokens: outputTokens,
    total_tokens: totalPrompt + outputTokens
  };

  if (rawUsage && (rawUsage.cache_read_input_tokens !== undefined || rawUsage.cache_creation_input_tokens !== undefined)) {
    usage.prompt_tokens_details = {
      cached_tokens: cacheRead + cacheCreation
    };
  }

  return usage;
}

class AnthropicProvider extends BaseProvider {
  constructor(config = {}) {
    super('anthropic', config);
    this.keyPool = new KeyPool(config.apiKey || '');
    this.baseUrl = config.baseUrl || 'https://api.anthropic.com/v1';
    this.apiVersion = config.apiVersion || '2023-06-01';
  }

  isConfigured() {
    return this.keyPool.hasKeys();
  }

  transformMessages(messages) {
    let systemPrompt = '';
    const anthropicMessages = [];

    for (const msg of messages) {
      if (msg.role === 'system') {
        const text = typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((p) => p.text || '').join('\n')
            : '';
        systemPrompt = systemPrompt ? `${systemPrompt}\n\n${text}` : text;
      } else if (msg.role === 'tool') {
        const toolResultBlock = {
          type: 'tool_result',
          tool_use_id: msg.tool_call_id || 'unknown_tool_id',
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '')
        };

        if (anthropicMessages.length > 0 && anthropicMessages[anthropicMessages.length - 1].role === 'user') {
          const prev = anthropicMessages[anthropicMessages.length - 1];
          if (Array.isArray(prev.content)) {
            prev.content.push(toolResultBlock);
          } else {
            prev.content = [{ type: 'text', text: prev.content }, toolResultBlock];
          }
        } else {
          anthropicMessages.push({
            role: 'user',
            content: [toolResultBlock]
          });
        }
      } else {
        const role = msg.role === 'assistant' ? 'assistant' : 'user';
        let content = msg.content;

        if (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
          const blocks = [];
          if (content) {
            blocks.push({ type: 'text', text: typeof content === 'string' ? content : JSON.stringify(content) });
          }
          for (const tc of msg.tool_calls) {
            let parsedArgs = {};
            try {
              parsedArgs = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments;
            } catch {
              parsedArgs = {};
            }
            blocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.function.name,
              input: parsedArgs
            });
          }
          content = blocks;
        } else if (Array.isArray(content)) {
          content = content.map((part) => {
            if (typeof part === 'string') return { type: 'text', text: part };
            if (part.type === 'text') return { type: 'text', text: part.text || '' };
            if (part.type === 'image_url') {
              const url = part.image_url?.url || '';
              const match = url.match(/^data:(image\/[a-zA-Z]+);base64,(.+)$/);
              if (match) {
                return {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: match[1],
                    data: match[2]
                  }
                };
              }
            }
            return { type: 'text', text: JSON.stringify(part) };
          });
        }

        if (anthropicMessages.length > 0 && anthropicMessages[anthropicMessages.length - 1].role === role) {
          const prev = anthropicMessages[anthropicMessages.length - 1];
          if (typeof prev.content === 'string' && typeof content === 'string') {
            prev.content += '\n\n' + content;
          } else {
            const prevParts = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content }];
            const currParts = Array.isArray(content) ? content : [{ type: 'text', text: content }];
            prev.content = [...prevParts, ...currParts];
          }
        } else {
          anthropicMessages.push({ role, content });
        }
      }
    }

    return { systemPrompt, anthropicMessages };
  }

  mapStopReason(reason) {
    switch (reason) {
      case 'end_turn':
      case 'stop_sequence':
        return 'stop';
      case 'max_tokens':
        return 'length';
      case 'tool_use':
        return 'tool_calls';
      default:
        return 'stop';
    }
  }

  buildRequestBody(params, isStreaming) {
    const { model, messages, temperature, max_tokens, top_p, stop, tools, tool_choice, response_format } = params;
    let { systemPrompt, anthropicMessages } = this.transformMessages(messages);
    let syntheticToolName = null;

    const appendSystemInstruction = (instruction) => {
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${instruction}` : instruction;
    };

    const body = {
      model,
      messages: anthropicMessages,
      max_tokens: max_tokens || 4096,
      ...(isStreaming && { stream: true }),
      ...(temperature !== undefined && { temperature }),
      ...(top_p !== undefined && { top_p }),
      ...(stop !== undefined && { stop_sequences: Array.isArray(stop) ? stop : [stop] })
    };

    if (hasTools(tools)) {
      body.tools = toAnthropicTools(tools);
      const choice = toAnthropicToolChoice(tool_choice);
      if (choice) body.tool_choice = choice;
    }

    if (response_format && typeof response_format === 'object') {
      if (response_format.type === 'json_object') {
        appendSystemInstruction(
          'You must respond with valid JSON only. Do not include markdown code fences, explanations, or any text outside the JSON object.'
        );
      } else if (response_format.type === 'json_schema') {
        const schemaObj = response_format.json_schema || {};
        const inputSchema = schemaObj.schema || response_format.schema || { type: 'object', properties: {} };
        if (!hasTools(tools)) {
          syntheticToolName = (schemaObj.name || 'structured_output')
            .replace(/[^a-zA-Z0-9_-]/g, '_')
            .slice(0, 64) || 'structured_output';
          body.tools = [
            {
              name: syntheticToolName,
              description: schemaObj.description || 'Return structured JSON matching the requested schema.',
              input_schema: inputSchema
            }
          ];
          body.tool_choice = { type: 'tool', name: syntheticToolName };
        } else {
          appendSystemInstruction(
            `Respond with valid JSON matching this JSON Schema (no markdown code fences):\n${JSON.stringify(inputSchema)}`
          );
        }
      }
    }

    if (systemPrompt) {
      body.system = systemPrompt;
    }

    return { body, syntheticToolName };
  }

  async complete(params, options = {}) {
    const { model } = params;
    const { body, syntheticToolName } = this.buildRequestBody(params, false);
    const externalSignal = this.resolveSignal(options, params);

    const apiKey = this.keyPool.getNextKey();
    const { signal, cleanup } = this.createRequestSignal(externalSignal);
    let data;
    try {
      const response = await fetch(`${this.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': this.apiVersion
        },
        body: JSON.stringify(body),
        signal
      });

      if (!response.ok) {
        this.keyPool.recordFailure(apiKey, response.status);
        const errText = await response.text();
        let errJson;
        try { errJson = JSON.parse(errText); } catch (_) {}
        const msg = errJson?.error?.message || errText || `Anthropic API error (${response.status})`;
        const error = new Error(msg);
        error.status = response.status;
        throw error;
      }

      this.keyPool.recordSuccess(apiKey);
      data = await response.json();
    } finally {
      cleanup();
    }

    if (syntheticToolName && Array.isArray(data.content)) {
      const structuredBlock = data.content.find((p) => p.type === 'tool_use' && p.name === syntheticToolName);
      if (structuredBlock) {
        const jsonContent = typeof structuredBlock.input === 'string'
          ? structuredBlock.input
          : JSON.stringify(structuredBlock.input ?? {});
        return {
          id: `chatcmpl-${data.id || Date.now()}`,
          object: 'chat.completion',
          created: Math.trunc(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: jsonContent
              },
              finish_reason: data.stop_reason === 'max_tokens' ? 'length' : 'stop'
            }
          ],
          usage: buildAnthropicUsage(data.usage)
        };
      }
    }

    const textContent = Array.isArray(data.content)
      ? data.content.filter((p) => p.type === 'text').map((p) => p.text || '').join('')
      : '';

    const toolCalls = extractAnthropicToolCalls(data.content);
    const finishReason = toolCalls ? 'tool_calls' : this.mapStopReason(data.stop_reason);

    const message = {
      role: 'assistant',
      content: textContent || (toolCalls ? null : '')
    };

    if (toolCalls) {
      message.tool_calls = toolCalls;
    }

    return {
      id: `chatcmpl-${data.id || Date.now()}`,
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
      usage: buildAnthropicUsage(data.usage)
    };
  }

  async stream(params, onChunk, signalOrOptions) {
    const { model, id = Date.now() } = params;
    const { body, syntheticToolName } = this.buildRequestBody(params, true);
    const externalSignal = this.resolveSignal(signalOrOptions, params);
    const stallTimeoutMs = (signalOrOptions && typeof signalOrOptions === 'object' && signalOrOptions.stallTimeoutMs) || 0;
    const stallController = new AbortController();

    const apiKey = this.keyPool.getNextKey();
    const { signal: reqSignal, clearTimer, cleanup } = this.createRequestSignal(
      externalSignal ? [externalSignal, stallController.signal] : stallController.signal
    );
    let watchdog = null;
    try {
      const response = await fetch(`${this.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': this.apiVersion
        },
        body: JSON.stringify(body),
        signal: reqSignal
      });
      clearTimer();

      if (!response.ok) {
        this.keyPool.recordFailure(apiKey, response.status);
        const errText = await response.text();
        const error = new Error(`Anthropic stream error: ${errText}`);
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
      let usageState = { input_tokens: 0, output_tokens: 0 };
      let currentToolCall = null;
      let toolCallIndex = -1;
      let sawRealToolCall = false;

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
          if (jsonStr === '[DONE]') continue;

          try {
            const event = JSON.parse(jsonStr);
            if (event.type === 'message_start' && event.message?.usage) {
              usageState = {
                ...usageState,
                ...event.message.usage
              };
            } else if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
              const isSynthetic = Boolean(syntheticToolName && event.content_block.name === syntheticToolName);
              if (!isSynthetic) {
                toolCallIndex++;
                sawRealToolCall = true;
              }
              currentToolCall = {
                id: event.content_block.id,
                name: event.content_block.name,
                index: toolCallIndex,
                isSynthetic
              };
            } else if (event.type === 'content_block_stop') {
              currentToolCall = null;
            } else if (event.type === 'content_block_delta') {
              if (event.delta?.type === 'text_delta' && !syntheticToolName) {
                onChunk(formatOpenAIChunk(id, model, event.delta.text, null));
              } else if (event.delta?.type === 'input_json_delta' && currentToolCall) {
                if (currentToolCall.isSynthetic) {
                  if (event.delta.partial_json) {
                    onChunk(formatOpenAIChunk(id, model, event.delta.partial_json, null));
                  }
                } else {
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
                              index: currentToolCall.index,
                              id: currentToolCall.id,
                              type: 'function',
                              function: {
                                name: currentToolCall.name,
                                arguments: event.delta.partial_json || ''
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
            } else if (event.type === 'message_delta') {
              if (event.usage) {
                usageState = {
                  ...usageState,
                  ...event.usage
                };
              }
              const rawStop = event.delta?.stop_reason;
              const finishReason = sawRealToolCall
                ? 'tool_calls'
                : (syntheticToolName && rawStop === 'tool_use')
                  ? 'stop'
                  : this.mapStopReason(rawStop);
              const usage = buildAnthropicUsage(usageState);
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

module.exports = AnthropicProvider;
