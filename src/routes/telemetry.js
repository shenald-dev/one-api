// Health and Telemetry Metrics Handlers
const metrics = require('../middleware/metrics');
const registry = require('../providers');
const { cache } = require('./completions');
const { adaptiveRouter } = require('../engine/adaptive-router');
const { governanceEngine } = require('../engine/governance');
const packageJson = require('../../package.json');

const HEALTH_PAYLOAD = Buffer.from(JSON.stringify({ status: 'ok' }));

function getGovernanceSummary() {
  if (typeof governanceEngine.getSummary === 'function') {
    return governanceEngine.getSummary();
  }

  const keys = typeof governanceEngine.listKeys === 'function' ? governanceEngine.listKeys() : [];
  let activeKeys = 0;
  let revokedKeys = 0;
  let totalSpentUsd = 0;
  let totalTokensUsed = 0;

  for (const entry of keys) {
    if (entry.revoked) {
      revokedKeys++;
    } else {
      activeKeys++;
    }
    totalSpentUsd += Number(entry.spentUsd) || 0;
    totalTokensUsed += Number(entry.tokensUsed) || 0;
  }

  return {
    total_keys: keys.length,
    active_keys: activeKeys,
    revoked_keys: revokedKeys,
    total_spent_usd: Number(totalSpentUsd.toFixed(6)),
    total_tokens_used: totalTokensUsed,
    loop_breaker_threshold: governanceEngine.loopThreshold ?? 6,
    tracked_loop_clients: governanceEngine.loopWindows ? governanceEngine.loopWindows.size : 0
  };
}

function handleHealth(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(200).send(HEALTH_PAYLOAD);
}

function handleDetailedHealth(req, res) {
  const snapshot = metrics.getSnapshot();
  res.status(200).json({
    status: 'ok',
    version: packageJson.version,
    uptime_seconds: Math.trunc(process.uptime()),
    providers: {
      active: registry.getActiveProviders()
    },
    circuit_breakers: registry.getCircuitBreakerStatus(),
    adaptive_router: adaptiveRouter.getStats(),
    governance: getGovernanceSummary(),
    cache: cache.getStats(),
    cache_tiers: snapshot.cache_tiers,
    routing: snapshot.routing,
    loop_breaker: snapshot.governance,
    memory: process.memoryUsage(),
    timestamp: new Date().toISOString()
  });
}

function handleGetMetrics(req, res) {
  const snapshot = metrics.getSnapshot();
  res.status(200).json({
    gateway: 'one-api',
    version: packageJson.version,
    active_providers: registry.getActiveProviders(),
    circuit_breakers: registry.getCircuitBreakerStatus(),
    adaptive_router: adaptiveRouter.getStats(),
    governance: getGovernanceSummary(),
    cache: cache.getStats(),
    telemetry: snapshot
  });
}

module.exports = {
  handleHealth,
  handleDetailedHealth,
  handleGetMetrics,
  HEALTH_PAYLOAD
};
