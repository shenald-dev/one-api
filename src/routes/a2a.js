// Native Agent2Agent (A2A) Protocol Gateway
const crypto = require('crypto');
const registry = require('../providers');
const aliasRegistry = require('../engine/aliases');
const guardrails = require('../engine/guardrails');
const { calculateCost } = require('../engine/cost');
const { flightRecorder } = require('../engine/flight-recorder');
const { initSSE, sendSSEChunk } = require('../engine/sse');
const { TOOLS } = require('../mcp/server');
const pkg = require('../../package.json');

const MAX_A2A_TASKS = 1000;
const TERMINAL_STATES = new Set(['completed', 'failed', 'canceled']);

const a2aTasks = new Map();

function pruneA2ATasks() {
  if (a2aTasks.size < MAX_A2A_TASKS) return;
  for (const [id, task] of a2aTasks.entries()) {
    if (TERMINAL_STATES.has(task.status.state)) {
      a2aTasks.delete(id);
      if (a2aTasks.size < MAX_A2A_TASKS) return;
    }
  }
  const oldestKey = a2aTasks.keys().next().value;
  if (oldestKey !== undefined) {
    a2aTasks.delete(oldestKey);
  }
}

function toPublicA2ATask(task) {
  return {
    id: task.id,
    contextId: task.contextId,
    kind: 'task',
    status: task.status,
    history: task.history,
    artifacts: task.artifacts,
    metadata: task.metadata
  };
}

function transitionTaskState(task, state, messageText = null) {
  const timestamp = new Date().toISOString();
  const statusObj = {
    state,
    timestamp
  };
  if (messageText) {
    statusObj.message = {
      role: 'agent',
      parts: [{ kind: 'text', text: messageText }]
    };
  }
  task.status = statusObj;
  task.history.push({ state, timestamp, ...(messageText ? { message: messageText } : {}) });
  return statusObj;
}

function extractMessageParts(message) {
  if (!message || !Array.isArray(message.parts)) return '';
  const segments = [];
  for (const part of message.parts) {
    if (!part || typeof part !== 'object') continue;
    if ((part.kind === 'text' || part.type === 'text' || typeof part.text === 'string') && typeof part.text === 'string') {
      segments.push(part.text);
    } else if ((part.kind === 'data' || part.type === 'data') && part.data !== undefined) {
      segments.push(typeof part.data === 'string' ? part.data : JSON.stringify(part.data));
    }
  }
  return segments.join('\n').trim();
}

function resolveTraceContext(req) {
  const headerTp = req.headers?.['traceparent'] || req.traceparent;
  const parsed = flightRecorder.parseTraceparent(headerTp);
  const traceId = parsed?.traceId || req.traceId || flightRecorder.generateTraceId();
  const parentSpanId = parsed?.parentSpanId || req.spanId || null;
  const spanId = flightRecorder.generateSpanId();
  const traceparent = flightRecorder.formatTraceparent(traceId, spanId);
  return { traceId, spanId, parentSpanId, traceparent };
}

function buildSkillsFromGateway() {
  const aliasList = typeof aliasRegistry.list === 'function'
    ? aliasRegistry.list()
    : aliasRegistry.getAll();

  const aliasSkills = aliasList.map((entry) => ({
    id: `route-${entry.id}`,
    name: `Route: ${entry.id}`,
    description: entry.description || `Semantic route to ${entry.target_model || entry.target}`,
    tags: ['llm', 'routing', entry.id],
    inputModes: ['text/plain', 'application/json'],
    outputModes: ['text/plain', 'application/json'],
    examples: [`Use the ${entry.id} model tier to answer a prompt.`]
  }));

  const toolSkills = TOOLS.map((tool) => ({
    id: tool.name,
    name: tool.name,
    description: tool.description,
    tags: ['gateway', 'mcp', 'tool'],
    inputModes: ['application/json', 'text/plain'],
    outputModes: ['application/json', 'text/plain']
  }));

  return [...aliasSkills, ...toolSkills];
}

