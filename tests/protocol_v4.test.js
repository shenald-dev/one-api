const { test } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { app } = require('../src/index.js');
const config = require('../src/config.js');
const registry = require('../src/providers');
const { cache } = require('../src/routes/completions.js');
const { _sessions } = require('../src/routes/mcp.js');
const { flightRecorder } = require('../src/engine/flight-recorder.js');
const pkg = require('../package.json');

test('MCP 2025-11-25 Streamable HTTP: Mcp-Session-Id lifecycle, Origin 403, async tasks/get & tasks/cancel, DELETE /mcp', async () => {
  _sessions.clear();
  const origComplete = registry.fallbackProvider.complete;

  try {
    // 1. Untrusted Origin rejected with 403 DNS-rebinding guard
    const badOrigin = await request(app)
      .post('/mcp')
      .set('Origin', 'https://evil-rebinding.attacker.example')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.strictEqual(badOrigin.status, 403);

    // 2. Localhost Origin allowed + initialize 2025-11-25 mints Mcp-Session-Id
    const initRes = await request(app)
      .post('/mcp')
      .set('Origin', 'http://localhost:5173')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'v4-test', version: '1.0.0' }
        }
      });
    assert.strictEqual(initRes.status, 200);
    assert.strictEqual(initRes.body.result.protocolVersion, '2025-11-25');
    assert.strictEqual(initRes.body.result.serverInfo.version, pkg.version);
    assert.ok(initRes.body.result.capabilities.tasks);
    const sessionId = initRes.headers['mcp-session-id'];
    assert.ok(sessionId);

    // 3. Async tool task execution (tasks/get & tasks/result)
    const asyncCall = await request(app)
      .post('/mcp')
      .set('Mcp-Session-Id', sessionId)
      .send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'oneapi_calculate_cost',
          arguments: { model: 'gpt-4o', prompt_tokens: 1000, completion_tokens: 500 },
          task: { ttl: 60000 }
        }
      });
    assert.strictEqual(asyncCall.status, 200);
    const taskId = asyncCall.body.result.task.taskId;
    assert.ok(taskId.startsWith('task_'));

    const taskGet = await request(app)
      .post('/mcp')
      .set('Mcp-Session-Id', sessionId)
      .send({ jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { taskId } });
    assert.strictEqual(taskGet.status, 200);
    assert.ok(['working', 'completed'].includes(taskGet.body.result.status));

    const taskResult = await request(app)
      .post('/mcp')
      .set('Mcp-Session-Id', sessionId)
      .send({ jsonrpc: '2.0', id: 4, method: 'tasks/result', params: { taskId } });
    assert.strictEqual(taskResult.status, 200);
    assert.strictEqual(taskResult.body.result.isError, false);
    assert.strictEqual(taskResult.body.result._meta['io.modelcontextprotocol/related-task'].taskId, taskId);

    // 4. Async task cancellation (tasks/cancel)
    registry.fallbackProvider.complete = () => new Promise((resolve) => {
      setTimeout(() => resolve({
        id: 'slow',
        model: 'gpt-4o-mini',
        choices: [{ message: { role: 'assistant', content: 'late' } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }
      }), 300);
    });

    const slowAsync = await request(app)
      .post('/mcp')
      .set('Mcp-Session-Id', sessionId)
      .send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'oneapi_chat_completion',
          arguments: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'slow task' }] },
          task: { ttl: 60000 }
        }
      });
    const slowTaskId = slowAsync.body.result.task.taskId;

    const cancelRes = await request(app)
      .post('/mcp')
      .set('Mcp-Session-Id', sessionId)
      .send({ jsonrpc: '2.0', id: 6, method: 'tasks/cancel', params: { taskId: slowTaskId } });
    assert.strictEqual(cancelRes.status, 200);
    assert.strictEqual(cancelRes.body.result.status, 'cancelled');

    // 5. Terminate session with DELETE /mcp and confirm 404 afterward
    const delRes = await request(app)
      .delete('/mcp')
      .set('Mcp-Session-Id', sessionId);
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delRes.body.terminated, true);

    const postAfterDel = await request(app)
      .post('/mcp')
      .set('Mcp-Session-Id', sessionId)
      .send({ jsonrpc: '2.0', id: 7, method: 'ping' });
    assert.strictEqual(postAfterDel.status, 404);
  } finally {
    registry.fallbackProvider.complete = origComplete;
    _sessions.clear();
  }
});

