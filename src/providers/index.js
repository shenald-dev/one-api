// Unified Provider Registry and Intelligent Router
const config = require('../config');
const OpenAIProvider = require('./openai');
const AnthropicProvider = require('./anthropic');
const GeminiProvider = require('./gemini');
const OllamaProvider = require('./ollama');
const MockProvider = require('./mock');
const aliasRegistry = require('../engine/aliases');
const resilience = require('../engine/resilience');

const { circuitBreaker } = resilience;

const BASE_MODELS = [
  // OpenAI
  { id: 'gpt-4.1', object: 'model', created: 1744588800, owned_by: 'openai' },
  { id: 'gpt-4.1-mini', object: 'model', created: 1744588800, owned_by: 'openai' },
  { id: 'gpt-4o', object: 'model', created: 1715558400, owned_by: 'openai' },
  { id: 'gpt-4o-mini', object: 'model', created: 1721260800, owned_by: 'openai' },
  { id: 'gpt-4-turbo', object: 'model', created: 1712361600, owned_by: 'openai' },
  { id: 'gpt-4', object: 'model', created: 1687882411, owned_by: 'openai' },
  { id: 'gpt-3.5-turbo', object: 'model', created: 1677610602, owned_by: 'openai' },
  { id: 'o3', object: 'model', created: 1744761600, owned_by: 'openai' },
  { id: 'o4-mini', object: 'model', created: 1744761600, owned_by: 'openai' },
  { id: 'o1-preview', object: 'model', created: 1726099200, owned_by: 'openai' },
  { id: 'o1-mini', object: 'model', created: 1726099200, owned_by: 'openai' },

  // Anthropic
  { id: 'claude-sonnet-4-20250514', object: 'model', created: 1747872000, owned_by: 'anthropic' },
  { id: 'claude-3-7-sonnet-20250219', object: 'model', created: 1740355200, owned_by: 'anthropic' },
  { id: 'claude-3-5-sonnet-20241022', object: 'model', created: 1729555200, owned_by: 'anthropic' },
  { id: 'claude-3-5-haiku-20241022', object: 'model', created: 1729555200, owned_by: 'anthropic' },
  { id: 'claude-3-opus-20240229', object: 'model', created: 1709251200, owned_by: 'anthropic' },
  { id: 'claude-3-sonnet-20240229', object: 'model', created: 1709251200, owned_by: 'anthropic' },
  { id: 'claude-3-haiku-20240307', object: 'model', created: 1709769600, owned_by: 'anthropic' },

  // Google Gemini
  { id: 'gemini-2.5-pro', object: 'model', created: 1742860800, owned_by: 'google' },
  { id: 'gemini-2.5-flash', object: 'model', created: 1744848000, owned_by: 'google' },
  { id: 'gemini-2.0-flash', object: 'model', created: 1738713600, owned_by: 'google' },
  { id: 'gemini-2.0-flash-exp', object: 'model', created: 1734048000, owned_by: 'google' },
  { id: 'gemini-1.5-pro', object: 'model', created: 1713139200, owned_by: 'google' },
  { id: 'gemini-1.5-flash', object: 'model', created: 1715644800, owned_by: 'google' },

  // DeepSeek
  { id: 'deepseek-chat', object: 'model', created: 1714521600, owned_by: 'deepseek' },
  { id: 'deepseek-reasoner', object: 'model', created: 1737331200, owned_by: 'deepseek' },

  // Groq
  { id: 'llama-3.3-70b-versatile', object: 'model', created: 1733443200, owned_by: 'groq' },
  { id: 'llama-3.1-8b-instant', object: 'model', created: 1721692800, owned_by: 'groq' },
  { id: 'mixtral-8x7b-32768', object: 'model', created: 1702252800, owned_by: 'groq' },

  // Mistral
  { id: 'mistral-large-latest', object: 'model', created: 1708905600, owned_by: 'mistralai' },
  { id: 'codestral-latest', object: 'model', created: 1716940800, owned_by: 'mistralai' },

  // xAI
  { id: 'grok-3', object: 'model', created: 1739750400, owned_by: 'xai' },

  // Embeddings
  { id: 'text-embedding-3-small', object: 'model', created: 1705977600, owned_by: 'openai' },
  { id: 'text-embedding-3-large', object: 'model', created: 1705977600, owned_by: 'openai' },
  { id: 'text-embedding-004', object: 'model', created: 1715644800, owned_by: 'google' }
];

class ProviderRegistry {
  constructor() {
    this.providers = new Map();
    this.fallbackProvider = new MockProvider();
    this.initProviders();
    this.listAllModels = this.listAllModels.bind(this);
    this.resolveProviderChain = this.resolveProviderChain.bind(this);
  }

  initProviders() {
    this.providers.set('openai', new OpenAIProvider('openai', config.providers.openai));
    this.providers.set('anthropic', new AnthropicProvider(config.providers.anthropic));
    this.providers.set('gemini', new GeminiProvider(config.providers.gemini));
    this.providers.set('ollama', new OllamaProvider(config.providers.ollama));
    this.providers.set('deepseek', new OpenAIProvider('deepseek', config.providers.deepseek));
    this.providers.set('groq', new OpenAIProvider('groq', config.providers.groq));
    this.providers.set('mistral', new OpenAIProvider('mistral', config.providers.mistral));
    this.providers.set('together', new OpenAIProvider('together', config.providers.together));
    this.providers.set('xai', new OpenAIProvider('xai', config.providers.xai));
    this.providers.set('perplexity', new OpenAIProvider('perplexity', config.providers.perplexity));
    this.providers.set('mock', this.fallbackProvider);
  }

