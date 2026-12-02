const { test } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { app } = require('../src/index.js');
const config = require('../src/config.js');
const registry = require('../src/providers');
const { cache } = require('../src/routes/completions.js');
const { AdaptiveRouter, adaptiveRouter, inferModelTier } = require('../src/engine/adaptive-router.js');
const { repairJson, validateJsonSchema, enforceStructuredOutput, isRefusal } = require('../src/engine/structured.js');

test('AdaptiveRouter: scoreComplexity classifies trivial vs code/tools/reasoning tiers', () => {
  const router = new AdaptiveRouter();

  const trivial = router.scoreComplexity([{ role: 'user', content: 'Hello, what is 2+2?' }]);
  assert.strictEqual(trivial.tier, 'fast');
  assert.ok(trivial.score < router.fastThreshold, `Expected trivial score < ${router.fastThreshold}, got ${trivial.score}`);
  assert.strictEqual(trivial.signals.codeBlocks, 0);
  assert.strictEqual(trivial.signals.toolsCount, 0);

  const codeAndTools = router.scoreComplexity(
    [{ role: 'user', content: 'Refactor this function:\n```js\nfunction sum(a, b) { return a + b; }\n```' }],
    { tools: [{ type: 'function', function: { name: 'run_tests' } }] }
  );
  assert.notStrictEqual(codeAndTools.tier, 'fast');
  assert.strictEqual(codeAndTools.signals.codeBlocks, 1);
  assert.strictEqual(codeAndTools.signals.toolsCount, 1);

  const deepReasoning = router.scoreComplexity([
    { role: 'system', content: 'You are a formal verification and distributed systems architect.' },
    {
      role: 'user',
      content: 'Prove the deadlock and race condition invariants step-by-step for this consensus architecture, derive the complexity tradeoff, and analyze root cause:\n```ts\nasync function commit() {}\n```'
    }
  ]);
  assert.strictEqual(deepReasoning.tier, 'reasoning');
  assert.ok(deepReasoning.signals.reasoningKeywordHits >= 4);
  assert.ok(deepReasoning.score > codeAndTools.score && codeAndTools.score > trivial.score);

  assert.strictEqual(inferModelTier('gpt-4.1-mini'), 'fast');
  assert.strictEqual(inferModelTier('gemini-2.5-flash'), 'fast');
  assert.strictEqual(inferModelTier('o3'), 'reasoning');
  assert.strictEqual(inferModelTier('deepseek-r1'), 'reasoning');
  assert.strictEqual(inferModelTier('claude-sonnet-4'), 'smart');
});

test('AdaptiveRouter: Thompson Sampling converges on fast reliable model over slow/failing models', () => {
  const router = new AdaptiveRouter();
  const candidates = ['gpt-4.1-mini', 'claude-sonnet-4', 'o3'];

  for (let i = 0; i < 60; i++) {
    router.recordOutcome('gpt-4.1-mini', { success: true, latencyMs: 55, ttftMs: 25, costUsd: 0.00015 });
    router.recordOutcome('claude-sonnet-4', { success: true, latencyMs: 2800, ttftMs: 900, costUsd: 0.012 });
    router.recordOutcome('o3', { success: i % 10 === 0, latencyMs: 4500, ttftMs: 2000, costUsd: 0.04 });
  }

  let fastWins = 0;
  const draws = 50;
  for (let i = 0; i < draws; i++) {
    const picked = router.selectCandidate(candidates, { strategy: 'fastest' });
    if (picked.model === 'gpt-4.1-mini') fastWins++;
  }
  assert.ok(fastWins >= 40, `Expected gpt-4.1-mini to win >= 40/50 fastest draws, got ${fastWins}`);

  let reliableFails = 0;
  for (let i = 0; i < draws; i++) {
    const picked = router.selectCandidate(candidates, { strategy: 'reliable' });
    if (picked.model === 'o3') reliableFails++;
  }
  assert.ok(reliableFails <= 5, `Expected failing o3 to rarely win reliable draws, got ${reliableFails}`);

  const stats = router.getStats();
  assert.strictEqual(stats.models['gpt-4.1-mini'].samples, 60);
  assert.ok(stats.models['gpt-4.1-mini'].successRate > 0.95);
  assert.ok(stats.models['o3'].successRate < 0.25);
});

