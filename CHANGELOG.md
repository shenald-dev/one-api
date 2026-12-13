## [Unreleased]
* Fixed the broken A2A badge link (`https://google.github.io/A2A/` -> `https://a2a-protocol.org/`) and the `#protocols--cli` navigation anchor in `README.md`.

## [4.0.1] - 2026-12-03
### Documentation & Release Polish
* **README Redesign:** Overhauled `README.md` for crisp rendering on both GitHub and npmjs.com, switching to the remote `raw.githubusercontent.com` logo URL (`width="140"`), uniform `flat-square` badges without dead links, a clean ASCII architecture diagram, collapsible deep configuration/endpoint sections, and tight SDK/MCP/A2A quick-start snippets.
* **Dynamic Runtime Versioning:** Wired `package.json` version dynamically into A2A Agent Card (`src/routes/a2a.js`), gateway status (`src/index.js`), OTel `gen_ai.*` resource attributes (`src/engine/flight-recorder.js`), and the interactive CLI banner (`src/cli/chat.js`).

## [4.0.0] - 2026-12-03
### Major Evolution: Adaptive Bandit Routing, TTFT Hedging, SimHash+LSH Cache, Scoped Virtual Keys, Structured Output Cascade, MCP 2025-11-25 & A2A

#### Added
* **Adaptive Intelligence Router & TTFT Hedging (`src/engine/adaptive-router.js`):** Added sub-millisecond lexical/structural complexity scoring (`scoreComplexity()` classifying `fast`, `smart`, and `reasoning` tiers), online Thompson-Sampling Beta/Normal posterior bandit selection across `balanced`, `fastest`, `cheapest`, and `reliable` strategies (`X-Routing-Strategy` / `routing_strategy`), and `executeHedged()` TTFT-triggered hedged requests (`HEDGE_ENABLED`, `X-Hedge-Enabled`, `HEDGE_DELAY_MS`, `HEDGE_BUDGET_RATIO`) with clean `AbortController` loser cancellation (`X-Hedged`, `X-Hedge-Winner`).
* **Pure-JS Structured Output Enforcement & Smart Cascade (`src/engine/structured.js`):** Added zero-dependency deterministic JSON syntax repair (`repairJson`), full JSON Schema validator (`validateJsonSchema`), refusal detection (`isRefusal`), and `enforceStructuredOutput()`, wired into `/v1/chat/completions` with automatic `fast -> smart` escalation (`CASCADE_ENABLED`, `X-Cascade-Applied`).
* **Multi-Tenant Virtual Keys & Agent Runaway-Loop Breaker (`src/engine/governance.js`, `src/routes/keys.js`):** Added SHA-256 `crypto.timingSafeEqual` scoped virtual keys (`sk-oa-...`, `ONE_API_VIRTUAL_KEYS`), `GET/POST /v1/keys` and `DELETE /v1/keys/:id` with admin RBAC, per-key `models` allowlists, sliding RPM/TPM limits, hard/soft USD budgets (`X-Budget-Remaining-USD`, `X-Budget-Warning`), and FNV-1a runaway agent loop protection (`LOOP_BREAKER_THRESHOLD`, `429 agent_runaway_loop`).
* **Native Agent2Agent (A2A) Protocol Gateway (`src/routes/a2a.js`):** Added `GET /.well-known/agent.json` Agent Card discovery and `POST /a2a` JSON-RPC 2.0 (`message/send`, `message/stream` SSE, `tasks/get`, `tasks/cancel`) integrated with guardrails, model aliasing, and `traceparent` flight recording.
* **MCP `2025-11-25` Streamable HTTP & Async Tasks (`src/mcp/server.js`, `src/routes/mcp.js`):** Added `2025-11-25` protocol negotiation (with `2024-11-05` fallback), `Mcp-Session-Id` session lifecycle (`GET`/`POST`/`DELETE /mcp` & `/v1/mcp`), `Mcp-Method`/`Mcp-Name` hints, Origin DNS-rebinding protection (`403`), and MCP Async Tasks (`tasks/get`, `tasks/result`, `tasks/cancel`, `tasks/list`).
* **Modern Model Aliases, Pricing & Prompt-Cache Discounts (`src/engine/aliases.js`, `src/engine/cost.js`, `src/engine/resilience.js`):** Added `auto` (`tier: 'adaptive'`) and 2025/2026 aliases (`fast-next`, `flash`, `smart-4`, `frontier`, `reasoner-r1`, `deep-think`), updated `MODEL_PRICING` with cached-token discounts (`cachedPromptPerMillion`, `cacheSavings`), and expanded `DEFAULT_FALLBACKS` + `getFallbackChain()`.
* **v4.0.0 Configuration, Dashboard & CLI Upgrades (`src/config.js`, `.env.example`, `public/index.html`, `src/cli/doctor.js`, `src/cli/chat.js`):** Documented new environment variables, added `sessionStorage` Bearer auth, Bandit Posteriors, Virtual Key CRUD, A2A/MCP status, and Trace Replay diff modal to `/dashboard`, added `/auto`, `/json`, and `/stats` commands to `one-api chat`, and expanded `one-api doctor` + `tests/` to **156 passing tests** (`benchmarks/gateway.bench.js` expanded to 9 benchmarks).

