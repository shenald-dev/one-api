// Built-in Zero-Config Local / Fallback Provider (With Mock Tool & Structured Output Support)
const BaseProvider = require('./base');
const { formatOpenAIChunk } = require('../engine/sse');
const { estimateMessagesTokens, estimateTextTokens } = require('../engine/tokenizer');

function generateMockFromSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object') {
    return { status: 'ok', mock: true };
  }
  if (schema.const !== undefined) {
    return schema.const;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum[0];
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return generateMockFromSchema(schema.anyOf[0], depth + 1);
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return generateMockFromSchema(schema.oneOf[0], depth + 1);
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const merged = { type: 'object', properties: {}, required: [] };
    for (const sub of schema.allOf) {
      if (sub && typeof sub === 'object') {
        if (sub.properties) Object.assign(merged.properties, sub.properties);
        if (Array.isArray(sub.required)) merged.required.push(...sub.required);
      }
    }
    if (Object.keys(merged.properties).length > 0) {
      return generateMockFromSchema(merged, depth + 1);
    }
    return generateMockFromSchema(schema.allOf[0], depth + 1);
  }
  if (schema.default !== undefined) {
    return schema.default;
  }

  let resolvedType = Array.isArray(schema.type)
    ? (schema.type.find((t) => t !== 'null') || schema.type[0])
    : schema.type;

  if (!resolvedType) {
    if (schema.properties || Array.isArray(schema.required)) resolvedType = 'object';
    else if (schema.items) resolvedType = 'array';
  }

  switch (resolvedType) {
    case 'object': {
      if (depth >= 6) return {};
      const out = {};
      const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
      const required = Array.isArray(schema.required) ? schema.required : [];
      for (const [key, propSchema] of Object.entries(props)) {
        out[key] = generateMockFromSchema(propSchema, depth + 1);
      }
      for (const reqKey of required) {
        if (!(reqKey in out)) {
          out[reqKey] = 'mock_value';
        }
      }
      if (Object.keys(out).length === 0 && !schema.properties) {
        return { status: 'ok', mock: true };
      }
      return out;
    }
    case 'array': {
      if (depth >= 6) return [];
      const minItems = typeof schema.minItems === 'number' ? schema.minItems : 1;
      const maxItems = typeof schema.maxItems === 'number' ? schema.maxItems : minItems;
      const count = Math.min(Math.max(minItems, 0), maxItems, 5);
      const items = [];
      for (let i = 0; i < count; i++) {
        items.push(schema.items ? generateMockFromSchema(schema.items, depth + 1) : 'mock_item');
      }
      return items;
    }
    case 'string': {
      let str = 'mock_string';
      if (schema.format === 'email') str = 'mock@example.com';
      else if (schema.format === 'uri' || schema.format === 'url') str = 'https://example.com';
      else if (schema.format === 'uuid') str = '00000000-0000-4000-8000-000000000000';
      else if (schema.format === 'date-time') str = '2026-01-01T00:00:00Z';
      else if (schema.format === 'date') str = '2026-01-01';

      if (typeof schema.minLength === 'number' && str.length < schema.minLength) {
        str = str.padEnd(schema.minLength, 'a');
      }
      if (typeof schema.maxLength === 'number' && str.length > schema.maxLength) {
        str = str.slice(0, schema.maxLength);
      }
      return str;
    }
    case 'integer': {
      let val = typeof schema.minimum === 'number'
        ? Math.ceil(schema.minimum)
        : (typeof schema.exclusiveMinimum === 'number' ? Math.floor(schema.exclusiveMinimum) + 1 : 1);
      if (typeof schema.maximum === 'number' && val > schema.maximum) {
        val = Math.floor(schema.maximum);
      }
      if (typeof schema.exclusiveMaximum === 'number' && val >= schema.exclusiveMaximum) {
        val = Math.ceil(schema.exclusiveMaximum) - 1;
      }
      return val;
    }
    case 'number': {
      let val = typeof schema.minimum === 'number'
        ? schema.minimum
        : (typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum + 0.5 : 1.5);
      if (typeof schema.maximum === 'number' && val > schema.maximum) {
        val = schema.maximum;
      }
      if (typeof schema.exclusiveMaximum === 'number' && val >= schema.exclusiveMaximum) {
        val = schema.exclusiveMaximum - 0.5;
      }
      return val;
    }
    case 'boolean':
      return true;
    case 'null':
      return null;
    default:
      return { status: 'ok', mock: true };
  }
}