function handleAgentCard(req, res) {
  const protoHeader = req.headers?.['x-forwarded-proto'];
  const protocol = (typeof protoHeader === 'string' ? protoHeader.split(',')[0].trim() : null) || req.protocol || 'http';
  const host = (typeof req.get === 'function' ? req.get('host') : null) || req.headers?.host || 'localhost:3000';
  const baseUrl = `${protocol}://${host}`;

  return res.status(200).json({
    name: 'one-api',
    description: 'Universal Edge LLM Gateway & Distributed Agent Runtime supporting A2A, MCP 2025-11-25, adaptive routing, guardrails, and deterministic tracing.',
    version: pkg.version,
    url: `${baseUrl}/a2a`,
    protocolVersion: '0.2.5',
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true
    },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    authentication: {
      schemes: ['bearer']
    },
    skills: buildSkillsFromGateway()
  });
}

function buildChatMessages(params, extractedText) {
  const messages = [];
  if (Array.isArray(params.history)) {
    for (const item of params.history) {
      if (!item || typeof item !== 'object') continue;
      const role = item.role === 'agent' || item.role === 'assistant' ? 'assistant' : (item.role === 'system' ? 'system' : 'user');
      const text = typeof item.content === 'string' ? item.content : extractMessageParts(item);
      if (text) {
        messages.push({ role, content: text });
      }
    }
  }
  const msgRole = params.message?.role === 'system' ? 'system' : (params.message?.role === 'agent' ? 'assistant' : 'user');
  messages.push({ role: msgRole, content: extractedText });
  return messages;
}

function recordA2ATrace({
  traceCtx,
  status,
  requestedModel,
  resolvedModel,
  providerName,
  guardrailViolations,
  upstreamMs,
  ttftMs,
  totalMs,
  promptTokens,
  completionTokens,
  cachedTokens,
  costUsd,
  messages,
  responsePreview,
  stream,
  error
}) {
  flightRecorder.record({
    id: `a2a_${traceCtx.traceId.slice(0, 8)}_${Date.now()}`,
    trace_id: traceCtx.traceId,
    span_id: traceCtx.spanId,
    parent_span_id: traceCtx.parentSpanId,
    traceparent: traceCtx.traceparent,
    timestamp: Date.now() - Math.max(0, totalMs),
    method: 'POST',
    path: '/a2a',
    source: 'a2a',
    status,
    model: requestedModel,
    resolved_model: resolvedModel,
    provider: providerName,
    cached: false,
    cache_type: 'NONE',
    guardrail_violated: guardrailViolations.length > 0,
    guardrail_violations: guardrailViolations,
    spans: {
      upstream_ms: upstreamMs,
      ttft_ms: ttftMs || 0,
      total_ms: totalMs
    },
    tokens: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      cache_read_tokens: cachedTokens,
      total_tokens: promptTokens + completionTokens,
      cost_usd: costUsd
    },
    requestSnapshot: {
      model: requestedModel,
      messages,
      stream: Boolean(stream)
    },
    response_preview: responsePreview,
    error: error || null
  });
}

