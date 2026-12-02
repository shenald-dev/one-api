// Virtual Key Management & Multi-Tenant Governance Endpoints
const config = require('../config');
const { governanceEngine } = require('../engine/governance');

function sendError(res, status, message, param = null, code = 'invalid_request_error') {
  return res.status(status).json({
    error: {
      message,
      type: 'invalid_request_error',
      param,
      code
    }
  });
}

function requireAdmin(req, res) {
  const authEnabled = Boolean(config.apiKey) ||
    governanceEngine.hasEnvConfiguredKeys ||
    process.env.ONE_API_REQUIRE_AUTH === 'true';

  const ctx = req.authContext;
  if (ctx?.isMaster || ctx?.role === 'admin') {
    return true;
  }

  if (authEnabled || ctx?.authenticated || (ctx && ctx.role && ctx.role !== 'admin')) {
    sendError(
      res,
      403,
      'Forbidden: Admin privileges required to manage virtual API keys.',
      null,
      'insufficient_permissions'
    );
    return false;
  }

  return true;
}

function validateCreateKeyBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { valid: false, message: 'Request body must be a JSON object.', param: null };
  }

  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || body.name.trim() === '' || body.name.length > 128) {
      return { valid: false, message: "Invalid 'name'. Must be a non-empty string up to 128 characters.", param: 'name' };
    }
  }

  if (body.models !== undefined && body.models !== '*') {
    if (
      !Array.isArray(body.models) ||
      body.models.length === 0 ||
      body.models.some((m) => typeof m !== 'string' || m.trim() === '')
    ) {
      return { valid: false, message: "Invalid 'models'. Must be '*' or a non-empty array of model patterns.", param: 'models' };
    }
  }

  if (body.rpm !== undefined && body.rpm !== null) {
    if (!Number.isInteger(body.rpm) || body.rpm < 0) {
      return { valid: false, message: "Invalid 'rpm'. Must be a non-negative integer.", param: 'rpm' };
    }
  }

  if (body.tpm !== undefined && body.tpm !== null) {
    if (!Number.isInteger(body.tpm) || body.tpm < 0) {
      return { valid: false, message: "Invalid 'tpm'. Must be a non-negative integer.", param: 'tpm' };
    }
  }

  if (body.budgetUsd !== undefined && body.budgetUsd !== null) {
    if (typeof body.budgetUsd !== 'number' || !Number.isFinite(body.budgetUsd) || body.budgetUsd < 0) {
      return { valid: false, message: "Invalid 'budgetUsd'. Must be a non-negative number.", param: 'budgetUsd' };
    }
  }

  if (body.softBudgetUsd !== undefined && body.softBudgetUsd !== null) {
    if (typeof body.softBudgetUsd !== 'number' || !Number.isFinite(body.softBudgetUsd) || body.softBudgetUsd < 0) {
      return { valid: false, message: "Invalid 'softBudgetUsd'. Must be a non-negative number.", param: 'softBudgetUsd' };
    }
    if (body.budgetUsd !== undefined && body.budgetUsd !== null && body.softBudgetUsd > body.budgetUsd) {
      return { valid: false, message: "'softBudgetUsd' cannot exceed 'budgetUsd'.", param: 'softBudgetUsd' };
    }
  }

  if (body.role !== undefined && body.role !== 'admin' && body.role !== 'developer') {
    return { valid: false, message: "Invalid 'role'. Must be 'admin' or 'developer'.", param: 'role' };
  }

  return { valid: true };
}

function handleListKeys(req, res) {
  if (!requireAdmin(req, res)) return;

  const keys = governanceEngine.listKeys().map((entry) => governanceEngine.getKeyUsage(entry.id) || entry);
  res.status(200).json({
    object: 'list',
    total: keys.length,
    data: keys
  });
}

function handleCreateKey(req, res) {
  if (!requireAdmin(req, res)) return;

  const body = req.body;
  const validation = validateCreateKeyBody(body);
  if (!validation.valid) {
    return sendError(res, 400, validation.message, validation.param, 'invalid_parameter');
  }

  const created = governanceEngine.createKey({
    ...(body.name !== undefined ? { name: body.name.trim() } : {}),
    ...(body.models !== undefined ? { models: body.models === '*' ? '*' : body.models.map((m) => m.trim()) } : {}),
    ...(body.rpm !== undefined ? { rpm: body.rpm } : {}),
    ...(body.tpm !== undefined ? { tpm: body.tpm } : {}),
    ...(body.budgetUsd !== undefined ? { budgetUsd: body.budgetUsd } : {}),
    ...(body.softBudgetUsd !== undefined ? { softBudgetUsd: body.softBudgetUsd } : {}),
    ...(body.role !== undefined ? { role: body.role } : {})
  });

  res.status(201).json(created);
}

function handleRevokeKey(req, res) {
  if (!requireAdmin(req, res)) return;

  const { id } = req.params;
  if (!id || typeof id !== 'string' || id.trim() === '') {
    return sendError(res, 400, 'Missing virtual key id.', 'id', 'missing_required_parameter');
  }

  const revoked = governanceEngine.revokeKey(id.trim());
  if (!revoked) {
    return sendError(res, 404, `Virtual key '${id}' not found.`, 'id', 'key_not_found');
  }

  res.status(200).json(revoked);
}

module.exports = {
  handleListKeys,
  handleCreateKey,
  handleRevokeKey
};
