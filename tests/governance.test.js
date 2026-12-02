const { test } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { app } = require('../src/index.js');
const config = require('../src/config.js');
const { cache } = require('../src/routes/completions.js');
const { GovernanceEngine, governanceEngine } = require('../src/engine/governance.js');
const RateLimiter = require('../src/engine/ratelimit.js');

test('Governance: timing-safe ONE_API_KEY, Virtual Key CRUD (/v1/keys), and Admin RBAC 403', async () => {
  const origApiKey = config.apiKey;
  const origCache = config.cache.enabled;
  config.apiKey = 'master-secret-v4-key';
  config.cache.enabled = false;
  governanceEngine.reset();
  cache.clear();

  try {
    // 1. Unauthenticated / invalid bearer -> 401
    const unauth = await request(app).get('/v1/keys');
    assert.strictEqual(unauth.status, 401);

    const badMaster = await request(app)
      .get('/v1/keys')
      .set('Authorization', 'Bearer master-secret-v4-keX');
    assert.strictEqual(badMaster.status, 401);

    // 2. Master key creates developer and admin virtual keys
    const createDevRes = await request(app)
      .post('/v1/keys')
      .set('Authorization', 'Bearer master-secret-v4-key')
      .send({
        name: 'dev-agent-1',
        models: ['gpt-4o-mini', 'gemini-*'],
        rpm: 10,
        tpm: 5000,
        budgetUsd: 5.0,
        softBudgetUsd: 2.5,
        role: 'developer'
      });
    assert.strictEqual(createDevRes.status, 201);
    assert.ok(createDevRes.body.key.startsWith('sk-oa-'));
    assert.strictEqual(createDevRes.body.role, 'developer');
    const devKey = createDevRes.body.key;
    const devId = createDevRes.body.id;

    // 3. GET /v1/keys returns masked keys without raw secret
    const listRes = await request(app)
      .get('/v1/keys')
      .set('Authorization', 'Bearer master-secret-v4-key');
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(listRes.body.object, 'list');
    assert.strictEqual(listRes.body.total, 1);
    assert.strictEqual(listRes.body.data[0].id, devId);
    assert.strictEqual(listRes.body.data[0].key, undefined);
    assert.strictEqual(listRes.body.data[0].keyHash, undefined);
    assert.ok(listRes.body.data[0].keyPrefix.startsWith('sk-oa-'));

    // 4. Developer key cannot manage keys -> 403 RBAC
    const devList = await request(app)
      .get('/v1/keys')
      .set('Authorization', `Bearer ${devKey}`);
    assert.strictEqual(devList.status, 403);
    assert.strictEqual(devList.body.error.code, 'insufficient_permissions');

    const devCreate = await request(app)
      .post('/v1/keys')
      .set('Authorization', `Bearer ${devKey}`)
      .send({ name: 'escalation-attempt' });
    assert.strictEqual(devCreate.status, 403);

    const devDelete = await request(app)
      .delete(`/v1/keys/${devId}`)
      .set('Authorization', `Bearer ${devKey}`);
    assert.strictEqual(devDelete.status, 403);

    // 5. Admin virtual key can create & revoke keys
    const createAdminRes = await request(app)
      .post('/v1/keys')
      .set('Authorization', 'Bearer master-secret-v4-key')
      .send({ name: 'admin-ops', role: 'admin' });
    assert.strictEqual(createAdminRes.status, 201);
    const adminKey = createAdminRes.body.key;

    const adminList = await request(app)
      .get('/v1/keys')
      .set('Authorization', `Bearer ${adminKey}`);
    assert.strictEqual(adminList.status, 200);
    assert.strictEqual(adminList.body.total, 2);

    // 6. Revoke developer key and verify immediate rejection + 404 on unknown id
    const delRes = await request(app)
      .delete(`/v1/keys/${devId}`)
      .set('Authorization', `Bearer ${adminKey}`);
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delRes.body.revoked, true);

    const revokedUse = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${devKey}`)
      .send({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }] });
    assert.strictEqual(revokedUse.status, 401);
    assert.strictEqual(revokedUse.body.error.code, 'invalid_api_key');

    const missingDel = await request(app)
      .delete('/v1/keys/vk_nonexistent')
      .set('Authorization', `Bearer master-secret-v4-key`);
    assert.strictEqual(missingDel.status, 404);
  } finally {
    governanceEngine.reset();
    config.apiKey = origApiKey;
    config.cache.enabled = origCache;
    cache.clear();
  }
});

test('Governance: model allowlist 403, hard USD budget 402, soft budget warning, RPM 429, and TPM 429', async () => {
  const origApiKey = config.apiKey;
  const origCache = config.cache.enabled;
  config.apiKey = 'master-gov-limits';
  config.cache.enabled = false;
  governanceEngine.reset();
  cache.clear();

  try {
    // 1. Model allowlist & budget enforcement
    const scoped = governanceEngine.createKey({
      name: 'scoped-dev',
      models: ['gpt-4o-mini', 'gemini-*'],
      budgetUsd: 0.00001,
      softBudgetUsd: 0.000001
    });

    const deniedModel = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${scoped.key}`)
      .send({
        model: 'claude-3-5-sonnet-20241022',
        messages: [{ role: 'user', content: 'disallowed model test' }]
      });
    assert.strictEqual(deniedModel.status, 403);
    assert.strictEqual(deniedModel.body.error.code, 'model_not_allowed');

    const allowedWildcard = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${scoped.key}`)
      .send({
        model: 'gemini-2.5-flash',
        messages: [{ role: 'user', content: 'allowed wildcard model test' }]
      });
    assert.strictEqual(allowedWildcard.status, 200);
    assert.ok(allowedWildcard.headers['x-budget-remaining-usd'] !== undefined);

    // Push spentUsd past hard budget and verify 402 Payment Required
    governanceEngine.reconcileUsage({ keyId: scoped.id }, { tokens: 100, costUsd: 0.01 });
    const overBudget = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${scoped.key}`)
      .send({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'over budget test' }]
      });
    assert.strictEqual(overBudget.status, 402);
    assert.strictEqual(overBudget.body.error.code, 'budget_exceeded');

    // 2. RPM 429 enforcement
    const rpmKey = governanceEngine.createKey({ name: 'rpm-tight', models: '*', rpm: 2 });
    for (let i = 0; i < 2; i++) {
      const ok = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${rpmKey.key}`)
        .send({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: `rpm check ${i}` }] });
      assert.strictEqual(ok.status, 200);
    }
    const rpm429 = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${rpmKey.key}`)
      .send({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'rpm check 3' }] });
    assert.strictEqual(rpm429.status, 429);
    assert.strictEqual(rpm429.body.error.code, 'rate_limit_exceeded');

    // 3. TPM 429 enforcement
    const tpmKey = governanceEngine.createKey({ name: 'tpm-tight', models: '*', tpm: 30 });
    const tpmBlocked = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${tpmKey.key}`)
      .send({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'word '.repeat(60) }]
      });
    assert.strictEqual(tpmBlocked.status, 429);
    assert.strictEqual(tpmBlocked.body.error.code, 'tpm_limit_exceeded');
  } finally {
    governanceEngine.reset();
    config.apiKey = origApiKey;
    config.cache.enabled = origCache;
    cache.clear();
  }
});

test('Governance: Agent Runaway-Loop Breaker blocks repeated identical signatures with 429', async () => {
  const origThreshold = governanceEngine.loopThreshold;
  const origCache = config.cache.enabled;
  governanceEngine.loopThreshold = 4;
  governanceEngine.loopWindows.clear();
  config.cache.enabled = false;
  cache.clear();

  try {
    const payload = {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Check tool status loop #1' }]
    };

    for (let i = 0; i < 3; i++) {
      const ok = await request(app)
        .post('/v1/chat/completions')
        .set('X-Client-Id', 'loop-agent-alpha')
        .send(payload);
      assert.strictEqual(ok.status, 200);
    }

    const blocked = await request(app)
      .post('/v1/chat/completions')
      .set('X-Client-Id', 'loop-agent-alpha')
      .send(payload);
    assert.strictEqual(blocked.status, 429);
    assert.strictEqual(blocked.body.error.code, 'agent_runaway_loop');

    // Distinct prompt signature for same agent still passes
    const different = await request(app)
      .post('/v1/chat/completions')
      .set('X-Client-Id', 'loop-agent-alpha')
      .send({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Different valid task' }]
      });
    assert.strictEqual(different.status, 200);
  } finally {
    governanceEngine.loopThreshold = origThreshold;
    governanceEngine.loopWindows.clear();
    config.cache.enabled = origCache;
    cache.clear();
  }
});

test('RateLimiter: bounded maxClients LRU eviction and lazy TTL sweep', async () => {
  const limiter = new RateLimiter(5, { windowMs: 40, maxClients: 3, sweepIntervalMs: 10 });

  assert.strictEqual(limiter.check('c1').allowed, true);
  assert.strictEqual(limiter.check('c2').allowed, true);
  assert.strictEqual(limiter.check('c3').allowed, true);
  assert.strictEqual(limiter.getStats().activeClients, 3);

  // Adding c4 exceeds maxClients=3 and evicts oldest c1
  assert.strictEqual(limiter.check('c4').allowed, true);
  const midStats = limiter.getStats();
  assert.strictEqual(midStats.activeClients, 3);
  assert.strictEqual(midStats.evictions, 1);
  assert.strictEqual(limiter.clients.has('c1'), false);

  // Wait past windowMs + sweepIntervalMs and verify expired clients are swept
  await new Promise((r) => setTimeout(r, 60));
  const checkRes = limiter.check('fresh-client');
  assert.strictEqual(checkRes.allowed, true);
  assert.strictEqual(checkRes.remaining, 4);
  assert.strictEqual(limiter.getStats().activeClients, 1);

  const unitGov = new GovernanceEngine({ loopThreshold: 2 });
  assert.strictEqual(unitGov.checkRunawayLoop('u1', { model: 'm', messages: [{ role: 'user', content: 'x' }] }).blocked, false);
  assert.strictEqual(unitGov.checkRunawayLoop('u1', { model: 'm', messages: [{ role: 'user', content: 'x' }] }).blocked, true);
});
