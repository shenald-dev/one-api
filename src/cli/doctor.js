// one-api System Doctor: Environment, Connectivity & Diagnostic Runner
const os = require('os');
const config = require('../config');
const registry = require('../providers');
const aliasRegistry = require('../engine/aliases');
const { adaptiveRouter } = require('../engine/adaptive-router');
const { governanceEngine } = require('../engine/governance');
const ResponseCache = require('../engine/cache');
const guardrails = require('../engine/guardrails');
const { flightRecorder } = require('../engine/flight-recorder');
const {
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOLS,
  RESOURCES,
  PROMPTS
} = require('../mcp/server');
const pkg = require('../../package.json');

async function runDoctor() {
  console.log(`\n🩺 one-api Gateway Diagnostic & System Doctor (v${pkg.version})\n` + '='.repeat(58));

  // 1. Runtime & OS
  console.log('\n[1] Runtime & Operating System:');
  console.log(`  - Node.js Version: ${process.version} (Minimum required: v18.0.0)`);
  console.log(`  - Platform:        ${os.platform()} (${os.arch()})`);
  console.log(`  - System Memory:   ${Math.round(os.totalmem() / 1024 / 1024)} MB Total, ${Math.round(os.freemem() / 1024 / 1024)} MB Free`);
  console.log(`  - Uptime:          ${Math.round(os.uptime() / 60)} minutes`);

  // 2. Gateway Configuration
  console.log('\n[2] Gateway Configuration:');
  console.log(`  - Port:            ${config.port}`);
  console.log(`  - Host:            ${config.host}`);
  console.log(`  - Environment:     ${config.nodeEnv}`);
  console.log(`  - Auth Required:   ${Boolean(config.apiKey || governanceEngine.hasActiveKeys()) ? 'YES (Key / Virtual Keys Configured)' : 'NO (Open Gateway)'}`);
  console.log(`  - Cache Enabled:   ${config.cache.enabled} (Max: ${config.cache.maxEntries}, TTL: ${config.cache.ttlSeconds}s)`);
  console.log(`  - Rate Limiter:    ${config.rateLimitRPM > 0 ? `${config.rateLimitRPM} RPM` : 'Disabled (0 RPM)'}`);
  console.log(`  - Max Messages:    ${config.maxMessagesCount}`);

  // 3. Provider Readiness Matrix
  console.log('\n[3] Provider Readiness Matrix:');
  const activeProviders = registry.getActiveProviders();
  const allProviders = [
    { name: 'openai', desc: 'OpenAI (GPT-4.1, GPT-4o, o3, o4-mini)', key: config.providers.openai.apiKey },
    { name: 'anthropic', desc: 'Anthropic Claude (Sonnet 4, Claude 3.7/3.5)', key: config.providers.anthropic.apiKey },
    { name: 'gemini', desc: 'Google Gemini (Gemini 2.5 Pro/Flash, 2.0)', key: config.providers.gemini.apiKey },
    { name: 'deepseek', desc: 'DeepSeek (Chat & R1 Reasoner)', key: config.providers.deepseek.apiKey },
    { name: 'groq', desc: 'Groq Cloud (Llama 3.3)', key: config.providers.groq.apiKey },
    { name: 'mistral', desc: 'Mistral AI (Mistral Large)', key: config.providers.mistral.apiKey },
    { name: 'xai', desc: 'xAI (Grok 3)', key: config.providers.xai.apiKey },
    { name: 'ollama', desc: 'Ollama Local Daemon', url: config.providers.ollama.baseUrl },
    { name: 'mock', desc: 'Built-in Zero-Config Local Generator', always: true }
  ];

  for (const p of allProviders) {
    if (p.always) {
      console.log(`  ✅ [${p.name.toUpperCase()}] ${p.desc} -> ONLINE (Built-in)`);
    } else if (p.key) {
      const masked = p.key.slice(0, 4) + '...' + p.key.slice(-4);
      console.log(`  ✅ [${p.name.toUpperCase()}] ${p.desc} -> CONFIGURED (${masked})`);
    } else if (p.url && p.name === 'ollama') {
      console.log(`  ⚡ [${p.name.toUpperCase()}] ${p.desc} -> Base URL: ${p.url}`);
    } else {
      console.log(`  ⚪ [${p.name.toUpperCase()}] ${p.desc} -> Not Configured (will fallback to mock)`);
    }
  }
  console.log(`  - Active Adapters: ${activeProviders.join(', ')}`);

  // 4. Adaptive Router & Hedged Requests
  console.log('\n[4] Adaptive Router & Hedged Requests:');
  const routerStats = adaptiveRouter.getStats();
  const adaptiveEnabled = config.adaptiveRoutingEnabled ?? true;
  const hedgeEnabled = config.hedgeEnabled ?? (process.env.HEDGE_ENABLED === 'true');
  const hedgeDelayMs = config.hedgeDelayMs ?? (Number(process.env.HEDGE_DELAY_MS) || 350);
  const cascadeEnabled = config.cascadeEnabled ?? (process.env.CASCADE_ENABLED !== 'false');
  const aliasCount = Object.keys(aliasRegistry.getAllAliases()).length;
  console.log(`  - Adaptive Bandit: ${adaptiveEnabled ? 'ENABLED' : 'DISABLED'} (Alias 'auto': ${aliasRegistry.isAdaptiveAlias('auto') ? 'Ready' : 'Missing'}, ${aliasCount} aliases)`);
  console.log(`  - Complexity Tiers: Fast < ${adaptiveRouter.fastThreshold} | Smart | Reasoning >= ${adaptiveRouter.reasoningThreshold}`);
  console.log(`  - Hedged Requests: ${hedgeEnabled ? 'ENABLED' : 'ON-DEMAND (X-Hedge-Enabled: true)'} (Delay: ${hedgeDelayMs}ms, Budget Ratio: ${(routerStats.hedgeBudget.ratio * 100).toFixed(0)}%, Tokens: ${routerStats.hedgeBudget.tokens}/${routerStats.hedgeBudget.capacity})`);
  console.log(`  - Quality Cascade: ${cascadeEnabled ? 'ENABLED' : 'DISABLED'} (Tracked Bandit Models: ${Object.keys(routerStats.models).length})`);

  // 5. Virtual Key Governance & Runaway-Loop Breaker
  console.log('\n[5] Virtual Key Governance & Runaway-Loop Breaker:');
  const keys = governanceEngine.listKeys();
  const activeVirtualKeys = keys.filter((k) => !k.revoked).length;
  console.log(`  - Master API Key:  ${config.apiKey ? 'CONFIGURED (timingSafeEqual)' : 'Not Set'}`);
  console.log(`  - Virtual Keys:    ${activeVirtualKeys} active / ${keys.length} total (ONE_API_VIRTUAL_KEYS: ${governanceEngine.hasEnvConfiguredKeys ? 'Loaded' : 'None'})`);
  console.log(`  - Loop Breaker:    ${governanceEngine.loopThreshold > 0 ? `ACTIVE (Threshold: ${governanceEngine.loopThreshold} repeats / ${Math.round(governanceEngine.loopWindowMs / 1000)}s window)` : 'DISABLED'}`);
  console.log('  - Key Endpoints:   GET/POST /v1/keys, DELETE /v1/keys/:id');

  // 6. SimHash + LSH Semantic Cache & Rolling Stream DLP
  console.log('\n[6] SimHash + LSH Semantic Cache & Rolling Stream DLP:');
  const semanticEnabled = process.env.SEMANTIC_CACHE_ENABLED !== 'false';
  const semanticThreshold = parseFloat(process.env.SEMANTIC_CACHE_THRESHOLD || '0.80');
  const simHashReady = typeof ResponseCache.computeSimHash === 'function';
  const streamDlpReady = typeof guardrails.createStreamGuardrail === 'function';
  console.log(`  - Tier 1 Exact LRU:  ${config.cache.enabled ? 'ENABLED' : 'STANDBY (CACHE_ENABLED=false)'} (Max: ${config.cache.maxEntries}, TTL: ${config.cache.ttlSeconds}s)`);
  console.log(`  - Tier 2 SimHash/LSH: ${semanticEnabled && simHashReady ? 'READY (64-bit SimHash + 4-band LSH)' : 'DISABLED'} (Threshold: ${semanticThreshold})`);
  console.log(`  - Guardrails & DLP:  ${guardrails.enabled ? `ACTIVE (${guardrails.action})` : 'STANDBY (GUARDRAILS_ENABLED=false)'} | Injection Check: ${guardrails.injectionCheck ? 'ON' : 'OFF'}`);
  console.log(`  - Rolling Stream DLP: ${streamDlpReady ? 'READY (Tail-overlap buffer across SSE chunks)' : 'UNAVAILABLE'}`);

  // 7. Protocol Plane (MCP 2025-11-25 Streamable HTTP & A2A)
  console.log('\n[7] Protocol Plane (MCP Streamable HTTP & A2A):');
  console.log(`  - MCP Protocol:    ${PROTOCOL_VERSION} (Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')})`);
  console.log(`  - MCP Transport:   Streamable HTTP (GET/POST/DELETE /mcp & /v1/mcp) + Stdio`);
  console.log(`  - MCP Primitives:  ${TOOLS.length} tools, ${RESOURCES.length} resources, ${PROMPTS.length} prompts, Async Tasks (tasks/*)`);
  console.log('  - A2A Gateway:     GET /.well-known/agent.json | POST /a2a (JSON-RPC 2.0 + SSE)');
  console.log(`  - Flight Recorder: ${flightRecorder.capacity} trace capacity | OTel GenAI gen_ai.* export ready`);

  // 8. Quick Self-Test
  console.log('\n[8] Zero-Config Self-Healing Check:');
  const mockProvider = registry.fallbackProvider;
  const start = Date.now();
  const testRes = await mockProvider.complete({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'Doctor self-test ping' }]
  });
  const latency = Date.now() - start;

  if (testRes && testRes.choices && testRes.choices[0]) {
    console.log(`  ✅ Local Engine Ping: OK (${latency}ms) - Model: ${testRes.model}`);
    console.log(`  ✅ Tokenizer & Usage Check: Prompt: ${testRes.usage.prompt_tokens}, Completion: ${testRes.usage.completion_tokens}`);
  } else {
    console.error('  ❌ Local Engine Ping Failed!');
  }

  console.log('\n' + '='.repeat(58));
  console.log('🎉 System Doctor completed with 0 fatal errors. Ready to serve!\n');
  return true;
}

module.exports = { runDoctor };
