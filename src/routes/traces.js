// Traces and Flight Recorder HTTP Endpoints
const { flightRecorder } = require('../engine/flight-recorder');
const registry = require('../providers');
const aliasRegistry = require('../engine/aliases');
const guardrails = require('../engine/guardrails');
const { calculateCost } = require('../engine/cost');

function handleGetTraces(req, res) {
  const {
    limit,
    offset,
    model,
    provider,
    status,
    errorsOnly,
    slowThresholdMs,
    source
  } = req.query;

  const parsedStatus = status !== undefined ? parseInt(status, 10) : null;

  const result = flightRecorder.query({
    limit: limit ? parseInt(limit, 10) : 50,
    offset: offset ? parseInt(offset, 10) : 0,
    model: model || null,
    provider: provider || null,
    status: parsedStatus !== null && !Number.isNaN(parsedStatus) ? parsedStatus : null,
    errorsOnly: errorsOnly === 'true' || errorsOnly === '1',
    slowThresholdMs: slowThresholdMs ? parseInt(slowThresholdMs, 10) : 0,
    source: source || null
  });

  res.status(200).json({
    gateway: 'one-api',
    ...result
  });
}

function handleGetTraceById(req, res) {
  const { traceId } = req.params;
  const trace = flightRecorder.getTrace(traceId);

  if (!trace) {
    return res.status(404).json({
      error: `Trace not found for id: ${traceId}`
    });
  }

  res.status(200).json(trace);
}

function handleGetTraceStats(req, res) {
  const stats = flightRecorder.getStats();
  res.status(200).json({
    gateway: 'one-api',
    ...stats
  });
}

function handleExportOpenTelemetry(req, res) {
  const otel = flightRecorder.exportOpenTelemetry(req.query?.limit);
  res.status(200).json(otel);
}