#### Changed
* **Gemini API Key Transport (`src/providers/gemini.js`, `src/providers/embeddings.js`):** Moved Google Gemini credentials out of URL `?key=` query strings into the `x-goog-api-key` HTTP header so API keys never leak into server or proxy access logs.
* **Provider Feature Parity (`src/providers/*.js`):** Added `response_format` (`json_object` / `json_schema`) across OpenAI, Anthropic (with forced `tool_choice` unwrapping), Gemini (`responseMimeType` / `responseSchema`), Ollama (`format`), and deterministic Mock synthesis; normalized `cached_tokens` across providers; forwarded `tools`, `num_predict`, `top_p`, `seed`, `stop`, and `stream_options: { include_usage: true }`.
* **True Deterministic Trace Replay & OTel `gen_ai.*` Export (`src/engine/flight-recorder.js`, `src/routes/traces.js`):** Recorded PII-redacted `requestSnapshot` payloads on traces for real `POST /v1/traces/:id/replay` execution with `original`/`replayed`/`diff` comparisons, and upgraded `GET /v1/traces/export` to official OpenTelemetry GenAI semantic conventions (`gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.*`).
* **Deferred SSE & Compression Bypass (`src/routes/completions.js`, `src/index.js`):** Deferred `initSSE()` until first upstream chunk for pre-connect streaming fallback, added `STREAM_TIMEOUT_MS` mid-stream stall watchdogs (`ESTREAM_STALL`), reconciled streaming token/cost usage, and bypassed `compression()` for SSE streams.

#### Optimized
* **Sub-Linear 64-bit SimHash + 4-Band LSH Semantic Cache (`src/engine/cache.js`):** Replaced O(N) linear semantic scanning and `Array.shift()` with 64-bit SimHash + four 16-bit LSH buckets (with 1-bit and weak 2-bit multi-probe) and O(1) Map LRU eviction, achieving **42.60µs p50 / 18,193 ops/sec at N=2,000** (**135.7x faster** than O(N) linear baseline at `7,254µs` / `134 ops/sec`).
* **O(1) Circular Metrics Buffer & Bounded Rate Limiter (`src/middleware/metrics.js`, `src/engine/ratelimit.js`):** Replaced `latencies.shift()` with a fixed-capacity `Float64Array` ring buffer and added lazy TTL sweeps + `maxClients` bounded LRU eviction to `RateLimiter`.
* **Embeddings Vector Caching (`src/routes/embeddings.js`, `src/engine/cache.js`):** Added `getEmbedding()` / `setEmbedding()` caching on `/v1/embeddings` (`X-Cache: HIT/MISS`).