async function handleMessageSend(id, params, req, res) {
  const extractedText = extractMessageParts(params?.message);
  if (!extractedText) {
    return res.status(400).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: 'Invalid params: message.parts with text or data content is required' }
    });
  }

  const traceCtx = resolveTraceContext(req);
  if (!res.headersSent) {
    res.setHeader('traceparent', traceCtx.traceparent);
  }

  pruneA2ATasks();
  const taskId = params.id || params.taskId || `a2a_${crypto.randomUUID()}`;
  const contextId = params.message?.contextId || params.contextId || `ctx_${crypto.randomUUID()}`;
  const requestedModel = params.metadata?.model || params.configuration?.model || params.model || 'smart';
  const resolvedModel = aliasRegistry.resolve(requestedModel);
  const provider = registry.resolveProvider(resolvedModel);

  const task = {
    id: taskId,
    contextId,
    status: null,
    history: [],
    artifacts: [],
    metadata: {
      traceId: traceCtx.traceId,
      traceparent: traceCtx.traceparent,
      model: resolvedModel,
      provider: provider.name,
      guardrail_violations: []
    },
    _abortController: new AbortController()
  };

  transitionTaskState(task, 'submitted');
  a2aTasks.set(taskId, task);
  transitionTaskState(task, 'working');

  const start = Date.now();
  const rawMessages = buildChatMessages(params, extractedText);

  let sanitizedMessages = rawMessages;
  let violations = [];
  try {
    const gRes = guardrails.processMessages(rawMessages);
    sanitizedMessages = gRes.messages;
    violations = gRes.violations || [];
    task.metadata.guardrail_violations = violations;
  } catch (gErr) {
    const totalMs = Math.max(0, Date.now() - start);
    transitionTaskState(task, 'failed', gErr.message);
    recordA2ATrace({
      traceCtx,
      status: gErr.status || 400,
      requestedModel,
      resolvedModel,
      providerName: provider.name,
      guardrailViolations: violations,
      upstreamMs: 0,
      totalMs,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      messages: rawMessages,
      stream: false,
      error: { code: gErr.code || 'GUARDRAILS_VIOLATION', message: gErr.message }
    });
    return res.status(200).json({ jsonrpc: '2.0', id, result: toPublicA2ATask(task) });
  }

  try {
    const uStart = Date.now();
    const result = await provider.complete({
      model: resolvedModel,
      messages: sanitizedMessages,
      temperature: params.metadata?.temperature ?? params.configuration?.temperature,
      max_tokens: params.metadata?.max_tokens ?? params.configuration?.max_tokens,
      signal: task._abortController.signal,
      id: `a2a-${taskId.slice(0, 12)}`
    });
    const upstreamMs = Math.max(0, Date.now() - uStart);

    if (task.status.state === 'canceled') {
      return res.status(200).json({ jsonrpc: '2.0', id, result: toPublicA2ATask(task) });
    }

    let content = result.choices?.[0]?.message?.content ?? '';
    if (guardrails.enabled && typeof content === 'string' && content.length > 0) {
      const scan = guardrails.scanText(content);
      if (scan.violations.length > 0) {
        content = scan.text;
        violations = [...new Set([...violations, ...scan.violations])];
        task.metadata.guardrail_violations = violations;
      }
    }

    const usage = result.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const cachedTokens = usage.prompt_tokens_details?.cached_tokens || 0;
    const costInfo = calculateCost(resolvedModel, promptTokens, completionTokens, cachedTokens);
    const totalMs = Math.max(0, Date.now() - start);

    task.artifacts = [
      {
        artifactId: `art_${crypto.randomBytes(6).toString('hex')}`,
        name: 'response',
        parts: [{ kind: 'text', text: content }],
        metadata: {
          model: resolvedModel,
          usage,
          cost_usd: costInfo.totalCost,
          traceparent: traceCtx.traceparent
        }
      }
    ];
    transitionTaskState(task, 'completed', content);

    recordA2ATrace({
      traceCtx,
      status: 200,
      requestedModel,
      resolvedModel,
      providerName: provider.name,
      guardrailViolations: violations,
      upstreamMs,
      totalMs,
      promptTokens,
      completionTokens,
      cachedTokens,
      costUsd: costInfo.totalCost,
      messages: sanitizedMessages,
      responsePreview: content,
      stream: false
    });

    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      result: toPublicA2ATask(task)
    });
  } catch (err) {
    const totalMs = Math.max(0, Date.now() - start);
    if (task.status.state !== 'canceled') {
      transitionTaskState(task, 'failed', err.message);
    }
    recordA2ATrace({
      traceCtx,
      status: err.status || 500,
      requestedModel,
      resolvedModel,
      providerName: provider.name,
      guardrailViolations: violations,
      upstreamMs: totalMs,
      totalMs,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      messages: sanitizedMessages,
      stream: false,
      error: { code: err.code || 'A2A_EXECUTION_ERROR', message: err.message }
    });
    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      result: toPublicA2ATask(task)
    });
  }
}