async function handleReplayTrace(req, res) {
  const { traceId } = req.params;
  const trace = flightRecorder.getTrace(traceId);

  if (!trace) {
    return res.status(404).json({
      error: `Trace not found for replay: ${traceId}`
    });
  }

  const snapshot = trace.requestSnapshot || null;
  const hasSnapshotMessages = Array.isArray(snapshot?.messages) && snapshot.messages.length > 0;

  const requestedModel = req.body?.model || snapshot?.model || trace.model || 'gpt-4o';
  const targetModel = aliasRegistry.resolve(requestedModel);
  const provider = registry.resolveProvider(targetModel);

  const rawMessages = Array.isArray(req.body?.messages) && req.body.messages.length > 0
    ? req.body.messages
    : (hasSnapshotMessages
      ? snapshot.messages
      : [{ role: 'user', content: `Replay of trace ${traceId} (model: ${targetModel})` }]);

  let sanitizedMessages;
  let guardrailViolations = [];
  try {
    const gRes = guardrails.processMessages(rawMessages);
    sanitizedMessages = gRes.messages;
    guardrailViolations = gRes.violations || [];
  } catch (guardrailErr) {
    return res.status(guardrailErr.status || 400).json({
      error: guardrailErr.message,
      original_trace_id: traceId
    });
  }

  const temperature = req.body?.temperature ?? snapshot?.temperature;
  const maxTokens = req.body?.max_tokens ?? snapshot?.max_tokens;
  const responseFormat = req.body?.response_format ?? snapshot?.response_format;

  const replayTraceId = flightRecorder.generateTraceId();
  const replaySpanId = flightRecorder.generateSpanId();
  const replayTraceparent = flightRecorder.formatTraceparent(replayTraceId, replaySpanId);
  const start = Date.now();

  try {
    const completeParams = {
      model: targetModel,
      messages: sanitizedMessages,
      id: `replay-${traceId.slice(0, 8)}-${start}`
    };
    if (temperature !== undefined) completeParams.temperature = temperature;
    if (maxTokens !== undefined) completeParams.max_tokens = maxTokens;
    if (responseFormat !== undefined) completeParams.response_format = responseFormat;

    const result = await provider.complete(completeParams);
    const elapsed = Math.max(0, Date.now() - start);

    let content = result.choices?.[0]?.message?.content ?? '';
    if (guardrails.enabled && typeof content === 'string' && content.length > 0) {
      const scan = guardrails.scanText(content);
      if (scan.violations.length > 0) {
        content = scan.text;
        result.choices[0].message.content = content;
        guardrailViolations = [...new Set([...guardrailViolations, ...scan.violations])];
      }
    }

    const usage = result.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const cachedTokens = usage.prompt_tokens_details?.cached_tokens || 0;
    const costInfo = calculateCost(targetModel, promptTokens, completionTokens, cachedTokens);

    flightRecorder.record({
      id: `flight_${replayTraceId.slice(0, 8)}_${Date.now()}`,
      trace_id: replayTraceId,
      span_id: replaySpanId,
      parent_span_id: trace.span_id || null,
      parent_trace_id: traceId,
      parentTraceId: traceId,
      traceparent: replayTraceparent,
      timestamp: start,
      method: 'POST',
      path: `/v1/traces/${traceId}/replay`,
      source: 'replay',
      status: 200,
      model: requestedModel,
      resolved_model: targetModel,
      provider: provider.name,
      cached: false,
      cache_type: 'NONE',
      guardrail_violated: guardrailViolations.length > 0,
      guardrail_violations: guardrailViolations,
      spans: {
        upstream_ms: elapsed,
        total_ms: elapsed
      },
      tokens: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        cache_read_tokens: cachedTokens,
        total_tokens: promptTokens + completionTokens,
        cost_usd: costInfo.totalCost
      },
      requestSnapshot: {
        model: requestedModel,
        messages: sanitizedMessages,
        temperature,
        max_tokens: maxTokens,
        response_format: responseFormat,
        stream: false
      },
      response_preview: typeof content === 'string' ? content : JSON.stringify(content)
    });

    const origModel = trace.resolved_model || trace.model || null;
    const origLatencyMs = trace.spans?.total_ms ?? 0;
    const origCostUsd = trace.tokens?.cost_usd ?? 0;
    const origPreview = trace.response_preview || (trace.error?.message ? `Error: ${trace.error.message}` : null);
    const deterministicSnapshotUsed = hasSnapshotMessages && !req.body?.messages;

    res.status(200).json({
      replay: {
        original_trace_id: traceId,
        replay_trace_id: replayTraceId,
        original_model: trace.model,
        original_status: trace.status,
        replayed_model: targetModel,
        replayed_latency_ms: elapsed,
        model_requested: requestedModel,
        model_served: targetModel,
        latency_ms: elapsed,
        deterministic_snapshot_used: deterministicSnapshotUsed
      },
      originalTraceId: traceId,
      replayTraceId,
      original: {
        model: origModel,
        latency_ms: origLatencyMs,
        cost_usd: origCostUsd,
        response_preview: origPreview
      },
      replayed: {
        model: targetModel,
        latency_ms: elapsed,
        cost_usd: costInfo.totalCost,
        content,
        usage
      },
      diff: {
        latency_delta_ms: Number((elapsed - origLatencyMs).toFixed(2)),
        cost_delta_usd: Number((costInfo.totalCost - origCostUsd).toFixed(6)),
        model_changed: origModel !== targetModel
      },
      response: result
    });
  } catch (err) {
    const elapsed = Math.max(0, Date.now() - start);
    flightRecorder.record({
      id: `flight_${replayTraceId.slice(0, 8)}_${Date.now()}`,
      trace_id: replayTraceId,
      span_id: replaySpanId,
      parent_span_id: trace.span_id || null,
      parent_trace_id: traceId,
      parentTraceId: traceId,
      traceparent: replayTraceparent,
      timestamp: start,
      method: 'POST',
      path: `/v1/traces/${traceId}/replay`,
      source: 'replay',
      status: err.status || 500,
      model: requestedModel,
      resolved_model: targetModel,
      provider: provider.name,
      spans: { upstream_ms: elapsed, total_ms: elapsed },
      error: { code: err.code || 'REPLAY_ERROR', message: err.message, status: err.status || 500 }
    });

    res.status(err.status || 500).json({
      error: `Replay failed: ${err.message}`,
      original_trace_id: traceId,
      replay_trace_id: replayTraceId
    });
  }
}

module.exports = {
  handleGetTraces,
  handleGetTraceById,
  handleGetTraceStats,
  handleExportOpenTelemetry,
  handleReplayTrace
};
