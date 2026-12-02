// Deterministic Incident Flight Recorder & W3C Distributed Tracing Engine
const crypto = require('crypto');
const guardrails = require('./guardrails');
const pkg = require('../../package.json');

const MAX_SNAPSHOT_MESSAGES = 50;
const MAX_SNAPSHOT_CONTENT_CHARS = 4000;
const MAX_PREVIEW_CHARS = 500;

class FlightRecorder {
  constructor(options = {}) {
    const rawCapacity = parseInt(options.capacity ?? process.env.FLIGHT_RECORDER_CAPACITY ?? '1000', 10);
    this.capacity = isNaN(rawCapacity) || rawCapacity < 1 ? 1000 : Math.min(Math.max(1, rawCapacity), 100000);
    this.buffer = new Array(this.capacity);
    this.head = 0;
    this.size = 0;
    this.indexByTraceId = new Map();
  }

  generateTraceId() {
    return crypto.randomBytes(16).toString('hex');
  }

  generateSpanId() {
    return crypto.randomBytes(8).toString('hex');
  }

  formatTraceparent(traceId, spanId) {
    return `00-${traceId}-${spanId}-01`;
  }

  parseTraceparent(header) {
    if (!header || typeof header !== 'string') return null;
    const parts = header.trim().split('-');
    if (parts.length < 4 || parts[0] !== '00') return null;
    return {
      version: parts[0],
      traceId: parts[1],
      parentSpanId: parts[2],
      traceFlags: parts[3]
    };
  }

  _redactAndTruncate(text, maxChars = MAX_SNAPSHOT_CONTENT_CHARS) {
    if (typeof text !== 'string') return '';
    const sliceForScan = text.length > maxChars * 2 ? text.slice(0, maxChars * 2) : text;
    const { text: redacted } = guardrails.scanText(sliceForScan, { action: 'redact', injectionCheck: false });
    return redacted.length > maxChars ? redacted.slice(0, maxChars) : redacted;
  }

  sanitizeRequestSnapshot(payload) {
    if (!payload || typeof payload !== 'object') return null;

    let messages = [];
    if (Array.isArray(payload.messages)) {
      const sourceMsgs = payload.messages.length > MAX_SNAPSHOT_MESSAGES
        ? [payload.messages[0], ...payload.messages.slice(-(MAX_SNAPSHOT_MESSAGES - 1))]
        : payload.messages;

      messages = sourceMsgs.map((msg) => {
        if (!msg || typeof msg !== 'object') return msg;
        const copy = { role: typeof msg.role === 'string' ? msg.role : 'user' };
        if (typeof msg.name === 'string') copy.name = msg.name.slice(0, 128);
        if (typeof msg.tool_call_id === 'string') copy.tool_call_id = msg.tool_call_id.slice(0, 128);

        if (typeof msg.content === 'string') {
          copy.content = this._redactAndTruncate(msg.content);
        } else if (Array.isArray(msg.content)) {
          copy.content = msg.content.slice(0, 20).map((part) => {
            if (part && typeof part === 'object' && typeof part.text === 'string') {
              return { ...part, text: this._redactAndTruncate(part.text) };
            }
            return part;
          });
        } else if (msg.content === null) {
          copy.content = null;
        }

        if (Array.isArray(msg.tool_calls)) {
          copy.tool_calls = msg.tool_calls.slice(0, 16).map((tc) => {
            if (!tc || typeof tc !== 'object') return tc;
            const fn = tc.function && typeof tc.function === 'object'
              ? {
                  name: tc.function.name,
                  arguments: typeof tc.function.arguments === 'string'
                    ? this._redactAndTruncate(tc.function.arguments, 1000)
                    : tc.function.arguments
                }
              : undefined;
            return {
              ...(tc.id && { id: tc.id }),
              ...(tc.type && { type: tc.type }),
              ...(fn && { function: fn })
            };
          });
        }

        return copy;
      });
    }

    const snapshot = {
      model: typeof payload.model === 'string' ? payload.model.slice(0, 256) : null,
      messages,
      stream: Boolean(payload.stream)
    };

    if (typeof payload.temperature === 'number' && Number.isFinite(payload.temperature)) {
      snapshot.temperature = payload.temperature;
    }
    if (typeof payload.max_tokens === 'number' && Number.isFinite(payload.max_tokens)) {
      snapshot.max_tokens = payload.max_tokens;
    }
    if (payload.response_format && typeof payload.response_format === 'object') {
      snapshot.response_format = payload.response_format;
    }

    return snapshot;
  }

