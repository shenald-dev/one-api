// Model Context Protocol (MCP) Server for one-api
// Implements standard JSON-RPC 2.0 MCP protocol (2025-11-25 & 2024-11-05) over Stdio and Streamable HTTP/SSE transports

const crypto = require('crypto');
const readline = require('readline');
const registry = require('../providers');
const aliasRegistry = require('../engine/aliases');
const guardrails = require('../engine/guardrails');
const { calculateCost } = require('../engine/cost');
const metrics = require('../middleware/metrics');
const { flightRecorder } = require('../engine/flight-recorder');
const pkg = require('../../package.json');

const PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2024-11-05'];
const SERVER_INFO = {
  name: 'one-api-mcp',
  version: pkg.version || '3.0.0'
};

const DEFAULT_TASK_TTL_MS = 300000;
const TERMINAL_TASK_STATES = new Set(['completed', 'failed', 'cancelled']);

const TOOLS = [
  {
    name: 'oneapi_chat_completion',
    description: 'Execute an LLM chat completion through one-api unified gateway with automatic routing, guardrails, and cost accounting.',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: 'Model name or alias (e.g. gpt-4o, claude-3-5-sonnet, fast, smart, reasoning, code, auto)'
        },
        messages: {
          type: 'array',
          description: 'Array of chat message objects with role and content',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['system', 'user', 'assistant'] },
              content: { type: 'string' }
            },
            required: ['role', 'content']
          }
        },
        temperature: { type: 'number', description: 'Sampling temperature (0.0 to 2.0)' },
        max_tokens: { type: 'integer', description: 'Maximum tokens to generate' }
      },
      required: ['model', 'messages']
    }
  },
  {
    name: 'oneapi_list_models',
    description: 'List all registered upstream models, virtual aliases, and active provider routing status.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional search filter for model names' }
      }
    }
  },
  {
    name: 'oneapi_evaluate_guardrails',
    description: 'Scan text or prompt messages for sensitive data, API keys, credentials, PII, and prompt injection attempts.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text string to scan and evaluate' },
        action: { type: 'string', enum: ['redact', 'detect_only'], default: 'redact' }
      },
      required: ['text']
    }
  },
  {
    name: 'oneapi_calculate_cost',
    description: 'Calculate USD financial cost for prompt and completion tokens across any supported model.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Model identifier' },
        prompt_tokens: { type: 'integer', description: 'Count of prompt tokens' },
        completion_tokens: { type: 'integer', description: 'Count of completion tokens' }
      },
      required: ['model', 'prompt_tokens', 'completion_tokens']
    }
  },
  {
    name: 'oneapi_inspect_gateway',
    description: 'Inspect live gateway metrics, active provider circuits, uptime, request volume, and cache health.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'oneapi_get_traces',
    description: 'Query recent incident flight recorder traces, error logs, and latency waterfall timings.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', default: 20 },
        errors_only: { type: 'boolean', default: false },
        model: { type: 'string' }
      }
    }
  }
];

const RESOURCES = [
  {
    uri: 'oneapi://models',
    name: 'Model Catalog',
    mimeType: 'application/json',
    description: 'List of all supported upstream models and virtual aliases'
  },
  {
    uri: 'oneapi://metrics',
    name: 'Gateway Metrics',
    mimeType: 'application/json',
    description: 'Current real-time throughput, token usage, and financial cost'
  },
  {
    uri: 'oneapi://circuits',
    name: 'Provider Circuit Breakers',
    mimeType: 'application/json',
    description: 'Live circuit breaker operational states across upstream providers'
  },
  {
    uri: 'oneapi://traces/recent',
    name: 'Recent Flight Recorder Traces',
    mimeType: 'application/json',
    description: 'Last recorded gateway flight traces and microsecond timings'
  }
];

const PROMPTS = [
  {
    name: 'summarize_incident',
    description: 'Analyze gateway error logs and circuit breaker trip reasons to suggest remediation.',
    arguments: [
      { name: 'trace_id', description: 'Trace ID of the failed request', required: true }
    ]
  },
  {
    name: 'optimize_model_choice',
    description: 'Recommend the optimal model given latency, cost, and capability requirements.',
    arguments: [
      { name: 'task_type', description: 'Type of task (e.g. reasoning, high_throughput, coding, vision)', required: true },
      { name: 'max_budget_usd', description: 'Maximum budget per 1000 requests', required: false }
    ]
  }
];

