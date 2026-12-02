// MCP Streamable HTTP (2025-11-25) & Legacy HTTP/SSE Transport Router
const crypto = require('crypto');
const config = require('../config');
const { mcpServer, PROTOCOL_VERSION } = require('../mcp/server');
const { initSSE, sendSSEHeartbeat } = require('../engine/sse');

const MAX_SESSIONS = 1000;
const SESSION_TTL_MS = 3600000; // 1 hour
const SSE_HEARTBEAT_INTERVAL_MS = 30000;

// Legacy global SSE clients (stateless GET /mcp without Mcp-Session-Id)
const sseClients = new Set();

// Active Streamable HTTP sessions keyed by Mcp-Session-Id
const sessions = new Map();

function getConfiguredOrigins() {
  const raw = process.env.ALLOWED_ORIGINS !== undefined ? process.env.ALLOWED_ORIGINS : config.allowedOrigins;
  if (!raw || typeof raw !== 'string') return [];
  return raw.split(',').map((o) => o.trim()).filter(Boolean);
}

function isLocalhostHostname(hostname) {
  if (!hostname) return false;
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function isAllowedMcpOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return true; // Non-browser / server-to-server requests without Origin header

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  // Allow localhost / loopback origins (DNS rebinding protection still checks exact host/origin)
  if (isLocalhostHostname(parsed.hostname)) {
    return true;
  }

  // Allow same-host origin
  const reqHost = (req.headers?.host || '').toLowerCase();
  if (reqHost && parsed.host.toLowerCase() === reqHost) {
    return true;
  }

  // Allow explicitly configured ALLOWED_ORIGINS
  const allowed = getConfiguredOrigins();
  if (allowed.includes('*')) return true;
  if (allowed.some((entry) => entry.toLowerCase() === origin.toLowerCase())) {
    return true;
  }

  return false;
}

function rejectUntrustedOrigin(res) {
  return res.status(403).json({
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32001,
      message: 'Forbidden: Untrusted Origin header rejected by MCP DNS-rebinding protection'
    }
  });
}

function pruneSessions() {
  const now = Date.now();
  for (const [id, session] of sessions.entries()) {
    if (now - session.lastSeenAt > SESSION_TTL_MS && session.sseClients.size === 0) {
      sessions.delete(id);
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestId = sessions.keys().next().value;
    if (!oldestId) break;
    const oldSession = sessions.get(oldestId);
    if (oldSession) {
      for (const client of oldSession.sseClients) {
        try {
          if (!client.writableEnded) client.end();
        } catch {
          // Ignore close errors
        }
      }
      oldSession.sseClients.clear();
    }
    sessions.delete(oldestId);
  }
}

function createSession(protocolVersion = PROTOCOL_VERSION) {
  pruneSessions();
  const sessionId = crypto.randomUUID();
  const session = {
    id: sessionId,
    protocolVersion,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    sseClients: new Set()
  };
  sessions.set(sessionId, session);
  return session;
}

function broadcastToClients(clients, payload) {
  const chunk = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of clients) {
    if (client.writableEnded) {
      clients.delete(client);
      continue;
    }
    try {
      client.write(chunk);
    } catch {
      clients.delete(client);
    }
  }
}

function attachSseClient(req, res, clientSet, sendLegacyEndpoint = false) {
  initSSE(res);
  clientSet.add(res);

  if (sendLegacyEndpoint) {
    res.write(`event: endpoint\ndata: ${JSON.stringify({ endpoint: '/mcp/messages' })}\n\n`);
  } else {
    res.write(': connected\n\n');
  }

  const heartbeat = setInterval(() => {
    if (res.writableEnded) {
      clearInterval(heartbeat);
      clientSet.delete(res);
      return;
    }
    sendSSEHeartbeat(res);
  }, SSE_HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  const cleanup = () => {
    clearInterval(heartbeat);
    clientSet.delete(res);
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
}

function handleMcpSse(req, res) {
  if (!isAllowedMcpOrigin(req)) {
    return rejectUntrustedOrigin(res);
  }

  const sessionId = req.headers['mcp-session-id'];
  if (sessionId) {
    const session = sessions.get(sessionId);
    if (!session) {
      return res.status(404).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: `MCP session not found: ${sessionId}` }
      });
    }
    session.lastSeenAt = Date.now();
    res.setHeader('Mcp-Session-Id', session.id);
    res.setHeader('MCP-Protocol-Version', session.protocolVersion || PROTOCOL_VERSION);
    return attachSseClient(req, res, session.sseClients, false);
  }

  // Legacy SSE stream without Mcp-Session-Id
  return attachSseClient(req, res, sseClients, true);
}