  sanitizePreview(text, maxChars = MAX_PREVIEW_CHARS) {
    if (typeof text !== 'string' || !text) return null;
    return this._redactAndTruncate(text, maxChars);
  }

  record(record) {
    if (!record || !record.trace_id) return;
    const traceId = record.trace_id;

    const entry = {
      ...record,
      recorded_at: Date.now()
    };

    if (record.requestSnapshot !== undefined && record.requestSnapshot !== null) {
      entry.requestSnapshot = this.sanitizeRequestSnapshot(record.requestSnapshot);
    }

    if (typeof record.response_preview === 'string') {
      entry.response_preview = this.sanitizePreview(record.response_preview);
    }

    if (record.parentTraceId && !entry.parent_trace_id) {
      entry.parent_trace_id = record.parentTraceId;
    } else if (record.parent_trace_id && !entry.parentTraceId) {
      entry.parentTraceId = record.parent_trace_id;
    }

    // If buffer slot is occupied, remove old traceId from index
    const existing = this.buffer[this.head];
    if (existing && existing.trace_id) {
      this.indexByTraceId.delete(existing.trace_id);
    }

    this.buffer[this.head] = entry;
    this.indexByTraceId.set(traceId, entry);

    this.head = (this.head + 1) % this.capacity;
    if (this.size < this.capacity) {
      this.size++;
    }

    return entry;
  }

  getTrace(traceId) {
    if (!traceId) return null;
    return this.indexByTraceId.get(traceId) || null;
  }

  query(options = {}) {
    const {
      limit = 50,
      offset = 0,
      model = null,
      provider = null,
      status = null,
      errorsOnly = false,
      slowThresholdMs = 0,
      source = null
    } = options;

    const results = [];
    const max = Math.min(this.size, this.capacity);

    // Iterate backwards from newest to oldest
    for (let i = 0; i < max; i++) {
      const idx = (this.head - 1 - i + this.capacity) % this.capacity;
      const entry = this.buffer[idx];
      if (!entry) continue;

      if (errorsOnly && (entry.status < 400 && !entry.error)) continue;
      if (status !== null && entry.status !== parseInt(status, 10)) continue;
      if (model && entry.model !== model && entry.resolved_model !== model) continue;
      if (provider && entry.provider !== provider) continue;
      if (source && entry.source !== source) continue;
      if (slowThresholdMs > 0 && (entry.spans?.total_ms || 0) < slowThresholdMs) continue;

      results.push(entry);
    }

    const start = Math.max(0, parseInt(offset, 10) || 0);
    const parsedLimit = parseInt(limit, 10) || 50;
    const end = start + parsedLimit;
    return {
      total: results.length,
      limit: parsedLimit,
      offset: start,
      traces: results.slice(start, end)
    };
  }