async function handleMessageStream(id, params, req, res) {
  const extractedText = extractMessageParts(params?.message);
  if (!extractedText) {
    return res.status(400).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: 'Invalid params: message.parts with text or data content is required' }
    });
  }

  const traceCtx = resolveTraceContext(req);
  if (!res.headersSent) {
    res.setHeader('traceparent', traceCtx.traceparent);
  }

  pruneA2ATasks();
  const taskId = params.id || params.taskId || `a2a_${crypto.randomUUID()}`;
  const contextId = params.message?.contextId || params.contextId || `ctx_${crypto.randomUUID()}`;
  const requestedModel = params.metadata?.model || params.configuration?.model || params.model || 'smart';
  const resolvedModel = aliasRegistry.resolve(requestedModel);
  const provider = registry.resolveProvider(resolvedModel);

  const task = {
    id: taskId,
    contextId,
    status: null,
    history: [],
    artifacts: [],
    metadata: {
      traceId: traceCtx.traceId,
      traceparent: traceCtx.traceparent,
      model: resolvedModel,
      provider: provider.name,
      guardrail_violations: []
    },
    _abortController: new AbortController()
  };

  transitionTaskState(task, 'submitted');
  a2aTasks.set(taskId, task);

  initSSE(res);

  req.on('close', () => {
    if (!TERMINAL_STATES.has(task.status.state)) {
      task._abortController.abort();
    }
  });

  const sendA2AEvent = (resultObj) => {
    sendSSEChunk(res, `data: ${JSON.stringify({ jsonrpc: '2.0', id, result: resultObj })}\n\n`);
  };

  const workingStatus = transitionTaskState(task, 'working');
  sendA2AEvent({
    kind: 'status-update',
    taskId,
    contextId,
    status: workingStatus,
    final: false
  });

  const start = Date.now();
  const rawMessages = buildChatMessages(params, extractedText);

  let sanitizedMessages = rawMessages;
  let violations = [];
  try {
    const gRes = guardrails.processMessages(rawMessages);
    sanitizedMessages = gRes.messages;
    violations = gRes.violations || [];
    task.metadata.guardrail_violations = violations;
  } catch (gErr) {
    const failedStatus = transitionTaskState(task, 'failed', gErr.message);
    sendA2AEvent({
      kind: 'status-update',
      taskId,
      contextId,
      status: failedStatus,
      final: true
    });
    if (!res.writableEnded) res.end();
    return;
  }

  const artifactId = `art_${crypto.randomBytes(6).toString('hex')}`;
  const streamDLP = guardrails.enabled ? guardrails.createStreamGuardrail() : null;
  let fullContent = '';
  let sseLineBuffer = '';
  let ttftMs = 0;
  let firstChunk = false;
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  const emitDelta = (deltaText) => {
    if (!deltaText) return;
    let safeText = deltaText;
    if (streamDLP) {
      safeText = streamDLP(deltaText);
      if (streamDLP.violations.length > 0) {
        violations = [...new Set([...violations, ...streamDLP.violations])];
        task.metadata.guardrail_violations = violations;
      }
    }
    if (!firstChunk) {
      firstChunk = true;
      ttftMs = Math.max(0, Date.now() - start);
    }
    fullContent += safeText;
    sendA2AEvent({
      kind: 'artifact-update',
      taskId,
      contextId,
      artifact: {
        artifactId,
        name: 'response',
        parts: [{ kind: 'text', text: safeText }]
      },
      append: true,
      lastChunk: false
    });
  };

  try {
    const uStart = Date.now();
    if (typeof provider.stream === 'function') {
      await provider.stream(
        {
          model: resolvedModel,
          messages: sanitizedMessages,
          temperature: params.metadata?.temperature ?? params.configuration?.temperature,
          max_tokens: params.metadata?.max_tokens ?? params.configuration?.max_tokens,
          id: `a2a-${taskId.slice(0, 12)}`
        },
        (rawChunk) => {
          sseLineBuffer += rawChunk;
          const lines = sseLineBuffer.split('\n');
          sseLineBuffer = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payloadStr = trimmed.slice(5).trim();
            if (!payloadStr || payloadStr === '[DONE]') continue;
            try {
              const parsed = JSON.parse(payloadStr);
              if (parsed.usage) usage = parsed.usage;
              const deltaText = parsed.choices?.[0]?.delta?.content;
              if (typeof deltaText === 'string' && deltaText.length > 0) {
                emitDelta(deltaText);
              }
            } catch {
              // Ignore non-JSON SSE lines
            }
          }
        },
        task._abortController.signal
      );
      if (streamDLP && typeof streamDLP.flush === 'function') {
        const flushed = streamDLP.flush();
        if (flushed) {
          fullContent += flushed;
          sendA2AEvent({
            kind: 'artifact-update',
            taskId,
            contextId,
            artifact: {
              artifactId,
              name: 'response',
              parts: [{ kind: 'text', text: flushed }]
            },
            append: true,
            lastChunk: true
          });
        }
      }
    } else {
      const result = await provider.complete({
        model: resolvedModel,
        messages: sanitizedMessages,
        signal: task._abortController.signal,
        id: `a2a-${taskId.slice(0, 12)}`
      });
      if (result.usage) usage = result.usage;
      const text = result.choices?.[0]?.message?.content ?? '';
      emitDelta(text);
    }

    const upstreamMs = Math.max(0, Date.now() - uStart);
    const totalMs = Math.max(0, Date.now() - start);
    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const cachedTokens = usage.prompt_tokens_details?.cached_tokens || 0;
    const costInfo = calculateCost(resolvedModel, promptTokens, completionTokens, cachedTokens);

    task.artifacts = [
      {
        artifactId,
        name: 'response',
        parts: [{ kind: 'text', text: fullContent }],
        metadata: {
          model: resolvedModel,
          usage,
          cost_usd: costInfo.totalCost,
          traceparent: traceCtx.traceparent
        }
      }
    ];

    const finalState = task.status.state === 'canceled' ? 'canceled' : 'completed';
    const finalStatus = finalState === 'canceled'
      ? task.status
      : transitionTaskState(task, 'completed', fullContent);

    recordA2ATrace({
      traceCtx,
      status: 200,
      requestedModel,
      resolvedModel,
      providerName: provider.name,
      guardrailViolations: violations,
      upstreamMs,
      ttftMs,
      totalMs,
      promptTokens,
      completionTokens,
      cachedTokens,
      costUsd: costInfo.totalCost,
      messages: sanitizedMessages,
      responsePreview: fullContent,
      stream: true
    });

    sendA2AEvent({
      kind: 'status-update',
      taskId,
      contextId,
      status: finalStatus,
      final: true
    });
    if (!res.writableEnded) res.end();
  } catch (err) {
    const totalMs = Math.max(0, Date.now() - start);
    const failedStatus = task.status.state === 'canceled'
      ? task.status
      : transitionTaskState(task, 'failed', err.message);

    recordA2ATrace({
      traceCtx,
      status: err.status || 500,
      requestedModel,
      resolvedModel,
      providerName: provider.name,
      guardrailViolations: violations,
      upstreamMs: totalMs,
      ttftMs,
      totalMs,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      messages: sanitizedMessages,
      stream: true,
      error: { code: err.code || 'A2A_STREAM_ERROR', message: err.message }
    });

    sendA2AEvent({
      kind: 'status-update',
      taskId,
      contextId,
      status: failedStatus,
      final: true
    });
    if (!res.writableEnded) res.end();
  }
}