test('AdaptiveRouter: executeHedged primary win, hedge win, budget cap, and AbortSignal cleanup', async () => {
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    }, { once: true });
  });

  // 1. Primary win before hedge delay
  const r1 = new AdaptiveRouter({ initialHedgeTokens: 2.0, hedgeBudgetRatio: 0.1 });
  let hedgeCalled = false;
  const res1 = await r1.executeHedged(
    async () => {
      await sleep(5);
      return 'primary-fast';
    },
    async () => {
      hedgeCalled = true;
      return 'hedge';
    },
    { hedgeDelayMs: 80 }
  );
  assert.strictEqual(res1.result, 'primary-fast');
  assert.strictEqual(res1.hedged, false);
  assert.strictEqual(res1.winner, 'primary');
  assert.strictEqual(hedgeCalled, false);

  // 2. Hedge win when primary stalls; primary signal aborted cleanly
  const r2 = new AdaptiveRouter({ initialHedgeTokens: 2.0, hedgeBudgetRatio: 0.1 });
  let primaryAborted = false;
  const res2 = await r2.executeHedged(
    async (sig) => {
      sig.addEventListener('abort', () => { primaryAborted = true; }, { once: true });
      await sleep(160, sig);
      return 'primary-late';
    },
    async () => {
      await sleep(5);
      return 'hedge-fast';
    },
    { hedgeDelayMs: 12 }
  );
  assert.strictEqual(res2.result, 'hedge-fast');
  assert.strictEqual(res2.hedged, true);
  assert.strictEqual(res2.winner, 'hedge');
  assert.strictEqual(primaryAborted, true);

  // 3. Budget cap enforcement prevents hedge when tokens < 1.0
  const r3 = new AdaptiveRouter({ initialHedgeTokens: 0, hedgeBudgetRatio: 0.25 });
  let budgetHedgeCalled = false;
  const res3 = await r3.executeHedged(
    async () => {
      await sleep(35);
      return 'primary-only';
    },
    async () => {
      budgetHedgeCalled = true;
      return 'hedge-unauthorized';
    },
    { hedgeDelayMs: 5 }
  );
  assert.strictEqual(res3.result, 'primary-only');
  assert.strictEqual(res3.hedged, false);
  assert.strictEqual(budgetHedgeCalled, false);

  // 4. External AbortSignal pre-aborted & mid-flight abort
  const preAborted = new AbortController();
  preAborted.abort(new Error('caller cancelled'));
  await assert.rejects(
    () => r2.executeHedged(async () => 'x', async () => 'y', { signal: preAborted.signal }),
    (err) => err.name === 'AbortError'
  );

  const midAbort = new AbortController();
  let bothAborted = 0;
  const pMid = r2.executeHedged(
    async (sig) => {
      sig.addEventListener('abort', () => { bothAborted++; }, { once: true });
      await sleep(200, sig);
      return 'never';
    },
    async (sig) => {
      sig.addEventListener('abort', () => { bothAborted++; }, { once: true });
      await sleep(200, sig);
      return 'never';
    },
    { hedgeDelayMs: 5, signal: midAbort.signal }
  );
  setTimeout(() => midAbort.abort(new Error('timeout')), 25);
  await assert.rejects(() => pMid, (err) => err.name === 'AbortError');
  assert.strictEqual(bothAborted, 2);
});

test('Structured: repairJson handles fences, trailing commas, unclosed braces, Python literals, and preserves string contents', () => {
  const messy = [
    'Here is the extracted JSON payload:',
    '```json',
    '{',
    '  // inline comment',
    '  "ok": True,',
    '  "disabled": False,',
    '  "empty": None,',
    '  "undef": undefined,',
    '  "note": "True // keep, {raw}",',
    '  "items": ["alpha", "beta",',
    '```',
    'Let me know if you need anything else.'
  ].join('\n');

  const repaired = repairJson(messy);
  assert.strictEqual(repaired.wasRepaired, true);
  assert.deepStrictEqual(repaired.parsed, {
    ok: true,
    disabled: false,
    empty: null,
    undef: null,
    note: 'True // keep, {raw}',
    items: ['alpha', 'beta']
  });

  const clean = repairJson('{"a":1}');
  assert.strictEqual(clean.wasRepaired, false);
  assert.deepStrictEqual(clean.parsed, { a: 1 });
});