#### Fixed
* **Rolling-Window Stream DLP (`src/engine/guardrails.js`):** Fixed split-chunk secret leakage across SSE boundaries using a 128-char tail-overlap buffer (`maxPemBufferChars: 4096`) with `.flush()`, preventing partial tokens (`sk-`, `sk-ant-`, `ghp_`, `AIza`, `hf_`, `AKIA`, `eyJ`, PEM blocks) from leaking across chunks.
* **Timing-Safe Auth & Unauthenticated Static Probes (`src/middleware/auth.js`):** Replaced `!==` string comparisons with SHA-256 `crypto.timingSafeEqual` and ensured `/`, `/dashboard`, `/health`, and `/.well-known/agent.json` remain accessible for UI/discovery when `ONE_API_KEY` is enabled.
* **Resilience & Cache Correctness (`src/routes/completions.js`, `src/engine/cache.js`, `src/engine/resilience.js`):** Wired `retryWithBackoff` into completion execution, included `response_format`/`seed`/`stop`/`presence_penalty`/`frequency_penalty` in `cache.generateKey`, cached fallback/cascade responses under `actualServedModel` instead of requested alias, scoped Tier 2 semantic matches by system/tools context, and reset half-open circuit breaker success counters on probe failure.
* **MCP, Gemini, Ollama, Dashboard & Tracing Fixes:** Added `ModelAliasRegistry.getAllAliases()` and dynamic `oneapi_list_models` discovery, escaped dynamic trace/model fields in `public/index.html` to prevent stored XSS, wired `REQUEST_TIMEOUT_MS` across upstream HTTP calls (`BaseProvider.createRequestSignal`), preserved Gemini `functionCall` streaming deltas and multi-part system/text chunks, validated integer embedding dimensions, guarded metrics/flight-recorder cleanup on premature connection close, and handled non-numeric trace status filters safely.

## [3.0.0] - 2026-11-16
### Major Evolution: Native Model Context Protocol (MCP) Server, Deterministic Flight Recorder & Tiered Semantic Cache
* **Native Model Context Protocol (MCP) Server (Dual Transport):** Full compliance with standard JSON-RPC 2.0 MCP protocol (`src/mcp/server.js` and `src/routes/mcp.js`). Exposes dual-transport endpoints: HTTP/SSE (`/v1/mcp` and `/mcp`) and executable CLI stdio server (`one-api --mcp` / `node src/index.js --mcp`). Provides 6 core agent tools (`oneapi_chat_completion`, `oneapi_list_models`, `oneapi_evaluate_guardrails`, `oneapi_calculate_cost`, `oneapi_inspect_gateway`, `oneapi_get_traces`), 4 live resources (`oneapi://models`, `oneapi://metrics`, `oneapi://circuits`, `oneapi://traces/recent`), and interactive prompt templates (`summarize_incident`, `optimize_model_choice`).
* **Deterministic Incident Flight Recorder & W3C Distributed Tracing Engine:** Architected an immutable zero-allocation circular ring buffer (`src/engine/flight-recorder.js` & `src/routes/traces.js`) maintaining microsecond-precision timing spans (`guardrails_ms`, `cache_lookup_ms`, `routing_ms`, `upstream_ms`, `ttft_ms`, `total_ms`). Emits standard W3C `traceparent` and `X-Trace-Id` headers. Supports trace search queries (`/v1/traces`), OpenTelemetry trace format export (`/v1/traces/export`), and incident prompt replay (`POST /v1/traces/:id/replay`).
* **Tiered Hybrid Cache (Exact Canonical + Semantic N-gram MinHash):** Upgraded `ResponseCache` (`src/engine/cache.js`) with Tier 1 canonical exact matching (p50: 0.30µs, >2.4M ops/sec) and Tier 2 fuzzy N-gram similarity matching (p50: 7.80µs, >104k ops/sec) for near-identical prompts with `temperature: 0` or `X-Allow-Semantic-Cache`, returning `X-Cache-Type: SEMANTIC` and `X-Cache-Similarity` headers.
* **Neuro-Symbolic Multi-Layer Guardrails & Real-time Stream DLP:** Expanded credential and PII scanner (`src/engine/guardrails.js`) detecting Google AI keys (`AIza...`), HuggingFace tokens (`hf_...`), GitHub PATs, JWT tokens, AWS keys, SSNs, credit cards, and private RSA/SSH keys. Added heuristic prompt injection and jailbreak detectors (`INJECTION_SYSTEM_OVERRIDE`, `INJECTION_JAILBREAK_ROLEPLAY`, `INJECTION_DELIMITER_ATTACK`) and streaming DLP chunk transformation.
* **Flagship Multi-Command CLI & System Doctor:** Upgraded CLI (`src/cli/doctor.js`, `src/cli/chat.js`) with `one-api doctor` (system diagnostics, upstream reachability, memory inspection), `one-api chat` (interactive streaming terminal REPL with live cost ticker and model switcher), `one-api mcp` (stdio MCP runner), and `one-api benchmark`.
* **Cyberpunk Glassmorphism Dashboard Modernization:** Upgraded embedded dashboard (`public/index.html`) with real-time flight traces inspector, live latency waterfall, cache classification badges (EXACT vs SEMANTIC), and MCP server resource indicators.
* **Comprehensive Test Suite & Empirical Benchmarks:** Expanded test coverage to 129 automated tests across 24 suites with 100% pass rate. Added comprehensive gateway benchmark suite (`benchmarks/gateway.bench.js`) proving sub-microsecond ingestion and multi-million ops/sec throughput.
* **Production Hardening & Verification:** Fixed CLI binary entry point dispatch (`bin/cli.js`), integrated real-time streaming chunk DLP across all completion pathways, upgraded Tier 2 semantic cache with Unicode property escapes and accent folding for international scripts, resolved shadow LRU eviction, and enforced MCP 2024-11-05 JSON-RPC error specifications (`isError: true`).