class MockProvider extends BaseProvider {
  constructor() {
    super('local-mock');
  }

  isConfigured() {
    return true;
  }

  buildMockContent(params) {
    const { model, response_format } = params;
    if (response_format && typeof response_format === 'object') {
      if (response_format.type === 'json_object') {
        return JSON.stringify({
          status: 'ok',
          mock: true,
          model,
          message: 'This is a mock response from the unified API.'
        });
      }
      if (response_format.type === 'json_schema') {
        const schema = response_format.json_schema?.schema || response_format.schema;
        return JSON.stringify(generateMockFromSchema(schema));
      }
    }
    return 'This is a mock response from the unified API.';
  }

  async complete(params, options = {}) {
    const signal = this.resolveSignal(options, params);
    if (signal?.aborted) {
      throw this.createAbortError(signal);
    }

    const { model, messages, tools, tool_choice, id = 'mock-' + Date.now() } = params;

    let content = this.buildMockContent(params);
    let tool_calls = undefined;
    let finish_reason = 'stop';

    if (Array.isArray(tools) && tools.length > 0 && (tool_choice === 'required' || (typeof tool_choice === 'object' && tool_choice.type === 'function'))) {
      const targetTool = typeof tool_choice === 'object' && tool_choice.function?.name
        ? tools.find((t) => (t.function?.name || t.name) === tool_choice.function.name) || tools[0]
        : tools[0];

      const fn = targetTool.function || targetTool;
      tool_calls = [
        {
          id: `call_${Math.random().toString(36).substring(2, 10)}`,
          type: 'function',
          function: {
            name: fn.name,
            arguments: JSON.stringify({ query: 'sample_mock_arg' })
          }
        }
      ];
      content = null;
      finish_reason = 'tool_calls';
    }

    const promptTokens = estimateMessagesTokens(messages);
    const completionTokens = tool_calls ? 20 : estimateTextTokens(content || '');

    return {
      id: `chatcmpl-${id}`,
      object: 'chat.completion',
      created: Math.trunc(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content,
            ...(tool_calls && { tool_calls })
          },
          finish_reason
        }
      ],
      usage: {
        prompt_tokens: promptTokens || 10,
        completion_tokens: completionTokens || 10,
        total_tokens: (promptTokens || 10) + (completionTokens || 10)
      }
    };
  }

  async stream(params, onChunk, signalOrOptions) {
    const signal = this.resolveSignal(signalOrOptions, params);
    if (signal?.aborted) {
      throw this.createAbortError(signal);
    }

    const { model, messages, id = 'mock-' + Date.now() } = params;
    const content = this.buildMockContent(params);
    const words = content.split(' ');

    const promptTokens = estimateMessagesTokens(messages);
    const completionTokens = estimateTextTokens(content);

    onChunk(formatOpenAIChunk(id, model, '', null));

    for (let i = 0; i < words.length; i++) {
      if (signal && signal.aborted) {
        throw this.createAbortError(signal);
      }
      const word = (i === 0 ? '' : ' ') + words[i];
      onChunk(formatOpenAIChunk(id, model, word, null));
    }

    const usage = {
      prompt_tokens: promptTokens || 10,
      completion_tokens: completionTokens || 10,
      total_tokens: (promptTokens || 10) + (completionTokens || 10)
    };
    onChunk(formatOpenAIChunk(id, model, '', 'stop', usage));
  }
}

module.exports = MockProvider;