test('A2A Protocol: Agent Card (/.well-known/agent.json), message/send, message/stream SSE, tasks/get, tasks/cancel', async () => {
  const origApiKey = config.apiKey;
  const origComplete = registry.fallbackProvider.complete;
  config.apiKey = 'a2a-secret-key';

  try {
    // 1. Agent Card is publicly discoverable even when auth is enabled
    const cardRes = await request(app).get('/.well-known/agent.json');
    assert.strictEqual(cardRes.status, 200);
    assert.strictEqual(cardRes.body.name, 'one-api');
    assert.strictEqual(cardRes.body.version, pkg.version);
    assert.strictEqual(cardRes.body.capabilities.streaming, true);
    assert.ok(Array.isArray(cardRes.body.skills) && cardRes.body.skills.length > 0);

    // 2. message/send
    const sendRes = await request(app)
      .post('/a2a')
      .set('Authorization', 'Bearer a2a-secret-key')
      .send({
        jsonrpc: '2.0',
        id: 'a2a-1',
        method: 'message/send',
        params: {
          message: {
            role: 'user',
            parts: [{ kind: 'text', text: 'Summarize edge routing' }]
          },
          metadata: { model: 'fast' }
        }
      });
    assert.strictEqual(sendRes.status, 200);
    assert.ok(sendRes.headers['traceparent']);
    assert.strictEqual(sendRes.body.result.kind, 'task');
    assert.strictEqual(sendRes.body.result.status.state, 'completed');
    assert.ok(sendRes.body.result.artifacts[0].parts[0].text.length > 0);
    const completedTaskId = sendRes.body.result.id;

    // 3. tasks/get retrieves completed task
    const getRes = await request(app)
      .post('/a2a')
      .set('Authorization', 'Bearer a2a-secret-key')
      .send({ jsonrpc: '2.0', id: 'a2a-2', method: 'tasks/get', params: { id: completedTaskId } });
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.body.result.id, completedTaskId);
    assert.strictEqual(getRes.body.result.status.state, 'completed');

    // 4. message/stream emits SSE status-update and artifact-update without gzip
    const streamRes = await request(app)
      .post('/a2a')
      .set('Authorization', 'Bearer a2a-secret-key')
      .set('Accept-Encoding', 'gzip')
      .send({
        jsonrpc: '2.0',
        id: 'a2a-3',
        method: 'message/stream',
        params: {
          message: { role: 'user', parts: [{ kind: 'text', text: 'Stream A2A response' }] },
          metadata: { model: 'fast' }
        }
      });
    assert.strictEqual(streamRes.status, 200);
    assert.ok(streamRes.headers['content-type'].includes('text/event-stream'));
    assert.strictEqual(streamRes.headers['content-encoding'], undefined);
    assert.ok(streamRes.text.includes('"kind":"status-update"'));
    assert.ok(streamRes.text.includes('"kind":"artifact-update"'));
    assert.ok(streamRes.text.includes('"state":"completed"'));

    // 5. tasks/cancel cancels an in-flight A2A task
    registry.fallbackProvider.complete = () => new Promise((resolve) => {
      setTimeout(() => resolve({
        id: 'a2a-slow',
        model: 'gpt-4o-mini',
        choices: [{ message: { role: 'assistant', content: 'delayed' } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }
      }), 250);
    });

    const cancelableId = 'a2a-cancel-target-1';
    const inFlightPromise = request(app)
      .post('/a2a')
      .set('Authorization', 'Bearer a2a-secret-key')
      .send({
        jsonrpc: '2.0',
        id: 'a2a-4',
        method: 'message/send',
        params: {
          id: cancelableId,
          message: { role: 'user', parts: [{ kind: 'text', text: 'Long running agent task' }] }
        }
      })
      .then((r) => r);

    await new Promise((r) => setTimeout(r, 25));
    const cancelRes = await request(app)
      .post('/a2a')
      .set('Authorization', 'Bearer a2a-secret-key')
      .send({ jsonrpc: '2.0', id: 'a2a-5', method: 'tasks/cancel', params: { id: cancelableId } });
    assert.strictEqual(cancelRes.status, 200);
    assert.strictEqual(cancelRes.body.result.status.state, 'canceled');

    await inFlightPromise;
  } finally {
    registry.fallbackProvider.complete = origComplete;
    config.apiKey = origApiKey;
  }
});