## [2.1.0] - 2026-11-03
### Major Feature Release: Tool Translation, Circuit Breakers, Embeddings & Edge Dashboard
* **Universal Tool & Function Calling Translation:** Added cross-provider function calling translation (`src/engine/tools.js`) bridging OpenAI `tools` and `tool_choice` schemas with Anthropic Claude (`tools` / `tool_use` / `tool_result`) and Google Gemini (`functionDeclarations` / `functionResponse`).
* **Resilience Engine & Model Fallback Chains:** Added provider circuit breaker (`src/engine/resilience.js`) with automatic failover (e.g. `claude-3-5-sonnet` -> `gpt-4o` -> `gemini-1.5-pro`) on 429 rate limits or upstream 5xx errors, returning `X-Fallback-Applied: true` and `X-Served-By-Model` headers.
* **Universal Embeddings Endpoint (`POST /v1/embeddings`):** Implemented standard OpenAI embeddings route (`src/routes/embeddings.js`) with upstream adapters for OpenAI and Gemini, plus built-in zero-config deterministic 1536-dimensional L2-normalized vectors for offline development.
* **Multi-Key Load Balancing with Cooldown:** Added `KeyPool` (`src/engine/key-pool.js`) supporting comma-separated API keys with automatic temporary cooldown on 429/401 responses.
* **Virtual Models & Semantic Aliases:** Added `ModelAliasRegistry` (`src/engine/aliases.js`) enabling semantic model aliases (`fast`, `smart`, `reasoning`, `code`, `vision`) with dynamic discovery in `/v1/models`.
* **Prompt Safety & PII Guardrails:** Added `Guardrails` (`src/engine/guardrails.js`) scanning messages for leaked credentials (OpenAI, Anthropic, GitHub, AWS, private keys), SSNs, and credit cards with configurable redaction or blocking.
* **Financial Token Valuation & Cost Tracking:** Integrated real-time pricing calculation (`src/engine/cost.js`) returning `X-Token-Cost-USD` headers and aggregating costs in `/v1/metrics`.
* **Cyberpunk Edge Gateway Web Dashboard:** Embedded zero-dependency live UI (`public/index.html`) accessible at `/dashboard` and `/` with real-time telemetry, model playground, provider health badges, and cache management.
* **Expanded Verification Suite:** Increased test suite from 55 to 82 automated tests across 19 test suites with 100% pass rate.

**[Pruned]:** Removed unused `nodemon` dev dependency.

## [2.0.0] - 2026-11-01
### Major Evolution & Architecture Modernization
* **Universal Multi-Provider Gateway:** Architected a modular provider translation layer supporting OpenAI, Anthropic Claude (\/v1/messages\), Google Gemini (\generateContent\), Ollama (\/api/chat\), DeepSeek, Groq, Mistral, and Together AI with intelligent model-prefix routing.
* **Native SSE Streaming Engine:** Implemented real-time token streaming (\stream: true\) with cross-provider chunk translation into standard OpenAI \chat.completion.chunk\ Server-Sent Events.
* **Models Discovery API:** Added \GET /v1/models\ and \GET /v1/models/:model\ returning unified catalogs across all upstream providers for seamless Cursor, LangChain, and OpenWebUI discovery.
* **In-Memory Semantic Caching:** Integrated high-performance SHA-256 LRU cache with TTL, returning sub-millisecond cached responses with \X-Cache: HIT\ and supporting \X-Cache-Bypass\.
* **Security & Token-Bucket Rate Limiter:** Added optional \ONE_API_KEY\ Bearer authentication and rolling window rate limiter (\RATE_LIMIT_RPM\) to protect upstream budgets.
* **Real-Time Telemetry & Observability:** Added \/v1/metrics\ and \/health/detailed\ tracking request throughput, status codes, latency histograms, and token accounting.
* **Zero-Config Smart Fallback:** Embedded local generator fallback so the gateway runs out-of-the-box with zero mandatory external API keys for offline dev and CI/CD pipelines.
* **Hot-Path Precision:** Eliminated timestamp drift and clock regression in completions by computing exact unix seconds from \Date.now()\.
* **Comprehensive Test Suite:** Expanded test suite to 55 tests across 12 test suites covering streaming, models, caching, auth, provider translation, and tokenization.