  getStats() {
    const max = Math.min(this.size, this.capacity);
    if (max === 0) {
      return {
        total_recorded: 0,
        errors: 0,
        error_rate: 0,
        latency_p50_ms: 0,
        latency_p90_ms: 0,
        latency_p99_ms: 0,
        avg_ttft_ms: 0
      };
    }

    let errorCount = 0;
    const latencies = [];
    let ttftSum = 0;
    let ttftCount = 0;

    for (let i = 0; i < max; i++) {
      const entry = this.buffer[i];
      if (!entry) continue;

      if (entry.status >= 400 || entry.error) {
        errorCount++;
      }

      const totalMs = entry.spans?.total_ms || 0;
      latencies.push(totalMs);

      if (entry.spans?.ttft_ms > 0) {
        ttftSum += entry.spans.ttft_ms;
        ttftCount++;
      }
    }

    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)] || 0;
    const p90 = latencies[Math.floor(latencies.length * 0.9)] || 0;
    const p99 = latencies[Math.floor(latencies.length * 0.99)] || 0;

    return {
      total_recorded: max,
      errors: errorCount,
      error_rate: parseFloat(((errorCount / max) * 100).toFixed(2)),
      latency_p50_ms: parseFloat(p50.toFixed(2)),
      latency_p90_ms: parseFloat(p90.toFixed(2)),
      latency_p99_ms: parseFloat(p99.toFixed(2)),
      avg_ttft_ms: ttftCount > 0 ? parseFloat((ttftSum / ttftCount).toFixed(2)) : 0
    };
  }

  exportOpenTelemetry(limit) {
    const max = Math.min(this.size, this.capacity);
    const parsedLimit = limit !== undefined && limit !== null ? parseInt(limit, 10) : null;
    const iterateNewest = Number.isInteger(parsedLimit) && parsedLimit > 0;
    const count = iterateNewest ? Math.min(max, parsedLimit) : max;
    const spans = [];

    for (let i = 0; i < count; i++) {
      const idx = iterateNewest ? (this.head - 1 - i + this.capacity) % this.capacity : i;
      const entry = this.buffer[idx];
      if (!entry) continue;

      const startTimeMs = BigInt(entry.timestamp || Date.now());
      const startTimeUnixNano = (startTimeMs * 1000000n).toString();
      const durationMs = BigInt(Math.max(0, Math.round(entry.spans?.total_ms || 0)));
      const endTimeUnixNano = ((startTimeMs + durationMs) * 1000000n).toString();

      const cacheReadTokens =
        entry.tokens?.cache_read_tokens ??
        entry.tokens?.cached_tokens ??
        entry.cache_read_tokens ??
        0;
      const temperature = entry.requestSnapshot?.temperature ?? entry.temperature;

      const attributes = [
        { key: 'gen_ai.operation.name', value: { stringValue: entry.operation || 'chat' } },
        { key: 'gen_ai.provider.name', value: { stringValue: entry.provider || 'unknown' } },
        { key: 'gen_ai.request.model', value: { stringValue: entry.model || '' } },
        { key: 'gen_ai.response.model', value: { stringValue: entry.resolved_model || entry.model || '' } },
        { key: 'gen_ai.usage.input_tokens', value: { intValue: entry.tokens?.prompt_tokens || 0 } },
        { key: 'gen_ai.usage.output_tokens', value: { intValue: entry.tokens?.completion_tokens || 0 } },
        { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: cacheReadTokens } },
        { key: 'oneapi.cache.hit', value: { boolValue: Boolean(entry.cached) } },
        { key: 'oneapi.cache.type', value: { stringValue: entry.cache_type || 'NONE' } },
        { key: 'oneapi.routing.hedged', value: { boolValue: Boolean(entry.hedged) } },
        { key: 'oneapi.cost_usd', value: { doubleValue: Number(entry.tokens?.cost_usd || 0) } },
        { key: 'oneapi.guardrail_violated', value: { boolValue: Boolean(entry.guardrail_violated) } },
        { key: 'http.method', value: { stringValue: entry.method || 'POST' } },
        { key: 'http.status_code', value: { intValue: entry.status || 200 } }
      ];

      if (typeof temperature === 'number' && Number.isFinite(temperature)) {
        attributes.push({ key: 'gen_ai.request.temperature', value: { doubleValue: temperature } });
      }

      const parentTraceId = entry.parentTraceId || entry.parent_trace_id;
      if (parentTraceId) {
        attributes.push({ key: 'oneapi.parent_trace_id', value: { stringValue: parentTraceId } });
      }

      spans.push({
        traceId: entry.trace_id,
        spanId: entry.span_id,
        parentSpanId: entry.parent_span_id || '',
        name: `${entry.method || 'POST'} ${entry.path || '/v1/chat/completions'}`,
        kind: 1,
        startTimeUnixNano: String(startTimeUnixNano),
        endTimeUnixNano: String(endTimeUnixNano),
        attributes,
        status: {
          code: entry.status >= 400 || entry.error ? 2 : 1,
          message: entry.error?.message || ''
        }
      });
    }

    return {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'one-api' } },
              { key: 'service.version', value: { stringValue: pkg.version } }
            ]
          },
          scopeSpans: [
            {
              scope: { name: 'one-api.flight-recorder', version: pkg.version },
              spans
            }
          ]
        }
      ]
    };
  }

  clear() {
    this.buffer = new Array(this.capacity);
    this.head = 0;
    this.size = 0;
    this.indexByTraceId.clear();
  }

  middleware() {
    return (req, res, next) => {
      const incomingTraceparent = req.headers['traceparent'];
      const parsed = this.parseTraceparent(incomingTraceparent);

      let traceId = parsed?.traceId;
      if (!traceId) {
        const customId = req.headers['x-trace-id'] || req.headers['x-request-id'];
        if (customId && /^[0-9a-f]{32}$/i.test(customId)) {
          traceId = customId.toLowerCase();
        } else {
          traceId = this.generateTraceId();
        }
      }

      const parentSpanId = parsed?.parentSpanId || null;
      const spanId = this.generateSpanId();
      const traceparent = this.formatTraceparent(traceId, spanId);

      const clientReqId = req.headers['x-request-id'] || traceId;
      req.traceId = traceId;
      req.spanId = spanId;
      req.parentSpanId = parentSpanId;
      req.traceparent = traceparent;
      req.flightContext = {
        startTime: Date.now(),
        spans: {
          guardrails_ms: 0,
          cache_lookup_ms: 0,
          routing_ms: 0,
          upstream_ms: 0,
          ttft_ms: 0,
          total_ms: 0
        },
        model: null,
        resolvedModel: null,
        provider: null,
        cached: false,
        cacheType: 'NONE',
        cacheSimilarity: null,
        guardrailViolated: false,
        guardrailViolations: [],
        fallbackApplied: false,
        hedged: false,
        parentTraceId: null,
        requestSnapshot: null,
        responsePreview: null,
        tokens: {
          prompt_tokens: 0,
          completion_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: 0,
          cost_usd: 0
        },
        error: null
      };

      res.setHeader('X-Trace-Id', traceId);
      res.setHeader('X-Request-Id', clientReqId);
      res.setHeader('traceparent', traceparent);

      let recorded = false;
      const finalizeTrace = () => {
        if (recorded) return;
        recorded = true;
        const ctx = req.flightContext;
        ctx.spans.total_ms = Math.max(0, Date.now() - ctx.startTime);

        const rawSnapshot = ctx.requestSnapshot ||
          (req.body && typeof req.body === 'object' && (req.body.messages || req.body.model) ? req.body : null);

        this.record({
          id: `flight_${traceId.slice(0, 8)}_${Date.now()}`,
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: parentSpanId,
          parent_trace_id: ctx.parentTraceId || null,
          parentTraceId: ctx.parentTraceId || null,
          traceparent,
          timestamp: ctx.startTime,
          method: req.method,
          path: req.originalUrl || req.path,
          source: 'http',
          client_ip: req.ip || '127.0.0.1',
          status: res.statusCode,
          model: ctx.model || req.body?.model || null,
          resolved_model: ctx.resolvedModel || null,
          provider: ctx.provider || null,
          cached: ctx.cached,
          cache_type: ctx.cacheType,
          cache_similarity: ctx.cacheSimilarity,
          guardrail_violated: ctx.guardrailViolated,
          guardrail_violations: ctx.guardrailViolations,
          fallback_applied: ctx.fallbackApplied,
          hedged: Boolean(ctx.hedged),
          spans: ctx.spans,
          tokens: ctx.tokens,
          requestSnapshot: rawSnapshot,
          response_preview: ctx.responsePreview,
          error: ctx.error
        });
      };

      res.on('finish', finalizeTrace);
      res.on('close', finalizeTrace);

      next();
    };
  }
}

const flightRecorder = new FlightRecorder();

module.exports = {
  FlightRecorder,
  flightRecorder
};
