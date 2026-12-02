// one-api Interactive Terminal REPL & Multi-Model Chat TUI
const readline = require('readline');
const config = require('../config');
const registry = require('../providers');
const aliasRegistry = require('../engine/aliases');
const { adaptiveRouter } = require('../engine/adaptive-router');
const { calculateCost } = require('../engine/cost');
const guardrails = require('../engine/guardrails');
const ResponseCache = require('../engine/cache');
const { enforceStructuredOutput } = require('../engine/structured');
const pkg = require('../../package.json');

const VALID_STRATEGIES = new Set(['balanced', 'fastest', 'cheapest', 'reliable']);

function formatPrompt(model, jsonMode, strategy) {
  const flags = [model];
  if (aliasRegistry.isAdaptiveAlias(model) && strategy !== 'balanced') {
    flags.push(strategy);
  }
  if (jsonMode) {
    flags.push('JSON');
  }
  return `one-api [${flags.join('|')}]> `;
}

function printStats(sessionStats, sessionCache) {
  const avgLat = sessionStats.turns > 0
    ? Math.round(sessionStats.totalLatencyMs / sessionStats.turns)
    : 0;
  const cacheStats = sessionCache.getStats();
  const routerStats = adaptiveRouter.getStats();
  const modelEntries = Object.entries(routerStats.models);

  console.log('\n📈 Session & Gateway Telemetry:');
  console.log(`  - Turns:           ${sessionStats.turns}`);
  console.log(`  - Avg Latency:     ${avgLat}ms`);
  console.log(`  - Tokens Used:     ${sessionStats.promptTokens} prompt + ${sessionStats.completionTokens} completion = ${sessionStats.promptTokens + sessionStats.completionTokens}`);
  console.log(`  - Session Cost:    $${sessionStats.totalCostUsd.toFixed(6)}`);
  console.log(`  - Cache (${config.cache.enabled ? 'ACTIVE' : 'REPL-LOCAL'}): ${cacheStats.hits} hits (${cacheStats.exactHits} exact, ${cacheStats.semanticHits} semantic) / ${cacheStats.misses} misses | Hit Rate: ${cacheStats.hitRate}% | Entries: ${cacheStats.size}`);
  console.log(`  - Hedge Budget:    ${routerStats.hedgeBudget.tokens}/${routerStats.hedgeBudget.capacity} tokens (${routerStats.hedgeBudget.hedgedCount} hedged / ${routerStats.hedgeBudget.totalCalls} calls)`);

  if (modelEntries.length > 0) {
    console.log('  - Bandit Posteriors:');
    for (const [modelName, st] of modelEntries) {
      const ratePct = (st.successRate * 100).toFixed(1);
      console.log(`      * ${modelName}: α=${st.alpha} β=${st.beta} (${ratePct}%), EMA=${st.emaLatencyMs}ms, samples=${st.samples}`);
    }
  } else {
    console.log('  - Bandit Posteriors: No samples recorded in this session yet.');
  }
  console.log('');
}