## [1.1.37] - 2026-10-29
### Changed
* **[Lifecycle]:** Audited recent BOLT optimization (replacing object destructuring on req.body with explicit property access and caching messages length). Ran `depcheck` and `find-unused-exports` confirming zero entropy. Verified tests passing. Safely bumped minor/patch versions of transitive dependencies.

## [1.1.36] - 2026-10-27
**[Optimized]:** Reduced request processing overhead by replacing object destructuring on req.body with explicit property access and caching messages length.
**[Fixed]:** Corrected a test cleanup bug in `tests/api.test.js` where `Date.now` was mocked but not properly restored, preventing potential flakiness in the test suite.

**[Fixed]:** Reduced `express.json` payload limit to `512kb` to prevent Denial of Service attacks via massive payloads.
**[Optimized]:** Removed redundant `model.length > 0` check in `isValidModel`.
**[Optimized]:** Replaced crypto.randomUUID with a faster ID generator and cached Date.now() timestamp in the completions route.
### Changed
* **[Lifecycle]:** Audited recent BOLT optimizations (hot-path property access and timestamp serialization). Ran `depcheck` and `find-unused-exports` confirming zero entropy. Verified tests passing, no patch/minor updates required.

## [1.1.35] - 2026-10-24
### Changed
* **[Performance]:** Optimized hot-path property access in `/v1/chat/completions` and switched to `Math.trunc` for timestamp serialization to improve throughput.