test('Structured: validateJsonSchema & enforceStructuredOutput enforce schema constraints and refusals', () => {
  const schema = {
    type: 'object',
    required: ['name', 'score', 'tags', 'kind'],
    additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 10, pattern: '^[a-z]+$' },
      score: { type: 'integer', minimum: 1, maximum: 100 },
      tags: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string' } },
      kind: { enum: ['alpha', 'beta'] },
      version: { const: 2 },
      meta: { anyOf: [{ type: 'string' }, { type: 'null' }] }
    }
  };

  const ok = validateJsonSchema(
    { name: 'alice', score: 95, tags: ['core'], kind: 'alpha', version: 2, meta: null },
    schema
  );
  assert.strictEqual(ok.valid, true);
  assert.strictEqual(ok.errors.length, 0);

  const bad = validateJsonSchema(
    { name: 'A', score: 150, tags: [], kind: 'gamma', extra: true },
    schema
  );
  assert.strictEqual(bad.valid, false);
  assert.ok(bad.errors.length >= 4);

  const refusalRes = enforceStructuredOutput(
    "I'm sorry, but I cannot assist with that request.",
    { type: 'json_object' }
  );
  assert.strictEqual(refusalRes.valid, false);
  assert.strictEqual(refusalRes.refusal, true);
  assert.strictEqual(isRefusal('{"status":"ok"}'), false);

  const repairedSchemaRes = enforceStructuredOutput(
    '```json\n{"name":"bob","score":50,"tags":["a",],"kind":"beta"}\n```',
    { type: 'json_schema', json_schema: { name: 'person', schema } }
  );
  assert.strictEqual(repairedSchemaRes.valid, true);
  assert.strictEqual(repairedSchemaRes.repaired, true);
  assert.strictEqual(repairedSchemaRes.data.name, 'bob');
});

test('End-to-End: POST /v1/chat/completions auto routing and fast -> smart quality cascade', async () => {
  const origComplete = registry.fallbackProvider.complete;
  const origCascade = config.cascadeEnabled;
  const origCacheEnabled = config.cache.enabled;
  config.cascadeEnabled = true;
  config.cache.enabled = false;
  cache.clear();

  try {
    // 1. Trivial prompt with model: "auto" -> routes to fast tier
    const fastRes = await request(app)
      .post('/v1/chat/completions')
      .set('X-Routing-Strategy', 'fastest')
      .send({
        model: 'auto',
        messages: [{ role: 'user', content: 'Hi' }]
      });
    assert.strictEqual(fastRes.status, 200);
    assert.strictEqual(fastRes.headers['x-routing-tier'], 'fast');
    assert.ok(fastRes.headers['x-complexity-score'] !== undefined);
    assert.ok(fastRes.headers['x-served-by-model']);

    // 2. Complex prompt with model: "auto" -> routes to reasoning tier
    const reasonRes = await request(app)
      .post('/v1/chat/completions')
      .send({
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: 'Prove the deadlock and race condition invariants step-by-step for this distributed consensus protocol, derive complexity tradeoffs, and analyze root cause:\n```js\nasync function vote() {}\n```'
          }
        ]
      });
    assert.strictEqual(reasonRes.status, 200);
    assert.strictEqual(reasonRes.headers['x-routing-tier'], 'reasoning');

    // 3. Fast -> Smart quality cascade when initial fast-tier model returns non-JSON for json_schema
    const seenModels = [];
    registry.fallbackProvider.complete = async (params) => {
      seenModels.push(params.model);
      if (seenModels.length === 1) {
        return {
          id: 'mock-bad-json',
          model: params.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'not valid json at all' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
        };
      }
      return {
        id: 'mock-good-json',
        model: params.model,
        choices: [{ index: 0, message: { role: 'assistant', content: '{"answer":"cascaded","confidence":0.99}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 }
      };
    };

    const cascadeRes = await request(app)
      .post('/v1/chat/completions')
      .send({
        model: 'fast',
        messages: [{ role: 'user', content: 'Return structured answer' }],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'ans',
            schema: {
              type: 'object',
              required: ['answer', 'confidence'],
              properties: {
                answer: { type: 'string' },
                confidence: { type: 'number' }
              }
            }
          }
        }
      });

    assert.strictEqual(cascadeRes.status, 200);
    assert.strictEqual(cascadeRes.headers['x-cascade-applied'], 'true');
    assert.ok(seenModels.length >= 2);
    assert.notStrictEqual(cascadeRes.headers['x-served-by-model'], seenModels[0]);
    const parsedBody = JSON.parse(cascadeRes.body.choices[0].message.content);
    assert.strictEqual(parsedBody.answer, 'cascaded');
  } finally {
    registry.fallbackProvider.complete = origComplete;
    config.cascadeEnabled = origCascade;
    config.cache.enabled = origCacheEnabled;
    cache.clear();
  }
});