class MCPServer {
  constructor(options = {}) {
    this.options = options;
    this.maxTasks = Math.max(10, parseInt(options.maxTasks || '1000', 10) || 1000);
    this.tasks = new Map();
  }

  _evictExpiredOrOldestTask() {
    const now = Date.now();
    for (const [id, task] of this.tasks.entries()) {
      if (TERMINAL_TASK_STATES.has(task.status) && task._expiresAt <= now) {
        this.tasks.delete(id);
      }
    }

    if (this.tasks.size < this.maxTasks) return;

    // Prefer evicting the oldest terminal task
    for (const [id, task] of this.tasks.entries()) {
      if (TERMINAL_TASK_STATES.has(task.status)) {
        this.tasks.delete(id);
        return;
      }
    }

    // Fallback: evict oldest entry
    const oldestKey = this.tasks.keys().next().value;
    if (oldestKey !== undefined) {
      this.tasks.delete(oldestKey);
    }
  }

  _toPublicTask(task) {
    return {
      taskId: task.taskId,
      status: task.status,
      statusMessage: task.statusMessage,
      createdAt: task.createdAt,
      lastUpdatedAt: task.lastUpdatedAt,
      ttl: task.ttl,
      pollInterval: task.pollInterval
    };
  }

  _createAsyncTask(name, args, taskConfig = {}) {
    this._evictExpiredOrOldestTask();

    const taskId = `task_${crypto.randomBytes(12).toString('hex')}`;
    const ttl = typeof taskConfig.ttl === 'number' && taskConfig.ttl > 0
      ? Math.min(taskConfig.ttl, 3600000)
      : DEFAULT_TASK_TTL_MS;
    const nowIso = new Date().toISOString();
    const abortController = new AbortController();

    let resolveTask;
    const promise = new Promise((resolve) => {
      resolveTask = resolve;
    });

    const task = {
      taskId,
      toolName: name,
      status: 'working',
      statusMessage: `Executing tool ${name}`,
      createdAt: nowIso,
      lastUpdatedAt: nowIso,
      ttl,
      pollInterval: 100,
      _expiresAt: Date.now() + ttl,
      _abortController: abortController,
      _promise: promise,
      _resolve: resolveTask,
      _result: null
    };

    this.tasks.set(taskId, task);

    // Execute asynchronously without blocking the JSON-RPC response
    Promise.resolve()
      .then(() => this.executeTool(name, args, { signal: abortController.signal }))
      .then((callResult) => {
        if (task.status === 'cancelled') return;
        task.status = 'completed';
        task.statusMessage = 'Completed';
        task.lastUpdatedAt = new Date().toISOString();
        task._expiresAt = Date.now() + task.ttl;
        task._result = {
          content: [
            {
              type: 'text',
              text: typeof callResult === 'string' ? callResult : JSON.stringify(callResult, null, 2)
            }
          ],
          isError: false
        };
        task._resolve(task._result);
      })
      .catch((toolErr) => {
        if (task.status === 'cancelled') return;
        task.status = 'failed';
        task.statusMessage = toolErr.message || 'Tool execution failed';
        task.lastUpdatedAt = new Date().toISOString();
        task._expiresAt = Date.now() + task.ttl;
        task._result = {
          content: [
            {
              type: 'text',
              text: `Tool execution failed: ${toolErr.message}`
            }
          ],
          isError: true
        };
        task._resolve(task._result);
      });

    return task;
  }

  _getAllRegisteredModels() {
    const rawModels = typeof registry.listAllModels === 'function'
      ? registry.listAllModels()
      : registry.getUnifiedModelsList();
    const aliasList = typeof aliasRegistry.list === 'function'
      ? aliasRegistry.list()
      : aliasRegistry.getAll();
    const aliasIds = new Set(aliasList.map((a) => String(a.id || '').toLowerCase()));

    const models = [];
    const seen = new Set();
    for (const entry of rawModels) {
      const modelId = typeof entry === 'string' ? entry : entry?.id;
      if (!modelId || seen.has(modelId)) continue;
      if (entry?.is_alias || aliasIds.has(modelId.toLowerCase())) continue;
      seen.add(modelId);
      models.push(modelId);
    }

    return {
      models,
      aliases: aliasRegistry.getAllAliases(),
      aliasDetails: aliasList,
      activeProviders: registry.getActiveProviders()
    };
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
    }