  resolveProvider(rawModel) {
    if (!rawModel || typeof rawModel !== 'string') {
      return this.fallbackProvider;
    }

    const model = aliasRegistry.resolve(rawModel);
    const lower = model.toLowerCase();

    if (lower.startsWith('claude-') || lower.startsWith('anthropic/')) {
      const p = this.providers.get('anthropic');
      return p.isConfigured() ? p : this.fallbackProvider;
    }

    if (lower.startsWith('gemini-') || lower.startsWith('google/')) {
      const p = this.providers.get('gemini');
      return p.isConfigured() ? p : this.fallbackProvider;
    }

    if (lower.startsWith('ollama/')) {
      return this.providers.get('ollama');
    }

    if (lower.startsWith('deepseek') || lower.startsWith('deepseek/')) {
      const p = this.providers.get('deepseek');
      return p.isConfigured() ? p : (this.providers.get('openai').isConfigured() ? this.providers.get('openai') : this.fallbackProvider);
    }

    if (lower.startsWith('groq/')) {
      const p = this.providers.get('groq');
      return p.isConfigured() ? p : this.fallbackProvider;
    }

    if (lower.startsWith('mistral') || lower.startsWith('mistral/')) {
      const p = this.providers.get('mistral');
      return p.isConfigured() ? p : this.fallbackProvider;
    }

    if (lower.startsWith('grok-') || lower.startsWith('xai/')) {
      const p = this.providers.get('xai');
      return p.isConfigured() ? p : this.fallbackProvider;
    }

    if (lower.startsWith('sonar-') || lower.startsWith('perplexity/')) {
      const p = this.providers.get('perplexity');
      return p.isConfigured() ? p : this.fallbackProvider;
    }

    if (
      lower.startsWith('gpt-') ||
      lower.startsWith('o1') ||
      lower.startsWith('o3') ||
      lower.startsWith('o4') ||
      lower.startsWith('openai/')
    ) {
      const p = this.providers.get('openai');
      return p.isConfigured() ? p : this.fallbackProvider;
    }

    if (this.providers.get('openai').isConfigured()) {
      return this.providers.get('openai');
    }

    return this.fallbackProvider;
  }

  /**
   * Resolves an ordered execution chain of { model, provider, providerName, isFallback, configured }
   * for primary routing, hedged requests, and resilience fallbacks.
   */
  resolveProviderChain(rawModel, options = {}) {
    const primaryModel = rawModel && typeof rawModel === 'string'
      ? aliasRegistry.resolve(rawModel)
      : 'mock';
    const primaryProvider = this.resolveProvider(rawModel);

    const configuredFallbacks = Array.isArray(options.fallbacks)
      ? options.fallbacks
      : (typeof resilience.getFallbackChain === 'function'
        ? resilience.getFallbackChain(primaryModel)
        : (resilience.DEFAULT_FALLBACKS?.[primaryModel] || []));

    const candidates = [primaryModel, ...configuredFallbacks];
    const skipOpenCircuits = options.skipOpenCircuits !== false;
    const includeMockFallback = Boolean(options.includeMockFallback);
    const seen = new Set();
    const chain = [];

    for (let i = 0; i < candidates.length; i++) {
      const candidateModel = candidates[i];
      if (!candidateModel || typeof candidateModel !== 'string') continue;

      const provider = i === 0 ? primaryProvider : this.resolveProvider(candidateModel);
      if (i > 0 && provider.name === 'local-mock' && primaryProvider.name !== 'local-mock' && !includeMockFallback) {
        continue;
      }

      const dedupKey = provider.name === 'local-mock' ? 'local-mock' : `${provider.name}:${candidateModel}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      if (skipOpenCircuits && circuitBreaker.isOpen(provider.name)) {
        continue;
      }

      chain.push({
        model: candidateModel,
        provider,
        providerName: provider.name,
        isFallback: i > 0,
        configured: provider.isConfigured()
      });
    }

    if (chain.length === 0 && options.requireHealthy !== true) {
      chain.push({
        model: primaryModel,
        provider: primaryProvider,
        providerName: primaryProvider.name,
        isFallback: false,
        configured: primaryProvider.isConfigured()
      });
    }

    return chain;
  }

  getActiveProviders() {
    const active = [];
    for (const [name, provider] of this.providers.entries()) {
      if (name !== 'mock' && provider.isConfigured()) {
        active.push(name);
      }
    }
    return active;
  }

  getCircuitBreakerStatus() {
    return circuitBreaker.getStatus();
  }

  listAllModels(options = {}) {
    const includeAliases = options.includeAliases !== false;
    const configuredOnly = Boolean(options.configuredOnly);

    const models = configuredOnly
      ? BASE_MODELS.filter((m) => this.resolveProvider(m.id).name !== 'local-mock')
      : BASE_MODELS.slice();

    if (!includeAliases) {
      return models;
    }

    const aliases = typeof aliasRegistry.getAll === 'function' ? aliasRegistry.getAll() : [];
    const seen = new Set(models.map((m) => m.id));
    for (const alias of aliases) {
      if (!seen.has(alias.id)) {
        seen.add(alias.id);
        models.push(alias);
      }
    }
    return models;
  }

  getUnifiedModelsList() {
    return this.listAllModels();
  }
}

const registry = new ProviderRegistry();
registry.ProviderRegistry = ProviderRegistry;

module.exports = registry;
