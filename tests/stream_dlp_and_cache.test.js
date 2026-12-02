const { test } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { app } = require('../src/index.js');
const config = require('../src/config.js');
const registry = require('../src/providers');
const guardrails = require('../src/engine/guardrails.js');
const ResponseCache = require('../src/engine/cache.js');
const { cache } = require('../src/routes/completions.js');
const { flightRecorder } = require('../src/engine/flight-recorder.js');

function splitAtBoundaries(str, parts) {
  const step = Math.max(1, Math.floor(str.length / parts));
  const chunks = [];
  for (let i = 0; i < parts - 1; i++) {
    chunks.push(str.slice(i * step, (i + 1) * step));
  }
  chunks.push(str.slice((parts - 1) * step));
  return chunks;
}

test('Stream DLP: rolling-window catches secrets split across arbitrary 2-4 chunk boundaries and flush()', () => {
  const cases = [
    {
      name: 'ANTHROPIC_KEY',
      secret: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890',
      placeholder: '[REDACTED_ANTHROPIC_KEY]',
      splits: 3
    },
    {
      name: 'GITHUB_TOKEN',
      secret: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234',
      placeholder: '[REDACTED_GITHUB_TOKEN]',
      splits: 4
    },
    {
      name: 'GOOGLE_KEY',
      secret: 'AIzaSyD1234567890abcdefghijklmnopqrstuvwx',
      placeholder: '[REDACTED_GOOGLE_KEY]',
      splits: 2
    },
    {
      name: 'JWT_TOKEN',
      secret: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      placeholder: '[REDACTED_JWT_TOKEN]',
      splits: 4
    },
    {
      name: 'PRIVATE_KEY',
      secret: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeymaterial123456\n-----END RSA PRIVATE KEY-----',
      placeholder: '[REDACTED_PRIVATE_KEY]',
      splits: 3
    }
  ];

  for (const tc of cases) {
    const streamGuard = guardrails.createStreamGuardrail({ action: 'redact' });
    const fullText = `prefix text ${tc.secret} suffix text`;
    const chunks = splitAtBoundaries(fullText, tc.splits);
    let output = '';
    for (const chunk of chunks) {
      output += streamGuard.processChunk(chunk);
    }
    output += streamGuard.flush();

    assert.ok(output.includes(tc.placeholder), `${tc.name}: expected ${tc.placeholder} in "${output}"`);
    assert.ok(!output.includes(tc.secret), `${tc.name}: raw secret leaked in output`);
    assert.ok(streamGuard.violations.includes(tc.name), `${tc.name}: expected violation recorded`);
  }

  // Normal text streams immediately and trailing partial prefix flushes cleanly at end
  const sg = guardrails.createStreamGuardrail();
  const c1 = sg.processChunk('Hello normal response without secrets. ');
  assert.ok(c1.includes('Hello normal response without secrets.'));
  const c2 = sg.processChunk('Trailing sk-short');
  const tail = sg.flush();
  assert.strictEqual(c1 + c2 + tail, 'Hello normal response without secrets. Trailing sk-short');
});

test('Streaming Chat Completions: token/cost metering, stream DLP, and no gzip buffering on stream: true', async () => {
  const origStream = registry.fallbackProvider.stream;
  const origGuardEnabled = guardrails.enabled;
  const origGuardAction = guardrails.action;
  const origCacheEnabled = config.cache.enabled;

  guardrails.enabled = true;
  guardrails.action = 'redact';
  config.cache.enabled = false;

  const anthropicSecret = 'sk-ant-api03-StreamLeakTest9876543210abcdef12345678';
  registry.fallbackProvider.stream = async (_params, onChunk) => {
    const ssePayload = `data: {"id":"chatcmpl-s1","choices":[{"delta":{"content":"Token: ${anthropicSecret}"}}],"usage":{"prompt_tokens":15,"completion_tokens":20,"total_tokens":35}}\n\n`;
    const parts = splitAtBoundaries(ssePayload, 3);
    for (const part of parts) {
      onChunk(part);
    }
    onChunk('data: [DONE]\n\n');
  };

  try {
    const res = await request(app)
      .post('/v1/chat/completions')
      .set('Accept-Encoding', 'gzip')
      .send({
        model: 'gpt-4o-mini',
        stream: true,
        messages: [{ role: 'user', content: 'Stream token test' }]
      });

    assert.strictEqual(res.status, 200);
    assert.ok(res.headers['content-type'].includes('text/event-stream'));
    assert.strictEqual(res.headers['content-encoding'], undefined, 'SSE streams must not be gzipped/buffered');
    assert.ok(res.text.includes('[REDACTED_ANTHROPIC_KEY]'));
    assert.ok(!res.text.includes(anthropicSecret));
    assert.ok(res.text.includes('data: [DONE]'));

    const traceId = res.headers['x-trace-id'];
    const trace = flightRecorder.getTrace(traceId);
    assert.ok(trace);
    assert.strictEqual(trace.tokens.prompt_tokens, 15);
    assert.strictEqual(trace.tokens.completion_tokens, 20);
    assert.ok(trace.tokens.cost_usd > 0);
    assert.strictEqual(trace.guardrail_violated, true);
  } finally {
    registry.fallbackProvider.stream = origStream;
    guardrails.enabled = origGuardEnabled;
    guardrails.action = origGuardAction;
    config.cache.enabled = origCacheEnabled;
  }
});