    const { id, method, params } = msg;

    // Handle notifications (no id)
    if (id === undefined || id === null) {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null;
      }
      return null;
    }

    try {
      switch (method) {
        case 'initialize': {
          const requestedVersion = params?.protocolVersion;
          const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
            ? requestedVersion
            : PROTOCOL_VERSION;

          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: negotiatedVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                prompts: { listChanged: false },
                tasks: {
                  list: {},
                  cancel: {},
                  requests: {
                    tools: {
                      call: {}
                    }
                  }
                }
              },
              serverInfo: {
                ...SERVER_INFO,
                version: pkg.version || SERVER_INFO.version
              }
            }
          };
        }

        case 'ping': {
          return { jsonrpc: '2.0', id, result: {} };
        }

        case 'tools/list': {
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: TOOLS }
          };
        }

        case 'tools/call': {
          const taskRequested = params?.task || params?._meta?.task || params?._meta?.async;
          if (taskRequested) {
            if (!params?.name) {
              return {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: 'Invalid params: tool name is required' }
              };
            }
            const taskConfig = typeof taskRequested === 'object' ? taskRequested : {};
            const task = this._createAsyncTask(params.name, params.arguments || {}, taskConfig);
            return {
              jsonrpc: '2.0',
              id,
              result: {
                task: this._toPublicTask(task)
              }
            };
          }

          try {
            const callResult = await this.executeTool(params?.name, params?.arguments || {});
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: typeof callResult === 'string' ? callResult : JSON.stringify(callResult, null, 2)
                  }
                ],
                isError: false
              }
            };
          } catch (toolErr) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `Tool execution failed: ${toolErr.message}`
                  }
                ],
                isError: true
              }
            };
          }
        }

        case 'tasks/get': {
          const taskId = params?.taskId;
          if (!taskId || !this.tasks.has(taskId)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Task not found: ${taskId || 'missing taskId'}` }
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: this._toPublicTask(this.tasks.get(taskId))
          };
        }

        case 'tasks/result': {
          const taskId = params?.taskId;
          if (!taskId || !this.tasks.has(taskId)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Task not found: ${taskId || 'missing taskId'}` }
            };
          }

          const task = this.tasks.get(taskId);
          if (task.status === 'working') {
            await task._promise;
          }

          if (task.status === 'cancelled') {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: `Task was cancelled: ${taskId}` }
            };
          }

          return {
            jsonrpc: '2.0',
            id,
            result: {
              ...task._result,
              _meta: {
                'io.modelcontextprotocol/related-task': { taskId }
              }
            }
          };
        }

        case 'tasks/cancel': {
          const taskId = params?.taskId;
          if (!taskId || !this.tasks.has(taskId)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Task not found: ${taskId || 'missing taskId'}` }
            };
          }

          const task = this.tasks.get(taskId);
          if (TERMINAL_TASK_STATES.has(task.status)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Cannot cancel task in terminal status: ${task.status}` }
            };
          }

          task.status = 'cancelled';
          task.statusMessage = 'Cancelled by client';
          task.lastUpdatedAt = new Date().toISOString();
          task._expiresAt = Date.now() + task.ttl;
          task._abortController.abort();
          task._resolve(null);

          return {
            jsonrpc: '2.0',
            id,
            result: this._toPublicTask(task)
          };
        }

        case 'tasks/list': {
          const allTasks = Array.from(this.tasks.values()).reverse().map((t) => this._toPublicTask(t));
          const limit = Math.min(100, Math.max(1, parseInt(params?.limit || '50', 10) || 50));
          const offset = Math.max(0, parseInt(params?.cursor || '0', 10) || 0);
          const slice = allTasks.slice(offset, offset + limit);
          const nextOffset = offset + slice.length;
          const result = { tasks: slice };
          if (nextOffset < allTasks.length) {
            result.nextCursor = String(nextOffset);
          }
          return {
            jsonrpc: '2.0',
            id,
            result
          };
        }

        case 'resources/list': {
          return {
            jsonrpc: '2.0',
            id,
            result: { resources: RESOURCES }
          };
        }

        case 'resources/read': {
          const uri = params?.uri;
          const resourceData = await this.readResource(uri);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(resourceData, null, 2)
                }
              ]
            }
          };
        }

        case 'prompts/list': {
          return {
            jsonrpc: '2.0',
            id,
            result: { prompts: PROMPTS }
          };
        }

        case 'prompts/get': {
          const promptName = params?.name;
          const promptArgs = params?.arguments || {};
          const promptContent = this.getPrompt(promptName, promptArgs);
          return {
            jsonrpc: '2.0',
            id,
            result: promptContent
          };
        }

        default: {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` }
          };
        }
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: `Internal tool error: ${err.message}`
        }
      };
    }
  }

  async executeTool(name, args, meta = {}) {
    switch (name) {
      case 'oneapi_chat_completion': {
        const { model, messages, temperature, max_tokens } = args;
        if (!model || !Array.isArray(messages)) {
          throw new Error('Missing required arguments: model and messages array');
        }

        const startTime = Date.now();
        const traceId = flightRecorder.generateTraceId();
        const spanId = flightRecorder.generateSpanId();
        const traceparent = flightRecorder.formatTraceparent(traceId, spanId);

        const gStart = Date.now();
        const { messages: sanitized, violations } = guardrails.processMessages(messages);
        const guardrailsMs = Math.max(0, Date.now() - gStart);

        const resolvedModel = aliasRegistry.resolve(model);
        const provider = registry.resolveProvider(resolvedModel);

        try {
          const uStart = Date.now();
          const completeParams = {
            model: resolvedModel,
            messages: sanitized,
            temperature,
            max_tokens,
            id: `mcp-${Date.now()}`
          };
          if (meta.signal) {
            completeParams.signal = meta.signal;
          }

          const result = await provider.complete(completeParams);
          const upstreamMs = Math.max(0, Date.now() - uStart);

          let completionText = result.choices?.[0]?.message?.content || '';
          let allViolations = [...violations];
          if (guardrails.enabled && typeof completionText === 'string' && completionText.length > 0) {
            const scan = guardrails.scanText(completionText);
            if (scan.violations.length > 0) {
              completionText = scan.text;
              allViolations = [...new Set([...allViolations, ...scan.violations])];
            }
          }

          const promptTok = result.usage?.prompt_tokens || 0;
          const compTok = result.usage?.completion_tokens || 0;
          const cachedTok = result.usage?.prompt_tokens_details?.cached_tokens || 0;
          const cost = calculateCost(resolvedModel, promptTok, compTok, cachedTok);
          const totalMs = Math.max(0, Date.now() - startTime);

          flightRecorder.record({
            id: `mcp_${traceId.slice(0, 8)}_${Date.now()}`,
            trace_id: traceId,
            span_id: spanId,
            traceparent,
            timestamp: startTime,
            method: 'MCP',
            path: 'mcp://tools/oneapi_chat_completion',
            source: 'mcp',
            status: 200,
            model,
            resolved_model: resolvedModel,
            provider: provider.name,
            cached: false,
            cache_type: 'NONE',
            guardrail_violated: allViolations.length > 0,
            guardrail_violations: allViolations,
            spans: {
              guardrails_ms: guardrailsMs,
              upstream_ms: upstreamMs,
              total_ms: totalMs
            },
            tokens: {
              prompt_tokens: promptTok,
              completion_tokens: compTok,
              cache_read_tokens: cachedTok,
              total_tokens: promptTok + compTok,
              cost_usd: cost.totalCost
            },
            requestSnapshot: {
              model,
              messages: sanitized,
              temperature,
              max_tokens,
              stream: false
            },
            response_preview: completionText
          });

          return {
            trace_id: traceId,
            model: resolvedModel,
            completion: completionText,
            tool_calls: result.choices?.[0]?.message?.tool_calls || null,
            usage: result.usage,
            cost_usd: cost.totalCost,
            guardrail_violations: allViolations
          };
        } catch (err) {
          const totalMs = Math.max(0, Date.now() - startTime);
          flightRecorder.record({
            id: `mcp_${traceId.slice(0, 8)}_${Date.now()}`,
            trace_id: traceId,
            span_id: spanId,
            traceparent,
            timestamp: startTime,
            method: 'MCP',
            path: 'mcp://tools/oneapi_chat_completion',
            source: 'mcp',
            status: err.status || 500,
            model,
            resolved_model: resolvedModel,
            provider: provider.name,
            guardrail_violated: violations.length > 0,
            guardrail_violations: violations,
            spans: {
              guardrails_ms: guardrailsMs,
              total_ms: totalMs
            },
            requestSnapshot: {
              model,
              messages: sanitized,
              temperature,
              max_tokens,
              stream: false
            },
            error: {
              code: err.code || 'MCP_COMPLETION_ERROR',
              message: err.message,
              status: err.status || 500
            }
          });
          throw err;
        }
      }

      case 'oneapi_list_models': {
        const catalog = this._getAllRegisteredModels();
        let models = catalog.models;

        if (args.filter) {
          const filterLower = String(args.filter).toLowerCase();
          models = models.filter((m) => m.toLowerCase().includes(filterLower));
        }

        return {
          models,
          aliases: catalog.aliases,
          alias_details: catalog.aliasDetails,
          active_providers: catalog.activeProviders
        };
      }

      case 'oneapi_evaluate_guardrails': {
        const { text, action = 'redact' } = args;
        const scan = guardrails.scanText(text, { action });
        return {
          clean: scan.violations.length === 0,
          violations: scan.violations,
          redacted_text: scan.text
        };
      }

      case 'oneapi_calculate_cost': {
        const { model, prompt_tokens, completion_tokens } = args;
        return {
          model,
          prompt_tokens,
          completion_tokens,
          ...calculateCost(model, prompt_tokens, completion_tokens)
        };
      }

      case 'oneapi_inspect_gateway': {
        return {
          version: pkg.version || SERVER_INFO.version,
          uptime_seconds: Math.trunc(process.uptime()),
          active_providers: registry.getActiveProviders(),
          circuit_breakers: registry.getCircuitBreakerStatus(),
          telemetry: metrics.getSnapshot(),
          flight_stats: flightRecorder.getStats()
        };
      }

      case 'oneapi_get_traces': {
        const { limit = 20, errors_only = false, model } = args;
        return flightRecorder.query({ limit, errorsOnly: errors_only, model });
      }

      default:
        throw new Error(`Unknown tool name: ${name}`);
    }
  }

  async readResource(uri) {
    switch (uri) {
      case 'oneapi://models': {
        const catalog = this._getAllRegisteredModels();
        return {
          models: catalog.models,
          aliases: catalog.aliases,
          active_providers: catalog.activeProviders
        };
      }
      case 'oneapi://metrics':
        return metrics.getSnapshot();
      case 'oneapi://circuits':
        return registry.getCircuitBreakerStatus();
      case 'oneapi://traces/recent':
        return flightRecorder.query({ limit: 25 });
      default:
        throw new Error(`Resource not found for uri: ${uri}`);
    }
  }

  getPrompt(name, args) {
    switch (name) {
      case 'summarize_incident': {
        const trace = flightRecorder.getTrace(args.trace_id);
        return {
          description: `Analysis prompt for trace ${args.trace_id}`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Analyze the following one-api gateway incident trace and explain why it failed or degraded:\n\n${JSON.stringify(trace, null, 2)}`
              }
            }
          ]
        };
      }
      case 'optimize_model_choice': {
        return {
          description: `Model selection guidance for task: ${args.task_type}`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Given task requirements: ${args.task_type} (budget: ${args.max_budget_usd || 'flexible'}), recommend the top 2 models to route through one-api for optimal latency and cost.`
              }
            }
          ]
        };
      }
      default:
        throw new Error(`Unknown prompt template: ${name}`);
    }
  }

  startStdio() {
    // In stdio MCP mode, redirect standard console logging to stderr to prevent
    // corrupting the client's JSON-RPC stream on stdout
    console.log = (...args) => process.stderr.write(args.join(' ') + '\n');
    console.info = (...args) => process.stderr.write(args.join(' ') + '\n');

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false
    });

    rl.on('line', async (line) => {
      if (!line.trim()) return;
      try {
        const parsed = JSON.parse(line);
        const response = await this.handleMessage(parsed);
        if (response) {
          process.stdout.write(JSON.stringify(response) + '\n');
        }
      } catch (err) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: `Parse error: ${err.message}` }
          }) + '\n'
        );
      }
    });

    rl.on('close', () => {
      process.exit(0);
    });
  }
}

const mcpServer = new MCPServer();

module.exports = {
  MCPServer,
  mcpServer,
  TOOLS,
  RESOURCES,
  PROMPTS,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS
};