async function runChat(initialModel = 'smart') {
  let currentModel = initialModel;
  let jsonMode = false;
  let routingStrategy = 'balanced';
  const conversation = [];

  const sessionCache = new ResponseCache({
    maxEntries: config.cache.maxEntries,
    ttlSeconds: config.cache.ttlSeconds
  });

  const sessionStats = {
    turns: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalCostUsd: 0,
    cacheHits: 0,
    totalLatencyMs: 0
  };

  console.log('\n' + '='.repeat(68));
  console.log(`💬 one-api Interactive Multi-Model Terminal REPL (v${pkg.version})`);
  console.log(`Active Model: [${currentModel}] (Resolved: ${aliasRegistry.resolve(currentModel)})`);
  console.log('Commands:');
  console.log('  /auto [strategy] - Switch to adaptive routing (balanced|fastest|cheapest|reliable)');
  console.log('  /model <name>    - Switch target model (e.g. gpt-4o, claude-sonnet-4, fast, auto)');
  console.log('  /models          - List common models and virtual aliases');
  console.log('  /json            - Toggle structured JSON output mode (response_format: json_object)');
  console.log('  /stats           - Show adaptive router, cache & session cost telemetry');
  console.log('  /clear           - Clear conversation history');
  console.log('  /exit            - Exit the chat session');
  console.log('='.repeat(68) + '\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: formatPrompt(currentModel, jsonMode, routingStrategy)
  });

  rl.prompt();

  for await (const line of rl) {
    const input = line.trim();
    if (!input) {
      rl.prompt();
      continue;
    }

    if (input === '/exit' || input === '/quit') {
      console.log('Exiting one-api chat. Goodbye!\n');
      rl.close();
      process.exit(0);
    }

    if (input === '/clear') {
      conversation.length = 0;
      console.log('🧹 Conversation history cleared.\n');
      rl.prompt();
      continue;
    }

    if (input === '/auto' || input.startsWith('/auto ')) {
      const requestedStrategy = input.slice(5).trim().toLowerCase();
      if (requestedStrategy && VALID_STRATEGIES.has(requestedStrategy)) {
        routingStrategy = requestedStrategy;
      } else if (requestedStrategy) {
        console.log(`⚠️ Unknown strategy '${requestedStrategy}'. Keeping '${routingStrategy}' (valid: balanced, fastest, cheapest, reliable).`);
      }
      currentModel = 'auto';
      console.log(`🧠 Adaptive Complexity + Thompson-Sampling Routing enabled (model: [auto], strategy: ${routingStrategy}).\n`);
      rl.setPrompt(formatPrompt(currentModel, jsonMode, routingStrategy));
      rl.prompt();
      continue;
    }

    if (input === '/json') {
      jsonMode = !jsonMode;
      console.log(`📐 Structured JSON mode (response_format: json_object): ${jsonMode ? 'ON' : 'OFF'}\n`);
      rl.setPrompt(formatPrompt(currentModel, jsonMode, routingStrategy));
      rl.prompt();
      continue;
    }

    if (input === '/stats') {
      printStats(sessionStats, sessionCache);
      rl.prompt();
      continue;
    }

    if (input.startsWith('/model ')) {
      const newModel = input.slice(7).trim();
      if (newModel) {
        currentModel = newModel;
        console.log(`Switched model to: [${currentModel}] (Resolved: ${aliasRegistry.resolve(currentModel)})\n`);
        rl.setPrompt(formatPrompt(currentModel, jsonMode, routingStrategy));
      }
      rl.prompt();
      continue;
    }

    if (input === '/models') {
      console.log('\nAvailable Virtual Aliases:');
      const aliases = aliasRegistry.getAllAliases();
      for (const [alias, target] of Object.entries(aliases)) {
        console.log(`  - ${alias.padEnd(14)} -> ${target}`);
      }
      console.log('\nPopular Provider Models:');
      console.log('  - gpt-4.1, gpt-4.1-mini, gpt-4o, o3, o4-mini (OpenAI)');
      console.log('  - claude-sonnet-4, claude-3-7-sonnet, claude-3-5-sonnet (Anthropic)');
      console.log('  - gemini-2.5-pro, gemini-2.5-flash, gemini-2.0-flash (Google)');
      console.log('  - deepseek-chat, deepseek-r1, deepseek-reasoner (DeepSeek)');
      console.log('  - llama-3.3-70b-versatile (Groq)\n');
      rl.prompt();
      continue;
    }

    conversation.push({ role: 'user', content: input });
    const start = Date.now();
    let resolved = currentModel;

    try {
      const { messages: sanitized, violations } = guardrails.processMessages(conversation);
      if (violations.length > 0) {
        console.log(`\n⚠️ Guardrail Alert: Detected ${violations.join(', ')}`);
      }

      const responseFormat = jsonMode ? { type: 'json_object' } : undefined;
      const routingInfo = aliasRegistry.resolveAdaptive(
        currentModel,
        sanitized,
        {
          strategy: routingStrategy,
          response_format: responseFormat
        },
        adaptiveRouter
      );
      resolved = routingInfo.model;

      const cacheOptions = {
        ...(responseFormat ? { response_format: responseFormat } : {})
      };
      const cacheKey = sessionCache.generateKey(resolved, sanitized, cacheOptions);
      const contextKey = sessionCache.generateContextKey(sanitized, cacheOptions);
      const promptText = sessionCache.extractPromptText(sanitized);

      let response = null;
      let cacheStatus = 'MISS';
      if (config.cache.enabled) {
        const cached = sessionCache.getWithMeta(cacheKey, promptText, {
          model: resolved,
          contextKey,
          allowSemanticCache: true
        });
        if (cached) {
          response = cached.value;
          cacheStatus = `HIT (${cached.type}${cached.similarity ? ` ${(cached.similarity * 100).toFixed(0)}%` : ''})`;
          sessionStats.cacheHits += 1;
        }
      } else {
        cacheStatus = 'BYPASS';
      }

      if (!response) {
        const provider = registry.resolveProvider(resolved);
        const modeTag = routingInfo.adaptive ? `auto -> ${resolved} (${routingInfo.tier})` : resolved;
        process.stdout.write(`\n🤖 [${modeTag}] generating: `);

        const completeParams = {
          model: resolved,
          messages: sanitized,
          id: `cli-${Date.now()}`
        };
        if (responseFormat) {
          completeParams.response_format = responseFormat;
        }

        response = await provider.complete(completeParams);

        if (config.cache.enabled && response && response.choices?.[0]) {
          sessionCache.set(cacheKey, response, undefined, promptText, resolved, contextKey);
        }
      } else {
        process.stdout.write(`\n⚡ [${resolved} | ${cacheStatus}]: `);
      }

      const elapsed = Math.max(0, Date.now() - start);
      const servedModel = response.model || resolved;
      let content = response.choices?.[0]?.message?.content || 'No response';

      if (jsonMode) {
        const enforced = enforceStructuredOutput(content, responseFormat);
        if (enforced.valid) {
          content = enforced.text;
        } else if (enforced.errors.length > 0) {
          console.log(`\n⚠️ Structured JSON warning: ${enforced.errors.join('; ')}`);
        }
      }

      const promptTok = response.usage?.prompt_tokens || 0;
      const compTok = response.usage?.completion_tokens || 0;
      const cachedTok = response.usage?.prompt_tokens_details?.cached_tokens || 0;
      const cost = calculateCost(servedModel, promptTok, compTok, cachedTok);

      adaptiveRouter.recordOutcome(servedModel, {
        success: true,
        latencyMs: elapsed,
        costUsd: cost.totalCost
      });

      sessionStats.turns += 1;
      sessionStats.promptTokens += promptTok;
      sessionStats.completionTokens += compTok;
      sessionStats.totalCostUsd = Number((sessionStats.totalCostUsd + cost.totalCost).toFixed(8));
      sessionStats.totalLatencyMs += elapsed;

      console.log(content);
      if (routingInfo.adaptive && routingInfo.complexity) {
        console.log(`\n🎯 Adaptive Routing: tier=${routingInfo.tier} | complexity=${routingInfo.complexity.score} | strategy=${routingStrategy}`);
      } else {
        console.log('');
      }
      console.log(`⏱️ Latency: ${elapsed}ms | 🤖 Model: ${servedModel} | 💾 Cache: ${cacheStatus} | 📊 Tokens: ${promptTok} prompt, ${compTok} completion | 💰 Cost: $${cost.totalCost.toFixed(6)}\n`);

      conversation.push({ role: 'assistant', content });
    } catch (err) {
      const elapsed = Math.max(0, Date.now() - start);
      adaptiveRouter.recordOutcome(resolved, {
        success: false,
        latencyMs: elapsed
      });
      console.error(`\n❌ Error: ${err.message}\n`);
    }

    rl.prompt();
  }
}

module.exports = { runChat };