function applyHeaderHints(msg, mcpMethod, mcpName) {
  if (!msg || typeof msg !== 'object') return msg;
  const enriched = { ...msg };
  if (!enriched.method && mcpMethod) {
    enriched.method = mcpMethod;
  }
  if (mcpName && enriched.params && typeof enriched.params === 'object' && !enriched.params.name) {
    enriched.params = { ...enriched.params, name: mcpName };
  }
  return enriched;
}

async function handleMcpJsonRpc(req, res) {
  if (!isAllowedMcpOrigin(req)) {
    return rejectUntrustedOrigin(res);
  }

  const body = req.body;
  if (!body || (typeof body !== 'object')) {
    return res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: Missing body' }
    });
  }

  const mcpMethodHint = typeof req.headers['mcp-method'] === 'string' ? req.headers['mcp-method'].trim() : '';
  const mcpNameHint = typeof req.headers['mcp-name'] === 'string' ? req.headers['mcp-name'].trim() : '';
  const incomingSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';

  const isBatch = Array.isArray(body);
  const messages = isBatch ? body : [body];
  if (messages.length === 0) {
    return res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request: Empty batch' }
    });
  }

  const firstMsg = applyHeaderHints(messages[0], mcpMethodHint, mcpNameHint);
  const isInitialize = !isBatch && firstMsg?.method === 'initialize';

  let activeSession = null;
  if (incomingSessionId) {
    activeSession = sessions.get(incomingSessionId);
    if (!activeSession && !isInitialize) {
      return res.status(404).json({
        jsonrpc: '2.0',
        id: firstMsg?.id ?? null,
        error: { code: -32001, message: `MCP session not found or expired: ${incomingSessionId}` }
      });
    }
    if (activeSession) {
      activeSession.lastSeenAt = Date.now();
    }
  }

  if (isInitialize) {
    const response = await mcpServer.handleMessage(firstMsg);
    const negotiatedVersion = response?.result?.protocolVersion || PROTOCOL_VERSION;
    if (!activeSession) {
      activeSession = createSession(negotiatedVersion);
    } else {
      activeSession.protocolVersion = negotiatedVersion;
    }
    res.setHeader('Mcp-Session-Id', activeSession.id);
    res.setHeader('MCP-Protocol-Version', negotiatedVersion);
    return res.status(200).json(response);
  }

  const responses = [];
  for (let i = 0; i < messages.length; i++) {
    const payload = i === 0 ? firstMsg : applyHeaderHints(messages[i], mcpMethodHint, mcpNameHint);
    const resp = await mcpServer.handleMessage(payload);

    if (payload?.method && payload.method.startsWith('notifications/')) {
      const targetClients = activeSession ? activeSession.sseClients : sseClients;
      if (targetClients.size > 0) {
        broadcastToClients(targetClients, resp || payload);
      }
    }

    if (resp !== null) {
      responses.push(resp);
    }
  }

  const protocolVersion = activeSession?.protocolVersion ||
    (typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'] : PROTOCOL_VERSION);

  if (activeSession) {
    res.setHeader('Mcp-Session-Id', activeSession.id);
  }
  res.setHeader('MCP-Protocol-Version', protocolVersion);

  if (responses.length === 0) {
    const isStreamableHttp = Boolean(activeSession) || req.headers['mcp-protocol-version'] === '2025-11-25';
    return res.status(isStreamableHttp ? 202 : 204).end();
  }

  return res.status(200).json(isBatch ? responses : responses[0]);
}

function handleMcpDelete(req, res) {
  if (!isAllowedMcpOrigin(req)) {
    return rejectUntrustedOrigin(res);
  }

  const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
  if (!sessionId) {
    return res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32602, message: 'Missing required Mcp-Session-Id header' }
    });
  }

  const session = sessions.get(sessionId);
  if (!session) {
    return res.status(404).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: `MCP session not found: ${sessionId}` }
    });
  }

  for (const client of session.sseClients) {
    try {
      if (!client.writableEnded) {
        client.end();
      }
    } catch {
      // Ignore close errors
    }
  }
  session.sseClients.clear();
  sessions.delete(sessionId);

  return res.status(200).json({
    ok: true,
    terminated: true,
    sessionId
  });
}

async function handleMcpStreamable(req, res) {
  switch (req.method) {
    case 'GET':
      return handleMcpSse(req, res);
    case 'POST':
      return handleMcpJsonRpc(req, res);
    case 'DELETE':
      return handleMcpDelete(req, res);
    default:
      res.setHeader('Allow', 'GET, POST, DELETE');
      return res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32601, message: `Method not allowed: ${req.method}` }
      });
  }
}

module.exports = {
  handleMcpSse,
  handleMcpJsonRpc,
  handleMcpDelete,
  handleMcpStreamable,
  isAllowedMcpOrigin,
  _sessions: sessions
};
