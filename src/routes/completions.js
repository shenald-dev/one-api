// OpenAI-Compatible Chat Completions Route with Adaptive Routing, Hedging, Cascade, Governance, Guardrails, Cache & Flight Recorder
const crypto = require('crypto');
const config = require('../config');
const registry = require('../providers');
const metrics = require('../middleware/metrics');
const ResponseCache = require('../engine/cache');
const RateLimiter = require('../engine/ratelimit');
const { initSSE, sendSSEChunk, sendSSEDone } = require('../engine/sse');
const aliasRegistry = require('../engine/aliases');
const guardrails = require('../engine/guardrails');
const { circuitBreaker, retryWithBackoff, getFallbackChain } = require('../engine/resilience');
const { calculateCost } = require('../engine/cost');
const { adaptiveRouter, inferModelTier } = require('../engine/adaptive-router');
const { enforceStructuredOutput } = require('../engine/structured');
const { governanceEngine } = require('../engine/governance');
const { flightRecorder } = require('../engine/flight-recorder');
const { estimateMessagesTokens, estimateTextTokens } = require('../engine/tokenizer');

// Validation helpers
function isValidModel(model) {
  return typeof model === 'string' && model.length < 1000 && model.trim() !== '';
}

function isValidMessagesArray(messages) {
  return Array.isArray(messages) && messages.length > 0;
}

function isValidMessage(msg) {
  return (
    msg != null &&
    typeof msg.role === 'string' &&
    msg.role.trim() !== '' &&
    (typeof msg.content === 'string' ||
      Array.isArray(msg.content) ||
      (msg.role === 'assistant' && msg.content === null && Array.isArray(msg.tool_calls)))
  );
}

function createErrorBuffer(message) {
  return Buffer.from(JSON.stringify({ error: message }));
}

const ERROR_MISSING_MODEL = createErrorBuffer('Missing or invalid model');
const ERROR_MISSING_MESSAGES = createErrorBuffer('Missing or invalid messages');
const ERROR_TOO_MANY_MESSAGES = createErrorBuffer('Too many messages');
const ERROR_MALFORMED_MESSAGE = createErrorBuffer('Malformed message object');
const ERROR_RATE_LIMITED = createErrorBuffer('Rate limit exceeded. Please retry later.');

const VALID_STRATEGIES = new Set(['balanced', 'fastest', 'cheapest', 'reliable']);

// Fast ID Generator
let reqIdCounter = 0;
const reqIdPrefix = crypto.randomBytes(16).toString('hex');

// In-Memory Cache and Rate Limiter Instances
const cache = new ResponseCache({
  maxEntries: config.cache.maxEntries,
  ttlSeconds: config.cache.ttlSeconds
});

const rateLimiter = new RateLimiter(config.rateLimitRPM);

function getTraceContexts(req) {
  const contexts = [];
  if (req.flightContext) contexts.push(req.flightContext);
  if (req.traceContext && req.traceContext !== req.flightContext) contexts.push(req.traceContext);
  return contexts;
}

function updateTraceContexts(req, updater) {
  for (const ctx of getTraceContexts(req)) {
    updater(ctx);
  }
}

function setHeaderIfOpen(res, name, value) {
  if (!res.headersSent && !res.writableEnded) {
    res.setHeader(name, value);
  }
}

function resolveStrategy(req, body) {
  const raw =
    (typeof req.headers['x-routing-strategy'] === 'string' && req.headers['x-routing-strategy'].trim()) ||
    (typeof body.routing_strategy === 'string' && body.routing_strategy.trim()) ||
    'balanced';
  const lower = raw.toLowerCase();
  return VALID_STRATEGIES.has(lower) ? lower : 'balanced';
}

function buildCacheOptions(body) {
  return {
    temperature: body.temperature,
    max_tokens: body.max_tokens,
    top_p: body.top_p,
    tools: body.tools,
    response_format: body.response_format,
    seed: body.seed,
    stop: body.stop,
    presence_penalty: body.presence_penalty,
    frequency_penalty: body.frequency_penalty
  };
}

