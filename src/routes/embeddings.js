// OpenAI-Compatible Embeddings Route with Caching, Governance & Flight Tracing
const crypto = require('crypto');
const config = require('../config');
const embeddingsEngine = require('../providers/embeddings');
const metrics = require('../middleware/metrics');
const { governanceEngine } = require('../engine/governance');
const { calculateCost } = require('../engine/cost');
const { estimateTextTokens } = require('../engine/tokenizer');
const { cache } = require('./completions');

function buildEmbeddingCacheKey(model, input, dimensions) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ model, input, dimensions: dimensions ?? null }))
    .digest('hex');
}

async function handleEmbeddings(req, res, next) {
  const body = req.body;
  if (!body || (!body.input && body.input !== '')) {
    return res.status(400).json({
      error: {
        message: "Missing required parameter 'input'.",
        type: 'invalid_request_error',
        param: 'input',
        code: 'missing_required_parameter'
      }
    });
  }

  if (body.dimensions !== undefined && (!Number.isInteger(body.dimensions) || body.dimensions > 10000 || body.dimensions < 1)) {
    return res.status(400).json({
      error: {
        message: "Invalid 'dimensions'. Must be an integer between 1 and 10000.",
        type: 'invalid_request_error',
        param: 'dimensions',
        code: 'invalid_parameter'
      }
    });
  }

  const model = typeof body.model === 'string' && body.model.trim() !== ''
    ? body.model.trim()
    : 'text-embedding-3-small';

  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  let estimatedTokens = 0;
  for (const item of inputs) {
    estimatedTokens += estimateTextTokens(typeof item === 'string' ? item : JSON.stringify(item));
  }

  const traceCtx = req.flightContext || req.traceContext || null;
  if (traceCtx) {
    traceCtx.model = model;
    traceCtx.resolvedModel = model;
    traceCtx.operation = 'embeddings';
  }

  const budgetCheck = governanceEngine.checkBudgetAndLimits(req.authContext, {
    model,
    estimatedTokens
  });
  if (!budgetCheck.allowed) {
    if (traceCtx) {
      traceCtx.error = {
        code: budgetCheck.code || 'GOVERNANCE_DENIED',
        message: budgetCheck.reason,
        status: budgetCheck.status || 403
      };
    }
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

  const cacheEnabled = config.cache.enabled && req.headers['x-cache-bypass'] !== 'true';
  const embCacheKey = cacheEnabled ? buildEmbeddingCacheKey(model, body.input, body.dimensions) : null;

  if (cacheEnabled && embCacheKey) {
    const cStart = Date.now();
    const cached = cache.getEmbedding(embCacheKey);
    if (traceCtx) {
      traceCtx.spans.cache_lookup_ms = Math.max(0, Date.now() - cStart);
    }
    if (cached) {
      metrics.recordCacheTier('exact');
      const cachedTokens = cached.usage?.prompt_tokens || estimatedTokens;
      const saved = calculateCost(model, cachedTokens, 0);
      if (saved.totalCost > 0) {
        metrics.recordCostSavings(saved.totalCost);
      }
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Token-Cost-USD', '0');
      if (traceCtx) {
        traceCtx.cached = true;
        traceCtx.cacheType = 'EXACT';
        traceCtx.provider = 'cache';
        traceCtx.tokens = {
          prompt_tokens: cachedTokens,
          completion_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: cachedTokens,
          cost_usd: 0
        };
      }
      return res.status(200).json(cached);
    }
    metrics.recordCacheTier('miss');
    res.setHeader('X-Cache', 'MISS');
  }

  try {
    const uStart = Date.now();
    const result = await embeddingsEngine.createEmbeddings({
      model,
      input: body.input,
      dimensions: body.dimensions
    });
    const upstreamMs = Math.max(0, Date.now() - uStart);

    const promptTokens = result.usage?.prompt_tokens || estimatedTokens;
    const costInfo = calculateCost(model, promptTokens, 0);

    if (result.usage?.prompt_tokens) {
      metrics.recordTokens(result.usage.prompt_tokens, 0, costInfo.totalCost);
    } else if (promptTokens > 0 && costInfo.totalCost > 0) {
      metrics.recordTokens(promptTokens, 0, costInfo.totalCost);
    }

    governanceEngine.reconcileUsage(req.authContext, {
      tokens: promptTokens,
      costUsd: costInfo.totalCost
    });

    res.setHeader('X-Token-Cost-USD', String(costInfo.totalCost));

    if (traceCtx) {
      traceCtx.provider = 'embeddings';
      traceCtx.spans.upstream_ms = upstreamMs;
      traceCtx.tokens = {
        prompt_tokens: promptTokens,
        completion_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: promptTokens,
        cost_usd: costInfo.totalCost
      };
    }

    if (cacheEnabled && embCacheKey) {
      cache.setEmbedding(embCacheKey, result);
    }

    res.status(200).json(result);
  } catch (err) {
    if (traceCtx && !traceCtx.error) {
      traceCtx.error = { code: err.code || 'EMBEDDINGS_ERROR', message: err.message, status: err.status || 500 };
    }
    next(err);
  }
}

module.exports = {
  handleEmbeddings
};