test('Flight Recorder: deterministic snapshot Replay diff & OTel gen_ai.* semantic conventions', async () => {
  const origCache = config.cache.enabled;
  config.cache.enabled = false;
  cache.clear();

  try {
    const chatRes = await request(app)
      .post('/v1/chat/completions')
      .send({
        model: 'gpt-4o-mini',
        temperature: 0.2,
        messages: [{ role: 'user', content: 'Deterministic snapshot payload check 777' }]
      });
    assert.strictEqual(chatRes.status, 200);
    const traceId = chatRes.headers['x-trace-id'];
    assert.ok(traceId);

    const traceRes = await request(app).get(`/v1/traces/${traceId}`);
    assert.strictEqual(traceRes.status, 200);
    assert.ok(traceRes.body.requestSnapshot);
    assert.strictEqual(
      traceRes.body.requestSnapshot.messages[0].content,
      'Deterministic snapshot payload check 777'
    );

    const replayRes = await request(app)
      .post(`/v1/traces/${traceId}/replay`)
      .send({ model: 'gpt-4o' });
    assert.strictEqual(replayRes.status, 200);
    assert.strictEqual(replayRes.body.originalTraceId, traceId);
    assert.ok(replayRes.body.replayTraceId);
    assert.strictEqual(replayRes.body.replay.deterministic_snapshot_used, true);
    assert.strictEqual(replayRes.body.diff.model_changed, true);
    assert.strictEqual(typeof replayRes.body.diff.latency_delta_ms, 'number');
    assert.strictEqual(typeof replayRes.body.diff.cost_delta_usd, 'number');

    const replayTrace = flightRecorder.getTrace(replayRes.body.replayTraceId);
    assert.ok(replayTrace);
    assert.strictEqual(replayTrace.parent_trace_id, traceId);
    assert.strictEqual(replayTrace.source, 'replay');

    // OTel gen_ai.* attributes verification
    const otelRes = await request(app).get('/v1/traces/export?limit=10');
    assert.strictEqual(otelRes.status, 200);
    const spans = otelRes.body.resourceSpans[0].scopeSpans[0].spans;
    const matchedSpan = spans.find((s) => s.traceId === traceId);
    assert.ok(matchedSpan, 'Expected recorded trace in OTel export');

    const attrMap = new Map(matchedSpan.attributes.map((a) => [a.key, a.value]));
    assert.strictEqual(attrMap.get('gen_ai.operation.name').stringValue, 'chat');
    assert.ok(attrMap.has('gen_ai.provider.name'));
    assert.strictEqual(attrMap.get('gen_ai.request.model').stringValue, 'gpt-4o-mini');
    assert.strictEqual(attrMap.get('gen_ai.response.model').stringValue, 'gpt-4o-mini');
    assert.ok(attrMap.has('gen_ai.usage.input_tokens'));
    assert.ok(attrMap.has('gen_ai.usage.output_tokens'));
    assert.ok(attrMap.has('gen_ai.usage.cache_read.input_tokens'));
    assert.strictEqual(attrMap.get('gen_ai.request.temperature').doubleValue, 0.2);
    assert.ok(attrMap.has('oneapi.cost_usd'));
  } finally {
    config.cache.enabled = origCache;
    cache.clear();
  }
});