test('Semantic Cache: SimHash + 4-Band LSH hits accurately at N=550+ entries and isolates response_format/seed', async () => {
  // 1. Scale test on ResponseCache (N = 550 entries)
  const lshCache = new ResponseCache({
    maxEntries: 1000,
    semanticEnabled: true,
    semanticThreshold: 0.78
  });

  const domains = ['kubernetes', 'postgres', 'redis', 'kafka', 'grpc', 'docker', 'rust', 'graphql'];
  for (let i = 0; i < 550; i++) {
    const prompt = `Configure ${domains[i % domains.length]} shard-${i} replica-pool-${(i * 13) % 101} timeout policy`;
    const key = lshCache.generateKey('gpt-4o', [{ role: 'user', content: prompt }]);
    lshCache.set(key, { id: `resp-${i}` }, 60000, prompt, 'gpt-4o');
  }

  const targetPrompt = 'Explain the difference between TCP and UDP transport protocols in detail.';
  const targetKey = lshCache.generateKey('gpt-4o', [{ role: 'user', content: targetPrompt }]);
  lshCache.set(targetKey, { id: 'resp-tcp-udp' }, 60000, targetPrompt, 'gpt-4o');

  const queryPrompt = 'Please explain the difference between TCP and UDP transport protocols in detail';
  const hit = lshCache.getWithMeta('nonexistent-exact-key', queryPrompt, {
    model: 'gpt-4o',
    temperature: 0
  });
  assert.ok(hit, 'Expected SimHash + LSH semantic cache hit at N=551 entries');
  assert.strictEqual(hit.type, 'SEMANTIC');
  assert.ok(hit.similarity >= 0.78);
  assert.strictEqual(hit.value.id, 'resp-tcp-udp');

  // 2. Cache key isolation for response_format & seed
  const msgs = [{ role: 'user', content: 'Return JSON status' }];
  const kSeed1 = lshCache.generateKey('gpt-4o', msgs, { seed: 1, response_format: { type: 'json_object' } });
  const kSeed2 = lshCache.generateKey('gpt-4o', msgs, { seed: 2, response_format: { type: 'json_object' } });
  const kTextFmt = lshCache.generateKey('gpt-4o', msgs, { seed: 1, response_format: { type: 'text' } });
  assert.notStrictEqual(kSeed1, kSeed2);
  assert.notStrictEqual(kSeed1, kTextFmt);

  // 3. HTTP integration cache isolation for seed & response_format
  const origCacheEnabled = config.cache.enabled;
  config.cache.enabled = true;
  cache.clear();

  try {
    const r1 = await request(app)
      .post('/v1/chat/completions')
      .send({
        model: 'gpt-4o-mini',
        seed: 101,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'Cache isolation test prompt 99' }]
      });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.headers['x-cache'], 'MISS');

    const r2 = await request(app)
      .post('/v1/chat/completions')
      .send({
        model: 'gpt-4o-mini',
        seed: 202,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'Cache isolation test prompt 99' }]
      });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.headers['x-cache'], 'MISS');

    const r3 = await request(app)
      .post('/v1/chat/completions')
      .send({
        model: 'gpt-4o-mini',
        seed: 101,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'Cache isolation test prompt 99' }]
      });
    assert.strictEqual(r3.status, 200);
    assert.strictEqual(r3.headers['x-cache'], 'HIT');
  } finally {
    config.cache.enabled = origCacheEnabled;
    cache.clear();
  }
});

test('Embeddings: POST /v1/embeddings caches responses with X-Cache MISS then HIT and isolates dimensions', async () => {
  const origCacheEnabled = config.cache.enabled;
  config.cache.enabled = true;
  cache.clear();

  try {
    const first = await request(app)
      .post('/v1/embeddings')
      .send({ model: 'text-embedding-3-small', input: 'Edge LLM gateway embeddings vector' });
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.headers['x-cache'], 'MISS');
    assert.ok(Array.isArray(first.body.data[0].embedding));

    const second = await request(app)
      .post('/v1/embeddings')
      .send({ model: 'text-embedding-3-small', input: 'Edge LLM gateway embeddings vector' });
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.headers['x-cache'], 'HIT');
    assert.strictEqual(second.headers['x-token-cost-usd'], '0');
    assert.deepStrictEqual(second.body.data[0].embedding, first.body.data[0].embedding);

    const diffDim = await request(app)
      .post('/v1/embeddings')
      .send({ model: 'text-embedding-3-small', input: 'Edge LLM gateway embeddings vector', dimensions: 64 });
    assert.strictEqual(diffDim.status, 200);
    assert.strictEqual(diffDim.headers['x-cache'], 'MISS');
    assert.strictEqual(diffDim.body.data[0].embedding.length, 64);
  } finally {
    config.cache.enabled = origCacheEnabled;
    cache.clear();
  }
});
