// Token Valuation & Financial Cost Accounting

const MODEL_PRICING = {
  // Anthropic (2025/2026 & legacy)
  'claude-opus-4-20250514': { promptPerMillion: 15.0, completionPerMillion: 75.0, cachedPromptPerMillion: 1.5, cacheWritePerMillion: 18.75 },
  'claude-opus-4': { promptPerMillion: 15.0, completionPerMillion: 75.0, cachedPromptPerMillion: 1.5, cacheWritePerMillion: 18.75 },
  'claude-sonnet-4-20250514': { promptPerMillion: 3.0, completionPerMillion: 15.0, cachedPromptPerMillion: 0.3, cacheWritePerMillion: 3.75 },
  'claude-sonnet-4': { promptPerMillion: 3.0, completionPerMillion: 15.0, cachedPromptPerMillion: 0.3, cacheWritePerMillion: 3.75 },
  'claude-3-7-sonnet-20250219': { promptPerMillion: 3.0, completionPerMillion: 15.0, cachedPromptPerMillion: 0.3, cacheWritePerMillion: 3.75 },
  'claude-3-7-sonnet': { promptPerMillion: 3.0, completionPerMillion: 15.0, cachedPromptPerMillion: 0.3, cacheWritePerMillion: 3.75 },
  'claude-haiku-4-5': { promptPerMillion: 0.8, completionPerMillion: 4.0, cachedPromptPerMillion: 0.08, cacheWritePerMillion: 1.0 },
  'claude-3-5-sonnet-20241022': { promptPerMillion: 3.0, completionPerMillion: 15.0, cachedPromptPerMillion: 0.3, cacheWritePerMillion: 3.75 },
  'claude-3-5-haiku-20241022': { promptPerMillion: 0.8, completionPerMillion: 4.0, cachedPromptPerMillion: 0.08, cacheWritePerMillion: 1.0 },
  'claude-3-opus-20240229': { promptPerMillion: 15.0, completionPerMillion: 75.0, cachedPromptPerMillion: 1.5, cacheWritePerMillion: 18.75 },
  'claude-3-sonnet-20240229': { promptPerMillion: 3.0, completionPerMillion: 15.0, cachedPromptPerMillion: 0.3, cacheWritePerMillion: 3.75 },
  'claude-3-haiku-20240307': { promptPerMillion: 0.25, completionPerMillion: 1.25, cachedPromptPerMillion: 0.03, cacheWritePerMillion: 0.3 },

  // OpenAI (2025/2026 & legacy)
  'gpt-4.1-mini': { promptPerMillion: 0.4, completionPerMillion: 1.6, cachedPromptPerMillion: 0.1 },
  'gpt-4.1-nano': { promptPerMillion: 0.1, completionPerMillion: 0.4, cachedPromptPerMillion: 0.025 },
  'gpt-4.1': { promptPerMillion: 2.0, completionPerMillion: 8.0, cachedPromptPerMillion: 0.5 },
  'o4-mini': { promptPerMillion: 1.1, completionPerMillion: 4.4, cachedPromptPerMillion: 0.275 },
  'o3-mini': { promptPerMillion: 1.1, completionPerMillion: 4.4, cachedPromptPerMillion: 0.55 },
  'o3': { promptPerMillion: 2.0, completionPerMillion: 8.0, cachedPromptPerMillion: 0.5 },
  'gpt-4o-mini': { promptPerMillion: 0.15, completionPerMillion: 0.6, cachedPromptPerMillion: 0.075 },
  'gpt-4o': { promptPerMillion: 2.5, completionPerMillion: 10.0, cachedPromptPerMillion: 1.25 },
  'gpt-4-turbo': { promptPerMillion: 10.0, completionPerMillion: 30.0, cachedPromptPerMillion: 5.0 },
  'gpt-4': { promptPerMillion: 30.0, completionPerMillion: 60.0 },
  'gpt-3.5-turbo': { promptPerMillion: 0.5, completionPerMillion: 1.5 },
  'o1-preview': { promptPerMillion: 15.0, completionPerMillion: 60.0, cachedPromptPerMillion: 7.5 },
  'o1-mini': { promptPerMillion: 3.0, completionPerMillion: 12.0, cachedPromptPerMillion: 1.5 },

  // Google Gemini (2025/2026 & legacy)
  'gemini-2.5-pro': { promptPerMillion: 1.25, completionPerMillion: 10.0, cachedPromptPerMillion: 0.3125 },
  'gemini-2.5-flash': { promptPerMillion: 0.15, completionPerMillion: 0.6, cachedPromptPerMillion: 0.0375 },
  'gemini-2.0-flash-exp': { promptPerMillion: 0.1, completionPerMillion: 0.4, cachedPromptPerMillion: 0.025 },
  'gemini-2.0-flash': { promptPerMillion: 0.1, completionPerMillion: 0.4, cachedPromptPerMillion: 0.025 },
  'gemini-1.5-pro': { promptPerMillion: 3.5, completionPerMillion: 10.5, cachedPromptPerMillion: 0.875 },
  'gemini-1.5-flash': { promptPerMillion: 0.075, completionPerMillion: 0.3, cachedPromptPerMillion: 0.01875 },

  // DeepSeek
  'deepseek-reasoner': { promptPerMillion: 0.55, completionPerMillion: 2.19, cachedPromptPerMillion: 0.14 },
  'deepseek-r1': { promptPerMillion: 0.55, completionPerMillion: 2.19, cachedPromptPerMillion: 0.14 },
  'deepseek-chat': { promptPerMillion: 0.27, completionPerMillion: 1.1, cachedPromptPerMillion: 0.07 },

  // xAI / Grok
  'grok-3-mini': { promptPerMillion: 0.3, completionPerMillion: 0.5, cachedPromptPerMillion: 0.075 },
  'grok-3': { promptPerMillion: 3.0, completionPerMillion: 15.0, cachedPromptPerMillion: 0.75 },

  // Perplexity
  'sonar-pro': { promptPerMillion: 3.0, completionPerMillion: 15.0 },
  'sonar': { promptPerMillion: 1.0, completionPerMillion: 1.0 },

  // Groq / Llama
  'llama-3.3-70b-versatile': { promptPerMillion: 0.59, completionPerMillion: 0.79 },
  'llama-3.1-8b-instant': { promptPerMillion: 0.05, completionPerMillion: 0.08 },

  // Mistral
  'mistral-large-latest': { promptPerMillion: 2.0, completionPerMillion: 6.0 },
  'codestral-latest': { promptPerMillion: 0.3, completionPerMillion: 0.9 },

  // Default fallback
  'default': { promptPerMillion: 1.5, completionPerMillion: 4.5, cachedPromptPerMillion: 0.375 }
};