function buildCandidateChain(resolvedModel) {
  const primaryProvider = registry.resolveProvider(resolvedModel);
  const fallbacks = getFallbackChain(resolvedModel);
  const rawModels = [resolvedModel, ...fallbacks];
  const seen = new Set();
  const candidates = [];

  for (let i = 0; i < rawModels.length; i++) {
    const modelName = rawModels[i];
    if (!modelName || typeof modelName !== 'string') continue;
    const prov = i === 0 ? primaryProvider : registry.resolveProvider(modelName);
    if (i > 0 && prov.name === 'local-mock' && primaryProvider.name !== 'local-mock') {
      continue;
    }
    const dedupKey = `${prov.name}:${modelName}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    if (circuitBreaker.isOpen(prov.name)) {
      continue;
    }
    candidates.push({
      model: modelName,
      provider: prov,
      isFallback: i > 0
    });
  }

  if (candidates.length === 0) {
    candidates.push({
      model: resolvedModel,
      provider: primaryProvider,
      isFallback: false
    });
  }

  return candidates;
}

function buildCascadeTargets(currentModel) {
  const smartPool = Array.isArray(aliasRegistry.TIER_CANDIDATES?.smart)
    ? aliasRegistry.TIER_CANDIDATES.smart
    : ['claude-3-5-sonnet-20241022', 'gpt-4o'];
  const fallbacks = getFallbackChain(currentModel);
  const combined = [...smartPool, ...fallbacks];
  const seen = new Set([String(currentModel || '').toLowerCase()]);
  const targets = [];

  for (const modelName of combined) {
    if (!modelName || typeof modelName !== 'string') continue;
    const lower = modelName.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);

    const prov = registry.resolveProvider(modelName);
    if (circuitBreaker.isOpen(prov.name)) continue;

    targets.push({ model: modelName, provider: prov });
  }

  return targets;
}

async function executeCompletionCandidate(candidate, body, messages, id, signal = null) {
  const uStart = Date.now();
  try {
    const responseData = await retryWithBackoff(
      async (_attempt, retrySignal) => {
        const params = { ...body, model: candidate.model, messages, id };
        if (retrySignal) params.signal = retrySignal;
        return candidate.provider.complete(params, retrySignal ? { signal: retrySignal } : {});
      },
      { maxRetries: 2, baseDelayMs: 150, maxDelayMs: 1500, signal }
    );

    const latencyMs = Math.max(0, Date.now() - uStart);
    circuitBreaker.recordSuccess(candidate.provider.name);

    const pTok = responseData?.usage?.prompt_tokens || 0;
    const cTok = responseData?.usage?.completion_tokens || 0;
    const estCost = calculateCost(candidate.model, pTok, cTok).totalCost;
    adaptiveRouter.recordOutcome(candidate.model, {
      success: true,
      latencyMs,
      costUsd: estCost
    });

    return { responseData, latencyMs, candidate };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - uStart);
    circuitBreaker.recordFailure(candidate.provider.name, err);
    adaptiveRouter.recordOutcome(candidate.model, {
      success: false,
      latencyMs
    });
    throw err;
  }
}

async function handleChatCompletions(req, res, next) {
  const body = req.body;
  if (!body) {
    return res.status(400).send(ERROR_MISSING_MODEL);
  }

  const rawModel = body.model;
  let messages = body.messages;

  if (!isValidModel(rawModel)) {
    return res.status(400).send(ERROR_MISSING_MODEL);
  }
  if (!isValidMessagesArray(messages)) {
    return res.status(400).send(ERROR_MISSING_MESSAGES);
  }

  const messagesLen = messages.length;
  if (messagesLen > config.maxMessagesCount) {
    return res.status(400).send(ERROR_TOO_MANY_MESSAGES);
  }

  for (let i = 0; i < messagesLen; i++) {
    if (!isValidMessage(messages[i])) {
      return res.status(400).send(ERROR_MALFORMED_MESSAGE);
    }
  }

  // IP Rate Limiting
  const clientId = req.ip || 'anonymous';
  if (rateLimiter.isRateLimited(clientId)) {
    res.setHeader('X-RateLimit-Remaining', '0');
    return res.status(429).send(ERROR_RATE_LIMITED);
  }
  const remainingRpm = rateLimiter.getRemaining(clientId);
  if (Number.isFinite(remainingRpm)) {
    res.setHeader('X-RateLimit-Remaining', String(remainingRpm));
  }

  // Guardrails: PII & Sensitive Credential Redaction / Safety
  const guardrailsAction = config.guardrailsAction || guardrails.action || 'redact';
  try {
    const gStart = Date.now();
    const guardrailResult = guardrails.processMessages(messages);
    messages = guardrailResult.messages;
    const guardrailsMs = Math.max(0, Date.now() - gStart);

    updateTraceContexts(req, (ctx) => {
      if (ctx.spans) ctx.spans.guardrails_ms = guardrailsMs;
      if (guardrailResult.violations.length > 0) {
        ctx.guardrailViolated = true;
        ctx.guardrailViolations = [...guardrailResult.violations];
      }
    });

    if (guardrails.enabled || guardrailResult.violations.length > 0) {
      res.setHeader('X-Guardrails-Action', guardrailsAction);
    }
    if (guardrailResult.violations.length > 0) {
      res.setHeader('X-Guardrails-Violated', 'true');
    }
  } catch (err) {
    updateTraceContexts(req, (ctx) => {
      ctx.error = { code: err.code || 'GUARDRAILS_VIOLATION', message: err.message, status: err.status || 400 };
    });
    return res.status(err.status || 400).json({ error: err.message });
  }

  // Adaptive Routing & Alias Resolution
  const routingStrategy = resolveStrategy(req, body);
  const adaptiveEnabled = config.adaptiveRoutingEnabled !== false && req.headers['x-adaptive-routing'] !== 'false';
  const routingResult = adaptiveEnabled
    ? aliasRegistry.resolveAdaptive(
        rawModel,
        messages,
        {
          strategy: routingStrategy,
          tools: body.tools,
          response_format: body.response_format,
          isAvailable: (candidateModel) => {
            const prov = registry.resolveProvider(candidateModel);
            return !circuitBreaker.isOpen(prov.name);
          }
        },
        adaptiveRouter
      )
    : {
        model: aliasRegistry.resolve(rawModel),
        alias: rawModel,
        tier: aliasRegistry.getEntry(rawModel)?.tier || null,
        complexity: null,
        strategy: routingStrategy,
        adaptive: false
      };

  const resolvedModel = routingResult.model;
  if (routingResult.adaptive) {
    if (routingResult.tier) {
      res.setHeader('X-Routing-Tier', routingResult.tier);
    }
    if (routingResult.complexity && typeof routingResult.complexity.score === 'number') {
      res.setHeader('X-Complexity-Score', String(routingResult.complexity.score));
    }
  }

  // Governance: Virtual Key Scopes, RPM/TPM & USD Budget Enforcement
  const estimatedTokens = estimateMessagesTokens(messages);
  const budgetCheck = governanceEngine.checkBudgetAndLimits(req.authContext, {
    model: resolvedModel,
    estimatedTokens
  });
  if (!budgetCheck.allowed) {
    updateTraceContexts(req, (ctx) => {
      ctx.error = {
        code: budgetCheck.code || 'GOVERNANCE_DENIED',
        message: budgetCheck.reason,
        status: budgetCheck.status || 403
      };
    });
    return res.status(budgetCheck.status || 403).json({
      error: {
        message: budgetCheck.reason || 'Request denied by governance policy',
        type: budgetCheck.status === 429 ? 'rate_limit_error' : 'invalid_request_error',
        param: budgetCheck.code === 'model_not_allowed' ? 'model' : null,
        code: budgetCheck.code || 'governance_denied'
      }
    });
  }
  if (budgetCheck.remainingBudgetUsd !== null && budgetCheck.remainingBudgetUsd !== undefined) {
    res.setHeader('X-Budget-Remaining-USD', String(budgetCheck.remainingBudgetUsd));
  }
  if (budgetCheck.softBudgetWarning) {
    res.setHeader('X-Budget-Warning', 'soft_limit_reached');
  }

  // Governance: Agent Runaway Loop Breaker
  const loopClientKey = req.authContext?.keyId || req.headers['x-client-id'] || clientId;
  const loopCheck = governanceEngine.checkRunawayLoop(loopClientKey, {
    model: rawModel,
    messages
  });
  if (loopCheck.blocked) {
    metrics.recordLoopBlocked();
    updateTraceContexts(req, (ctx) => {
      ctx.error = {
        code: 'agent_runaway_loop',
        message: 'Agent runaway loop detected',
        status: 429
      };
    });
    return res.status(429).json({
      error: {
        message: `Agent runaway loop detected (${loopCheck.repeatCount} identical requests in window).`,
        type: 'rate_limit_error',
        param: null,
        code: 'agent_runaway_loop'
      }
    });
  }

  // Attach sanitized requestSnapshot for deterministic incident replay
  const sanitizedSnapshot = flightRecorder.sanitizeRequestSnapshot({
    ...body,
    model: rawModel,
    messages
  });
  updateTraceContexts(req, (ctx) => {
    ctx.requestSnapshot = sanitizedSnapshot;
    ctx.model = rawModel;
    ctx.resolvedModel = resolvedModel;
    ctx.routingStrategy = routingStrategy;
    ctx.routingTier = routingResult.tier;
  });

  // Generate unique completion ID
  if (reqIdCounter >= Number.MAX_SAFE_INTEGER) {
    reqIdCounter = 0;
  }
  const id = reqIdPrefix + (reqIdCounter++);
  const isStream = Boolean(body.stream);
  const promptText = cache.extractPromptText(messages);
  const cacheOptions = buildCacheOptions(body);
  const contextKey = cache.generateContextKey(messages, cacheOptions);

  // Cache Check
  if (config.cache.enabled && !isStream && req.headers['x-cache-bypass'] !== 'true') {
    const cStart = Date.now();
    const cacheKey = cache.generateKey(resolvedModel, messages, cacheOptions);
    const cachedEntry = cache.getWithMeta(cacheKey, promptText, {
      model: resolvedModel,
      contextKey,
      temperature: body.temperature,
      allowSemanticCache: req.headers['x-allow-semantic-cache'] === 'true' || body.temperature === 0
    });

    const cacheLookupMs = Math.max(0, Date.now() - cStart);
    updateTraceContexts(req, (ctx) => {
      if (ctx.spans) ctx.spans.cache_lookup_ms = cacheLookupMs;
    });

    if (cachedEntry) {
      const cacheTier = cachedEntry.type === 'SEMANTIC' ? 'semantic' : 'exact';
      metrics.recordCacheTier(cacheTier);

      const cachedPromptTokens = cachedEntry.value?.usage?.prompt_tokens || 0;
      const cachedCompletionTokens = cachedEntry.value?.usage?.completion_tokens || 0;
      const servedModel = cachedEntry.value?.model || resolvedModel;
      const savedCost = calculateCost(servedModel, cachedPromptTokens, cachedCompletionTokens);
      if (savedCost.totalCost > 0) {
        metrics.recordCostSavings(savedCost.totalCost);
      }

      res.setHeader('X-Cache', 'HIT');
      if (cachedEntry.type === 'SEMANTIC') {
        res.setHeader('X-Cache-Type', 'SEMANTIC');
        res.setHeader('X-Cache-Similarity', String(cachedEntry.similarity));
      }
      res.setHeader('X-Served-By-Model', resolvedModel);
      res.setHeader('X-Token-Cost-USD', '0');

      updateTraceContexts(req, (ctx) => {
        ctx.cached = true;
        ctx.cacheType = cachedEntry.type;
        ctx.cacheSimilarity = cachedEntry.similarity;
        ctx.model = rawModel;
        ctx.resolvedModel = resolvedModel;
        ctx.tokens = {
          prompt_tokens: cachedPromptTokens,
          completion_tokens: cachedCompletionTokens,
          cache_read_tokens: 0,
          total_tokens: cachedEntry.value?.usage?.total_tokens || (cachedPromptTokens + cachedCompletionTokens),
          cost_usd: 0
        };
      });
      return res.status(200).json(cachedEntry.value);
    }

    metrics.recordCacheTier('miss');
    res.setHeader('X-Cache', 'MISS');
  }

  try {
    const rStart = Date.now();
    const candidates = buildCandidateChain(resolvedModel);
    const primaryCandidate = candidates[0];
    let targetModel = primaryCandidate.model;
    let provider = primaryCandidate.provider;
    let fallbackApplied = primaryCandidate.isFallback;

    const routingMs = Math.max(0, Date.now() - rStart);
    updateTraceContexts(req, (ctx) => {
      if (ctx.spans) ctx.spans.routing_ms = routingMs;
      ctx.model = rawModel;
      ctx.resolvedModel = targetModel;
      ctx.provider = provider.name;
      ctx.fallbackApplied = fallbackApplied;
    });

    if (isStream) {
      const abortController = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on('close', onResClose);
      req.on('aborted', () => abortController.abort());

      let sseInitialized = false;
      let lastStreamErr = null;
      let streamedModel = targetModel;
      let streamedProvider = provider;
      let streamedFallback = fallbackApplied;
      let streamedText = '';
      let streamUsage = null;
      let sseLineBuffer = '';
      let streamStart = Date.now();
      let ttftMs = 0;

      const streamGuard = guardrails.enabled
        ? guardrails.createStreamGuardrail({ action: guardrailsAction })
        : null;

      const parseSseForTelemetry = (rawChunk) => {
        if (typeof rawChunk !== 'string') return;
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
            if (parsed.usage) {
              streamUsage = parsed.usage;
            }
            const deltaText = parsed.choices?.[0]?.delta?.content;
            if (typeof deltaText === 'string' && deltaText.length > 0) {
              streamedText += deltaText;
            }
          } catch {
            // Ignore non-JSON SSE lines
          }
        }
      };

      const syncStreamViolations = () => {
        if (!streamGuard || streamGuard.violations.length === 0) return;
        updateTraceContexts(req, (ctx) => {
          ctx.guardrailViolated = true;
          ctx.guardrailViolations = [
            ...new Set([...(ctx.guardrailViolations || []), ...streamGuard.violations])
          ];
        });
        setHeaderIfOpen(res, 'X-Guardrails-Violated', 'true');
        setHeaderIfOpen(res, 'X-Guardrails-Action', guardrailsAction);
      };

      let streamCompleted = false;

      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        const candFallback = cand.isFallback || i > 0;
        streamStart = Date.now();
        let firstChunkReceived = false;

        try {
          await cand.provider.stream(
            { ...body, model: cand.model, messages, id },
            (chunk) => {
              let processedChunk = chunk;
              if (streamGuard) {
                processedChunk = streamGuard(chunk);
                syncStreamViolations();
              }

              if (!sseInitialized) {
                setHeaderIfOpen(res, 'X-Served-By-Model', cand.model);
                if (candFallback) {
                  setHeaderIfOpen(res, 'X-Fallback-Applied', 'true');
                }
                initSSE(res);
                sseInitialized = true;
              }

              if (!firstChunkReceived) {
                firstChunkReceived = true;
                ttftMs = Math.max(0, Date.now() - streamStart);
                updateTraceContexts(req, (ctx) => {
                  if (ctx.spans) ctx.spans.ttft_ms = ttftMs;
                });
              }

              parseSseForTelemetry(processedChunk);
              sendSSEChunk(res, processedChunk);
            },
            {
              signal: abortController.signal,
              stallTimeoutMs: config.streamTimeoutMs
            }
          );

          if (!sseInitialized) {
            setHeaderIfOpen(res, 'X-Served-By-Model', cand.model);
            if (candFallback) {
              setHeaderIfOpen(res, 'X-Fallback-Applied', 'true');
            }
            initSSE(res);
            sseInitialized = true;
          }

          if (streamGuard && typeof streamGuard.flush === 'function') {
            const flushed = streamGuard.flush();
            syncStreamViolations();
            if (flushed) {
              parseSseForTelemetry(flushed);
              sendSSEChunk(res, flushed);
            }
          }

          streamedModel = cand.model;
          streamedProvider = cand.provider;
          streamedFallback = candFallback;
          streamCompleted = true;
          circuitBreaker.recordSuccess(cand.provider.name);
          break;
        } catch (streamErr) {
          lastStreamErr = streamErr;
          const failLatencyMs = Math.max(0, Date.now() - streamStart);
          circuitBreaker.recordFailure(cand.provider.name, streamErr);
          adaptiveRouter.recordOutcome(cand.model, {
            success: false,
            latencyMs: failLatencyMs
          });

          if (sseInitialized || res.headersSent) {
            updateTraceContexts(req, (ctx) => {
              ctx.resolvedModel = cand.model;
              ctx.provider = cand.provider.name;
              ctx.fallbackApplied = candFallback;
              ctx.error = {
                code: streamErr.code || 'STREAM_ERROR',
                message: streamErr.message,
                status: streamErr.status || 500
              };
            });
            sendSSEChunk(
              res,
              `data: ${JSON.stringify({ error: { message: streamErr.message || 'Stream error', code: streamErr.code || 'stream_error' } })}\n\n`
            );
            sendSSEDone(res);
            return;
          }
          // Pre-connect error: seamlessly fall back to next candidate
        }
      }

      if (!streamCompleted) {
        const errToReport = lastStreamErr || new Error('All upstream streaming candidates failed');
        updateTraceContexts(req, (ctx) => {
          ctx.error = {
            code: errToReport.code || 'STREAM_ERROR',
            message: errToReport.message,
            status: errToReport.status || 500
          };
        });
        if (!sseInitialized && !res.headersSent) {
          initSSE(res);
        }
        sendSSEChunk(
          res,
          `data: ${JSON.stringify({ error: { message: errToReport.message || 'Stream error', code: errToReport.code || 'stream_error' } })}\n\n`
        );
        sendSSEDone(res);
        return;
      }

      const upstreamMs = Math.max(0, Date.now() - streamStart);
      const promptTokens = streamUsage?.prompt_tokens ?? estimatedTokens;
      const completionTokens = streamUsage?.completion_tokens ?? estimateTextTokens(streamedText);
      const cachedPromptTokens = streamUsage?.prompt_tokens_details?.cached_tokens || 0;
      const costInfo = calculateCost(streamedModel, promptTokens, completionTokens, cachedPromptTokens);

      metrics.recordTokens(promptTokens, completionTokens, costInfo.totalCost);
      governanceEngine.reconcileUsage(req.authContext, {
        tokens: promptTokens + completionTokens,
        costUsd: costInfo.totalCost
      });
      adaptiveRouter.recordOutcome(streamedModel, {
        success: true,
        latencyMs: upstreamMs,
        ttftMs,
        costUsd: costInfo.totalCost
      });

      updateTraceContexts(req, (ctx) => {
        ctx.resolvedModel = streamedModel;
        ctx.provider = streamedProvider.name;
        ctx.fallbackApplied = streamedFallback;
        ctx.responsePreview = streamedText;
        if (ctx.spans) {
          ctx.spans.upstream_ms = upstreamMs;
          if (!ctx.spans.ttft_ms) ctx.spans.ttft_ms = ttftMs;
        }
        ctx.tokens = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          cache_read_tokens: cachedPromptTokens,
          total_tokens: promptTokens + completionTokens,
          cost_usd: costInfo.totalCost
        };
      });

      sendSSEDone(res);
      return;
    }

    // Non-streaming execution with Hedging, Retries & Sequential Fallback Chain
    let responseData = null;
    let upstreamMs = 0;
    let executionSuccess = false;
    let lastError = null;
    let cascadeApplied = false;

    const hedgeRequested = Boolean(config.hedgeEnabled || req.headers['x-hedge-enabled'] === 'true');
    let startIndex = 0;

    if (hedgeRequested && candidates.length >= 2) {
      const primaryCand = candidates[0];
      const hedgeCand = candidates[1];
      startIndex = 2;

      try {
        const hedgeOut = await adaptiveRouter.executeHedged(
          (hedgeSignal) => executeCompletionCandidate(primaryCand, body, messages, id, hedgeSignal),
          (hedgeSignal) => executeCompletionCandidate(hedgeCand, body, messages, id, hedgeSignal),
          {
            model: primaryCand.model,
            hedgeDelayMs: config.hedgeDelayMs,
            hedgeBudgetRatio: config.hedgeBudgetRatio
          }
        );

        responseData = hedgeOut.result.responseData;
        upstreamMs = hedgeOut.result.latencyMs;
        const winnerCand = hedgeOut.result.candidate;
        targetModel = winnerCand.model;
        provider = winnerCand.provider;
        fallbackApplied = winnerCand.isFallback || hedgeOut.winner === 'hedge';
        executionSuccess = true;

        if (hedgeOut.hedged) {
          res.setHeader('X-Hedged', 'true');
          res.setHeader('X-Hedge-Winner', hedgeOut.winner);
          metrics.recordHedge(hedgeOut.winner === 'hedge');
          updateTraceContexts(req, (ctx) => {
            ctx.hedged = true;
          });
        }
      } catch (hedgeErr) {
        lastError = hedgeErr;
      }
    }

    if (!executionSuccess) {
      for (let i = startIndex; i < candidates.length; i++) {
        const cand = candidates[i];
        try {
          const execRes = await executeCompletionCandidate(cand, body, messages, id);
          responseData = execRes.responseData;
          upstreamMs = execRes.latencyMs;
          targetModel = cand.model;
          provider = cand.provider;
          fallbackApplied = cand.isFallback || i > 0;
          executionSuccess = true;
          break;
        } catch (err) {
          lastError = err;
        }
      }
    }

    if (!executionSuccess) {
      const errToThrow = lastError || new Error('All upstream completion candidates failed');
      updateTraceContexts(req, (ctx) => {
        ctx.error = {
          code: errToThrow.code || 'UPSTREAM_ERROR',
          message: errToThrow.message,
          status: errToThrow.status || 500
        };
      });
      throw errToThrow;
    }

    // Structured Output Enforcement & Smart-Tier Cascade
    if (body.response_format && responseData && Array.isArray(responseData.choices) && responseData.choices[0]?.message) {
      const initialContent = responseData.choices[0].message.content;
      if (typeof initialContent === 'string') {
        const enforced = enforceStructuredOutput(initialContent, body.response_format);
        if (enforced.valid && enforced.repaired) {
          responseData.choices[0].message.content = enforced.text;
        } else if ((!enforced.valid || enforced.refusal) && config.cascadeEnabled) {
          const wasFastTier =
            routingResult.tier === 'fast' ||
            inferModelTier(targetModel) === 'fast' ||
            aliasRegistry.getEntry(rawModel)?.tier === 'fast';
          const cascadeTargets = buildCascadeTargets(targetModel);

          if ((wasFastTier || cascadeTargets.length > 0) && cascadeTargets.length > 0) {
            for (const cascadeCand of cascadeTargets) {
              try {
                const cascadeRes = await executeCompletionCandidate(cascadeCand, body, messages, id);
                responseData = cascadeRes.responseData;
                upstreamMs += cascadeRes.latencyMs;
                targetModel = cascadeCand.model;
                provider = cascadeCand.provider;
                cascadeApplied = true;
                metrics.recordCascade();
                res.setHeader('X-Cascade-Applied', 'true');

                const escalatedContent = responseData?.choices?.[0]?.message?.content;
                if (typeof escalatedContent === 'string') {
                  const reEnforced = enforceStructuredOutput(escalatedContent, body.response_format);
                  if (reEnforced.valid && reEnforced.repaired) {
                    responseData.choices[0].message.content = reEnforced.text;
                  }
                }
                break;
              } catch {
                // Try next cascade candidate
              }
            }
          }
        }
      }
    }

    // Guardrails DLP on model response
    if (guardrails.enabled && responseData && Array.isArray(responseData.choices)) {
      for (const choice of responseData.choices) {
        if (choice?.message && typeof choice.message.content === 'string') {
          const scan = guardrails.scanText(choice.message.content);
          if (scan.violations.length > 0) {
            choice.message.content = scan.text;
            updateTraceContexts(req, (ctx) => {
              ctx.guardrailViolated = true;
              ctx.guardrailViolations = [
                ...new Set([...(ctx.guardrailViolations || []), ...scan.violations])
              ];
            });
            res.setHeader('X-Guardrails-Violated', 'true');
            res.setHeader('X-Guardrails-Action', guardrailsAction);
          }
        }
      }
    }

    const actualServedModel = targetModel;

    // Preserve requested model name in response if alias was used without fallback/cascade
    if (rawModel !== actualServedModel && !fallbackApplied && !cascadeApplied) {
      responseData.model = rawModel;
    }

    // Record tokens, compute cost & reconcile governance budget
    const promptTokens = responseData.usage?.prompt_tokens || 0;
    const completionTokens = responseData.usage?.completion_tokens || 0;
    const cachedPromptTokens = responseData.usage?.prompt_tokens_details?.cached_tokens || 0;
    const costInfo = calculateCost(actualServedModel, promptTokens, completionTokens, cachedPromptTokens);

    if (responseData.usage) {
      metrics.recordTokens(promptTokens, completionTokens, costInfo.totalCost);
    }
    governanceEngine.reconcileUsage(req.authContext, {
      tokens: promptTokens + completionTokens,
      costUsd: costInfo.totalCost
    });

    const previewContent = responseData?.choices?.[0]?.message?.content;
    updateTraceContexts(req, (ctx) => {
      ctx.resolvedModel = actualServedModel;
      ctx.provider = provider.name;
      ctx.fallbackApplied = fallbackApplied;
      ctx.cascadeApplied = cascadeApplied;
      if (ctx.spans) ctx.spans.upstream_ms = upstreamMs;
      if (typeof previewContent === 'string') {
        ctx.responsePreview = previewContent;
      }
      ctx.tokens = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        cache_read_tokens: cachedPromptTokens,
        total_tokens: promptTokens + completionTokens,
        cost_usd: costInfo.totalCost
      };
    });

    // Headers
    res.setHeader('X-Served-By-Model', actualServedModel);
    res.setHeader('X-Token-Cost-USD', String(costInfo.totalCost));
    if (fallbackApplied) {
      res.setHeader('X-Fallback-Applied', 'true');
    }

    // Store in Cache under actualServedModel if enabled
    if (config.cache.enabled) {
      const cacheKey = cache.generateKey(actualServedModel, messages, cacheOptions);
      cache.set(cacheKey, responseData, undefined, promptText, actualServedModel, contextKey);
    }

    res.status(200).json(responseData);
  } catch (err) {
    updateTraceContexts(req, (ctx) => {
      if (!ctx.error) {
        ctx.error = { code: err.code || 'COMPLETION_ERROR', message: err.message, status: err.status || 500 };
      }
    });
    next(err);
  }
}

module.exports = {
  handleChatCompletions,
  isValidModel,
  isValidMessagesArray,
  isValidMessage,
  cache,
  rateLimiter
};