## [1.1.34] - 2026-10-24
### Security
* **[DoS Mitigation]:** Reduced `express.json` payload limit from 10mb to 1mb to prevent memory exhaustion and Denial of Service attacks (#129).
* **[CORS Hardening]:** Fixed insecure permissive CORS default by defaulting `corsOptions.origin` to `false` when `ALLOWED_ORIGINS` is not defined (#127).
* **[Information Leakage]:** Masked raw error objects in generic error handler logging to prevent leaking internal stack traces and paths (#124).

### Changed & Code Health
* **[Refactoring]:** Extracted repetitive error buffer instantiation into `createErrorBuffer(message)` utility function (#128).
* **[Clean Syntax]:** Refactored request body property extraction with object destructuring in `src/index.js` (#131).

### Testing
* Added multi-turn conversation test suite in `/v1/chat/completions` (#132).
* Added edge case test for `heavyComputation` with negative iterations (#122).
* Added test assertions for non-string model values and invalid message object schemas (#125, #126).

## [1.1.33] - 2026-05-16
### Changed
* **[Lifecycle]:** Safely bumped dependencies via npm update. Verified baseline tests pass. Zero dead code was pruned.

## [1.1.32] - 2026-05-12
### Changed
* **[Performance]:** Converted `compression()` from a global middleware to a route-specific middleware on the `/v1/chat/completions` endpoint. This prevents unhandled routes (404s) and lightweight responses from incurring unnecessary CPU overhead and memory allocation for compression.

## [1.1.31] - 2026-05-04
### Changed
* **[Performance]:** Moved the `cors()` middleware to be above `helmet()` in the global middleware stack. This allows `OPTIONS` preflight requests to be intercepted and resolved immediately by `cors`, bypassing unnecessary security header processing. Also, consolidated the `res.setHeader` calls in the JSON error handler.

## [1.1.30] - 2026-05-02
### Changed
* **[Performance]:** Configured `cors` middleware with a high `maxAge` (86400) to instruct browsers to cache preflight `OPTIONS` requests, reducing redundant network traffic, API latency, and backend CPU overhead.

## [1.1.29] - 2026-05-01
### Changed
* **[Security & Performance]:** Fixed an issue where high-frequency endpoints bypassing global middlewares leaked the `X-Powered-By` framework identifier. Globally disabled the header during application initialization, successfully mitigating the leak and saving CPU overhead across all requests. Zero dead code was pruned.

## [1.1.28] - 2026-04-30
### Changed
* **[Reliability & Security]:** Gracefully handle Express body-parser 4xx client errors (`charset.unsupported`, `encoding.unsupported`, `request.aborted`) by returning explicit 415 or 400 JSON responses instead of falling through to the generic 500 error handler. Precomputed standard JSON responses to optimize error paths. Zero dead code pruned.

## [1.1.27] - 2026-04-29
### Changed
- Optimized `/v1/chat/completions` parsing and validation loops.

## [1.1.26] - 2026-04-28
### Changed
* **[Reliability]:** Fixed an issue in `heavyComputation` where the L1 cache was incorrectly returning false cache hits when `undefined` was passed as a parameter. The cache is now properly initialized with a unique `Symbol`. Zero dead code pruned.

## v1.1.25 - 2026-04-27
### Changed
- **Performance:** Moved the `/health` endpoint above `helmet()` and `cors()` middlewares, saving significant CPU cycle overhead on load balancer pings by skipping unnecessary security header injections and CORS processing for this specific endpoint. No dead code pruned.

## v1.1.24 - 2026-04-25
### Changed
- **Security/Performance:** Modified the `express.json()` middleware to act as a route-specific middleware on `/v1/chat/completions` rather than globally. This prevents unnecessary JSON parsing for non-existent endpoints (like 404 routes), mitigating potential CPU exhaustion DoS vectors from large arbitrary payloads.


## [1.1.23] - 2026-04-24
### Performance
- Optimized validation functions (`isValidModel`, `isValidMessagesArray`, `isValidMessage`) to use faster, explicit type and equality checks instead of object coercions. This improves throughput during payload validation loops.

## [1.1.22] - 2026-04-24
### Changed
* **[Performance & Security]:** Extracted duplicate Content-Type header assignments into a single global middleware, reducing repeated calls. Mitigated potential XSS risk in 404 handler by removing reflected `req.path` and optimized it by replacing dynamic serialization with a precomputed, static Buffer.

## [1.1.21] - 2026-04-22
### Changed
* **[Performance]:** Pre-stringified static JSON mock structures to reduce serialization overhead during API responses. Zero dead code pruned.
## [1.1.20] - 2026-04-22
### Changed
* **[Performance]:** Verified BOLT's optimization extracting static error and health response objects into frozen module-level constants. Zero dead code pruned.

## [1.1.19] - 2026-04-21
### Changed
* **[Performance]:** Extracted static error responses into frozen module-level constants to prevent redundant memory allocations and garbage collection pressure across API routes. Zero dead code pruned.


## [1.1.18] - 2026-04-20
### Changed
* **[Performance]:** Extracted static error and health response objects into frozen module-level constants to prevent redundant memory allocations and garbage collection pressure across API routes.

## [1.1.17] - 2026-04-20
### Changed
* **[Performance]:** Extracted static mock response objects (`MOCK_CHOICES` and `MOCK_USAGE`) into frozen module-level constants to avoid redundant memory allocations and garbage collection pressure on every `/v1/chat/completions` request. Zero dead code was pruned.

## [1.1.16] - 2026-04-19
### Changed
* **[Performance]:** Moved the `/health` endpoint above heavy global middlewares (`express.json()` and `compression()`) to avoid redundant parsing overhead, reducing CPU usage and latency for simple health checks. Zero dead code was pruned.

## [1.1.12] - 2026-04-16
### Changed
* **[Developer Experience]:** Fixed `benchmarks/run.js` to delegate iteration and reporting to the target benchmark functions, avoiding redundant execution and inaccurate timing results.

## [v1.1.7] - 2026-04-03
### Changed
* **[Lifecycle]:** Safely bumped `minimatch` and `path-to-regexp` minor/patch versions. Verified baseline tests pass. Zero dead code was pruned as the codebase remains highly optimized following previous improvements.

## [v1.1.6] - 2026-04-03
### Changed
* **[Performance]:** Disabled Express ETag generation globally to save CPU cycles and reduce latency, as generating MD5 hashes for purely dynamic LLM JSON API responses is unnecessary overhead. Zero unused files pruned.

## [v1.1.5] - 2026-04-03
### Changed
* **[Lifecycle]:** Safely bumped `dotenv` dependency to version `17.4.0`. No dead code was pruned as the codebase remains highly optimized following previous improvements.

## [v1.1.4] - 2026-04-02
### Changed
* **[Reliability]:** Added `server.closeIdleConnections()` and `server.closeAllConnections()` to the Express server shutdown sequence to speed up process termination by explicitly severing inactive keep-alive connections rather than waiting for them to naturally time out. No dead code pruned.

## [v1.1.3] - 2026-04-01
### Changed
* **[Performance]:** Replaced traditional `for` loop with a `for...of` loop in the `/v1/chat/completions` API payload validation to improve V8 execution speed and code readability.

## [v1.1.2] - 2026-03-31
### Changed
* **[Lifecycle]:** Verified JULES/BOLT's optimization replacing `.has()` and `.get()` with a single `.get()` in `heavyComputation`. No dead code found to prune. Bumped patch version for release.

## [v1.1.1] - 2026-03-30
### Changed
* **[Performance]:** Optimized cache Map lookups in `heavyComputation` by combining `.has()` and `.get()` into a single `.get()` call with an `undefined` check, reducing hash lookup overhead.


## [v1.1.0] - 2024-06-21
### Added
* **[Performance]:** Added response compression middleware (gzip/deflate) to reduce bandwidth and latency.

### Fixed
* **[QA]:** Added `compression` mock to `tests/test.js` to ensure the module loads properly in restricted environments.

## [1.1.8] - 2026-04-03
* **Dependencies:** Safely bumped patch version of `dotenv` dependency and verified survival. No regressions found, zero dead code pruned.

## [1.1.9] - 2026-04-09
### Changed
* **[Reliability]:** Safely skip generic error handlers if response headers are already sent, preventing `ERR_HTTP_HEADERS_SENT` application crashes. Zero dead code was pruned.

## [1.1.10] - 2026-04-09
### Changed
* **[Maintainability]:** Extracted complex boolean conditionals used to validate the API payloads into standalone helper functions, improving readability and testability. Zero dead code was pruned.

## [1.1.11] - 2026-04-10
### Changed
* **[Lifecycle]:** Safely bumped patch version of `dotenv` dependency and verified survival. No regressions found, zero dead code pruned.

## [1.1.14] - 2026-04-17
### Changed
* **[Lifecycle]:** Pruned unused `performance` import in `benchmarks/run.js` following the iteration execution delegation optimization.

## [1.1.15] - 2026-04-18
### Changed
* **[Performance]:** Optimized test module mock loading in `tests/test.js` by utilizing a persistent `Set` for O(1) lookup performance.

## [Unreleased]
### Changed
* **[Fixed]:** Fixed IP Proxy Trust Security Vulnerability by configuring Express to securely resolve client IP from the first upstream proxy using `app.set('trust proxy', 1)`.

## [1.1.38] - 2026-10-30
### Changed
* **[Security]:** Fixed generic error handler logging to securely log the full error object internally via `console.error` for debuggability, without leaking the stack traces in HTTP JSON responses.

## [1.1.36] - 2026-10-27
### Changed
* **[Fixed]:** Reduced `express.json` payload limit to `512kb` to prevent Denial of Service attacks via massive payloads.
* **[Optimized]:** Conditionally apply compression middleware to improve throughput when disabled, while preserving default enabled behavior.
* **[Fixed]:** Fixed shared state mutation in tests by correctly restoring `Date.now` in `tests/api.test.js`.
* **[Pruned]:** Removed obsolete `crypto.randomUUID` test mock as the application no longer uses it for ID generation.
* **[Lifecycle]:** Safely bumped dependencies `compression`, `express`, and `helmet` to latest minor/patch versions. Deferred major update of `dotenv`. No unused dependencies found.
**[Fixed]:** Prevented memory exhaustion DoS vulnerability in `/v1/embeddings` by enforcing a maximum value of 10000 on the `dimensions` parameter.