// Pre-sort keys longest-first so 'gpt-4.1-mini' matches before 'gpt-4.1' or 'gpt-4'
const SORTED_PRICING_KEYS = Object.keys(MODEL_PRICING)
  .filter((k) => k !== 'default')
  .sort((a, b) => b.length - a.length);

function getModelPricing(modelName) {
  if (!modelName || typeof modelName !== 'string') return MODEL_PRICING.default;
  const lower = modelName.trim().toLowerCase();
  const stripped = lower.includes('/') ? lower.slice(lower.indexOf('/') + 1) : lower;

  if (lower !== 'default' && Object.prototype.hasOwnProperty.call(MODEL_PRICING, lower)) {
    return MODEL_PRICING[lower];
  }
  if (stripped !== 'default' && Object.prototype.hasOwnProperty.call(MODEL_PRICING, stripped)) {
    return MODEL_PRICING[stripped];
  }

  for (const key of SORTED_PRICING_KEYS) {
    if (stripped.includes(key) || lower.includes(key)) {
      return MODEL_PRICING[key];
    }
  }

  return MODEL_PRICING.default;
}

function calculateCost(model, promptTokens = 0, completionTokens = 0, options = {}) {
  const pricing = getModelPricing(model);

  let rawPrompt = promptTokens;
  let rawCompletion = completionTokens;
  let opts = options;

  // Support passing a usage object directly as the 2nd argument
  if (promptTokens && typeof promptTokens === 'object') {
    const usage = promptTokens;
    rawPrompt = usage.prompt_tokens ?? usage.input_tokens ?? 0;
    rawCompletion = usage.completion_tokens ?? usage.output_tokens ?? 0;
    opts = {
      ...(typeof completionTokens === 'object' && completionTokens ? completionTokens : {}),
      cachedTokens:
        usage.prompt_tokens_details?.cached_tokens ??
        usage.cached_tokens ??
        usage.cache_read_input_tokens ??
        0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      // Anthropic input_tokens excludes cache_read_input_tokens
      cachedIncluded: usage.input_tokens !== undefined && usage.prompt_tokens === undefined ? false : undefined
    };
  } else if (typeof options === 'number') {
    opts = { cachedTokens: options };
  } else if (!options || typeof options !== 'object') {
    opts = {};
  }

  const safePrompt = Math.max(0, Number(rawPrompt) || 0);
  const safeCompletion = Math.max(0, Number(rawCompletion) || 0);
  const requestedCached = Math.max(
    0,
    Number(
      opts.cachedTokens ??
      opts.cached_tokens ??
      opts.cacheReadTokens ??
      opts.cache_read_input_tokens ??
      0
    ) || 0
  );
  const cacheWriteTokens = Math.max(
    0,
    Number(opts.cacheWriteTokens ?? opts.cache_creation_input_tokens ?? 0) || 0
  );

  const cachedIncluded = opts.cachedIncluded !== false;
  const effectiveCached = cachedIncluded ? Math.min(requestedCached, safePrompt) : requestedCached;
  const uncachedPrompt = cachedIncluded ? Math.max(0, safePrompt - effectiveCached) : safePrompt;

  const cachedRate = pricing.cachedPromptPerMillion !== undefined
    ? pricing.cachedPromptPerMillion
    : pricing.promptPerMillion * (1 - (pricing.cacheDiscount ?? 0.75));
  const writeRate = pricing.cacheWritePerMillion !== undefined
    ? pricing.cacheWritePerMillion
    : pricing.promptPerMillion * 1.25;

  const uncachedPromptCost = (uncachedPrompt / 1_000_000) * pricing.promptPerMillion;
  const cachedPromptCost = (effectiveCached / 1_000_000) * cachedRate;
  const cacheWriteCost = (cacheWriteTokens / 1_000_000) * writeRate;
  const promptCost = uncachedPromptCost + cachedPromptCost + cacheWriteCost;
  const completionCost = (safeCompletion / 1_000_000) * pricing.completionPerMillion;
  const totalCost = promptCost + completionCost;
  const cacheSavings = (effectiveCached / 1_000_000) * Math.max(0, pricing.promptPerMillion - cachedRate);

  return {
    promptCost: Number(promptCost.toFixed(6)),
    cachedPromptCost: Number(cachedPromptCost.toFixed(6)),
    completionCost: Number(completionCost.toFixed(6)),
    totalCost: Number(totalCost.toFixed(6)),
    cacheSavings: Number(cacheSavings.toFixed(6)),
    cachedTokens: effectiveCached,
    formattedCost: formatCost(totalCost)
  };
}

function formatCost(amount) {
  if (amount === 0) return '$0.00';
  if (amount < 0.001) return `$${amount.toFixed(5)}`;
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(3)}`;
}

module.exports = {
  MODEL_PRICING,
  getModelPricing,
  calculateCost,
  formatCost
};
