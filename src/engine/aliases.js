// Virtual Models and Semantic Model Aliasing Engine

const DEFAULT_ALIASES = {
  // Backward-compatible core virtual aliases
  'fast': { target: 'gpt-4o-mini', tier: 'fast', description: 'Ultra-low latency, cost-effective model' },
  'smart': { target: 'claude-3-5-sonnet-20241022', tier: 'smart', description: 'Highest intelligence & complex reasoning' },
  'reasoning': { target: 'deepseek-reasoner', tier: 'reasoning', description: 'Specialized deep multi-step thinking' },
  'code': { target: 'claude-3-5-sonnet-20241022', tier: 'smart', description: 'Optimized for software development & code generation' },
  'vision': { target: 'gpt-4o', tier: 'smart', description: 'High-fidelity multimodal vision & document understanding' },

  // Adaptive routing virtual alias
  'auto': { target: 'gpt-4.1-mini', tier: 'adaptive', description: 'Adaptive complexity & Thompson-sampling intelligent router' },

  // Modern 2025/2026 virtual aliases
  'fast-next': { target: 'gpt-4.1-mini', tier: 'fast', description: 'Next-gen low-latency model (GPT-4.1 mini)' },
  'flash': { target: 'gemini-2.5-flash', tier: 'fast', description: 'Ultra-fast Gemini 2.5 Flash model' },
  'smart-4': { target: 'claude-sonnet-4', tier: 'smart', description: 'Claude Sonnet 4 flagship intelligence' },
  'frontier': { target: 'gpt-4.1', tier: 'smart', description: 'Frontier general-purpose model (GPT-4.1)' },
  'reasoner-r1': { target: 'deepseek-r1', tier: 'reasoning', description: 'DeepSeek R1 multi-step reasoning model' },
  'deep-think': { target: 'o3', tier: 'reasoning', description: 'OpenAI o3 frontier reasoning model' }
};

const TIER_CANDIDATES = {
  fast: ['gpt-4o-mini', 'gpt-4.1-mini', 'gemini-2.5-flash', 'claude-3-5-haiku-20241022', 'deepseek-chat'],
  smart: ['claude-sonnet-4', 'gpt-4.1', 'gemini-2.5-pro', 'claude-3-5-sonnet-20241022', 'gpt-4o'],
  reasoning: ['o3', 'deepseek-r1', 'deepseek-reasoner', 'claude-opus-4', 'gemini-2.5-pro']
};

class ModelAliasRegistry {
  constructor(initialAliases = {}) {
    this.aliases = new Map();

    for (const [k, v] of Object.entries(DEFAULT_ALIASES)) {
      this.aliases.set(k.toLowerCase(), { ...v });
    }

    if (initialAliases && typeof initialAliases === 'object') {
      for (const [k, v] of Object.entries(initialAliases)) {
        const target = typeof v === 'string' ? v : v.target;
        const description = typeof v === 'object' ? v.description : `Alias for ${target}`;
        const tier = typeof v === 'object' && v.tier ? v.tier : 'custom';
        this.aliases.set(k.toLowerCase(), { target, tier, description });
      }
    }
  }

  resolve(modelName) {
    if (!modelName || typeof modelName !== 'string') return modelName;
    const lower = modelName.trim().toLowerCase();
    const entry = this.aliases.get(lower);
    if (entry) {
      return entry.target;
    }
    return modelName;
  }

  getEntry(modelName) {
    if (!modelName || typeof modelName !== 'string') return null;
    return this.aliases.get(modelName.trim().toLowerCase()) || null;
  }

  isAlias(modelName) {
    if (!modelName || typeof modelName !== 'string') return false;
    return this.aliases.has(modelName.trim().toLowerCase());
  }

  isAdaptiveAlias(modelName) {
    const entry = this.getEntry(modelName);
    return Boolean(entry && entry.tier === 'adaptive');
  }

  register(alias, target, description = '', tier = 'custom') {
    this.aliases.set(alias.toLowerCase(), {
      target,
      tier,
      description: description || `Alias for ${target}`
    });
  }

  getAllAliases() {
    const result = {};
    for (const [alias, data] of this.aliases.entries()) {
      result[alias] = data.target;
    }
    return result;
  }

  getAll() {
    const result = [];
    for (const [alias, data] of this.aliases.entries()) {
      result.push({
        id: alias,
        object: 'model',
        created: 1735689600,
        owned_by: 'one-api:alias',
        target_model: data.target,
        tier: data.tier || 'custom',
        description: data.description,
        is_alias: true
      });
    }
    return result;
  }

  list() {
    return this.getAll();
  }

  resolveAdaptive(model, messages = [], options = {}, routerInstance = null) {
    return resolveAdaptiveWithRegistry(this, model, messages, options, routerInstance);
  }
}

function resolveAdaptiveWithRegistry(registry, model, messages = [], options = {}, routerInstance = null) {
  const rawModel = typeof model === 'string' ? model.trim() : model;
  const entry = registry.getEntry(rawModel);
  const shouldAdapt = Boolean(
    (entry && entry.tier === 'adaptive') ||
    options?.adaptive === true
  );

  if (!shouldAdapt) {
    const resolved = registry.resolve(rawModel);
    return {
      model: resolved,
      alias: rawModel,
      tier: entry?.tier || null,
      complexity: null,
      strategy: options?.strategy || 'balanced',
      adaptive: false
    };
  }

  const router = routerInstance || require('./adaptive-router').adaptiveRouter;
  const strategy = options?.strategy || 'balanced';
  const complexity = router.scoreComplexity(messages, options);
  const tierCandidatesMap = options?.tierCandidates || TIER_CANDIDATES;
  const candidates = Array.isArray(options?.candidates) && options.candidates.length > 0
    ? options.candidates
    : (tierCandidatesMap[complexity.tier] || TIER_CANDIDATES.smart);

  const selected = router.selectCandidate(candidates, {
    strategy,
    complexity,
    exclude: options?.exclude,
    isAvailable: options?.isAvailable
  });

  const targetModel = selected?.model || entry?.target || 'gpt-4.1-mini';
  return {
    model: targetModel,
    alias: rawModel,
    tier: complexity.tier,
    complexity,
    strategy,
    score: selected?.score ?? null,
    adaptive: true
  };
}

// Load from environment if provided
let envAliases = {};
try {
  if (process.env.MODEL_ALIASES) {
    envAliases = JSON.parse(process.env.MODEL_ALIASES);
  }
} catch {
  // Ignore invalid JSON in env
}

const aliasRegistry = new ModelAliasRegistry(envAliases);

function resolveAdaptive(model, messages = [], options = {}, adaptiveRouter = null) {
  return resolveAdaptiveWithRegistry(aliasRegistry, model, messages, options, adaptiveRouter);
}

// Preserve singleton as default export while exposing named exports for destructuring
aliasRegistry.ModelAliasRegistry = ModelAliasRegistry;
aliasRegistry.aliasRegistry = aliasRegistry;
aliasRegistry.DEFAULT_ALIASES = DEFAULT_ALIASES;
aliasRegistry.TIER_CANDIDATES = TIER_CANDIDATES;
aliasRegistry.resolveAdaptive = resolveAdaptive;

module.exports = aliasRegistry;
