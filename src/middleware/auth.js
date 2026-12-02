// Gateway API Key & Virtual Key Authentication Middleware (Timing-Safe)
const crypto = require('crypto');
const config = require('../config');
const { governanceEngine } = require('../engine/governance');

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function isPublicPath(req) {
  if (req.method === 'OPTIONS') return true;
  if (req.path === '/health') return true;
  if (req.method === 'GET' && (
    req.path === '/' ||
    req.path === '/dashboard' ||
    req.path === '/.well-known/agent.json'
  )) {
    return true;
  }
  return false;
}

function unauthorized(res, message) {
  return res.status(401).json({
    error: {
      message,
      type: 'invalid_request_error',
      param: null,
      code: 'invalid_api_key'
    }
  });
}

function authMiddleware(req, res, next) {
  if (isPublicPath(req)) {
    return next();
  }

  const authEnabled = Boolean(config.apiKey) ||
    governanceEngine.hasEnvConfiguredKeys ||
    process.env.ONE_API_REQUIRE_AUTH === 'true';

  const authHeader = req.headers.authorization;

  if (!authHeader) {
    if (!authEnabled) {
      req.authContext = {
        authenticated: false,
        isMaster: false,
        keyId: null,
        keyName: null,
        keyConfig: null
      };
      return next();
    }
    return unauthorized(res, 'Missing Authorization header. Pass Bearer <GATEWAY_API_KEY>.');
  }

  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    if (!authEnabled) {
      req.authContext = {
        authenticated: false,
        isMaster: false,
        keyId: null,
        keyName: null,
        keyConfig: null
      };
      return next();
    }
    return unauthorized(res, 'Incorrect API key provided.');
  }

  const token = parts[1];

  // 1. Check Master Key with constant-time SHA-256 comparison
  if (config.apiKey && timingSafeStringEqual(token, config.apiKey)) {
    req.authContext = {
      authenticated: true,
      isMaster: true,
      keyId: 'master',
      keyName: 'master',
      role: 'admin',
      keyConfig: null
    };
    return next();
  }

  // 2. Check Scoped Virtual Keys via GovernanceEngine
  const vkAuth = governanceEngine.authenticate(token);
  if (vkAuth) {
    req.authContext = {
      authenticated: true,
      isMaster: false,
      keyId: vkAuth.keyId,
      keyName: vkAuth.keyName,
      role: vkAuth.role,
      keyConfig: vkAuth.keyConfig
    };
    return next();
  }

  if (!authEnabled && !token.startsWith('sk-oa-')) {
    req.authContext = {
      authenticated: false,
      isMaster: false,
      keyId: null,
      keyName: null,
      keyConfig: null
    };
    return next();
  }

  return unauthorized(res, 'Incorrect API key provided.');
}

module.exports = authMiddleware;