async function handleA2ARpc(req, res) {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: Invalid JSON-RPC request body' }
    });
  }

  const { id = null, method, params = {} } = body;
  if (!method || typeof method !== 'string') {
    return res.status(400).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request: method is required' }
    });
  }

  switch (method) {
    case 'message/send':
      return handleMessageSend(id, params, req, res);

    case 'message/stream':
      return handleMessageStream(id, params, req, res);

    case 'tasks/get': {
      const taskId = params?.id || params?.taskId;
      if (!taskId) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: task id is required' }
        });
      }
      const task = a2aTasks.get(taskId);
      if (!task) {
        return res.status(404).json({
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: `Task not found: ${taskId}` }
        });
      }
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: toPublicA2ATask(task)
      });
    }

    case 'tasks/cancel': {
      const taskId = params?.id || params?.taskId;
      if (!taskId) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: task id is required' }
        });
      }
      const task = a2aTasks.get(taskId);
      if (!task) {
        return res.status(404).json({
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: `Task not found: ${taskId}` }
        });
      }
      if (TERMINAL_STATES.has(task.status.state)) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: `Task cannot be canceled in terminal state: ${task.status.state}` }
        });
      }
      task._abortController.abort();
      transitionTaskState(task, 'canceled', 'Canceled by client');
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: toPublicA2ATask(task)
      });
    }

    default:
      return res.status(404).json({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
  }
}

module.exports = {
  handleAgentCard,
  handleA2ARpc,
  _a2aTasks: a2aTasks
};
