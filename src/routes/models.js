// OpenAI-Compatible Models Catalog Handlers
const registry = require('../providers');
const aliasRegistry = require('../engine/aliases');
const { adaptiveRouter } = require('../engine/adaptive-router');

function getUnifiedModelsWithAuto() {
  const models = registry.getUnifiedModelsList();
  const hasAuto = models.some((m) => m.id === 'auto');
  if (!hasAuto) {
    const autoEntry = typeof aliasRegistry.getEntry === 'function' ? aliasRegistry.getEntry('auto') : null;
    models.push({
      id: 'auto',
      object: 'model',
      created: 1735689600,
      owned_by: 'one-api:alias',
      target_model: autoEntry?.target || 'gpt-4.1-mini',
      tier: 'adaptive',
      description: autoEntry?.description || 'Adaptive complexity & Thompson-sampling intelligent router',
      is_alias: true
    });
  }
  return models;
}

function handleListModels(req, res) {
  const models = getUnifiedModelsWithAuto();
  res.status(200).json({
    object: 'list',
    data: models,
    adaptive_routing: adaptiveRouter.getStats()
  });
}

function handleGetModel(req, res) {
  const { model } = req.params;
  const models = getUnifiedModelsWithAuto();
  const found = models.find((m) => m.id === model || m.id.toLowerCase() === model.toLowerCase());

  if (!found) {
    return res.status(404).json({
      error: {
        message: `Model '${model}' not found in unified catalog.`,
        type: 'invalid_request_error',
        param: 'model',
        code: 'model_not_found'
      }
    });
  }

  if (found.id === 'auto' || found.tier === 'adaptive') {
    return res.status(200).json({
      ...found,
      adaptive_routing: adaptiveRouter.getStats()
    });
  }

  res.status(200).json(found);
}

module.exports = {
  handleListModels,
  handleGetModel
};
