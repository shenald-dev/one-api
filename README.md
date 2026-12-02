<div align="center">
  <img src="assets/logo.png" alt="one-api Logo" width="250" />

  <br/>

  <h1>one-api</h1>
  <p><b>Universal Edge LLM Gateway &amp; Distributed Agent Runtime — v4.0.0</b></p>
  <i>One API to rule them all. Route across OpenAI, Anthropic, Google Gemini, DeepSeek, Groq, Mistral, xAI, Perplexity, Together, and Ollama through a single OpenAI-compatible gateway with Thompson-Sampling adaptive routing, TTFT request hedging, 64-bit SimHash + LSH semantic caching, scoped virtual keys, structured output cascade, MCP 2025-11-25 Streamable HTTP, and Agent2Agent (A2A).</i>

  <br/>

  [![Release](https://img.shields.io/github/v/release/shenald-dev/one-api?color=blue)](https://github.com/shenald-dev/one-api/releases/tag/v4.0.0)
  [![NPM Version](https://img.shields.io/npm/v/@shenald/one-api?color=cb3837&logo=npm)](https://www.npmjs.com/package/@shenald/one-api)
  [![NPM Downloads](https://img.shields.io/npm/dt/@shenald/one-api?color=00d4ff&logo=npm)](https://www.npmjs.com/package/@shenald/one-api)
  [![GitHub Stars](https://img.shields.io/github/stars/shenald-dev/one-api?style=social)](https://github.com/shenald-dev/one-api/stargazers)
  [![Node.js](https://img.shields.io/badge/Node.js-18+-green.svg)](https://nodejs.org)
  [![MCP](https://img.shields.io/badge/MCP-2025--11--25%20Streamable%20HTTP-blueviolet.svg)](https://modelcontextprotocol.io)
  [![A2A](https://img.shields.io/badge/A2A-Protocol%200.2.5-ff6b35.svg)](https://google.github.io/A2A/)
  [![License: GPL-3.0](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
  [![Tests](https://img.shields.io/badge/Tests-156%20Passing-brightgreen.svg)]()
</div>

---

## Table of Contents
- [Overview](#-overview)
- [Quick Start (< 60s)](#-quick-start--60s)
- [v4.0.0 Breakthrough Innovations](#-v400-breakthrough-innovations)
- [System Architecture](#-system-architecture)
- [Supported Providers & Virtual Aliases](#-supported-providers--virtual-aliases)
- [Empirical Performance Benchmarks](#-empirical-performance-benchmarks)
- [CLI Experience & System Doctor](#-cli-experience--system-doctor)
- [API Reference](#-api-reference)
- [Docker Deployment](#-docker-deployment)
- [Configuration Reference](#️-configuration-reference)
- [Client SDK Integration](#-client-sdk-integration)
- [Development & Testing](#-development--testing)
- [License](#-license)

---

## Overview

`one-api` is a zero-build, lightweight, production-grade **Edge LLM Gateway & Distributed Agent Runtime** built for Node.js 18+. Point any OpenAI SDK, LangChain, Cursor, Claude Desktop, or A2A client at `one-api` and immediately gain:

- **Adaptive Complexity & Thompson-Sampling Bandit Routing (`model: "auto"`):** Scores prompt lexical/structural complexity in sub-milliseconds (`fast` / `smart` / `reasoning`) and samples Beta/Normal posteriors across `balanced`, `fastest`, `cheapest`, and `reliable` strategies.
- **TTFT-Triggered Hedged Requests:** Races a secondary candidate when primary Time-To-First-Response exceeds `HEDGE_DELAY_MS` under a strict token-bucket budget (`HEDGE_BUDGET_RATIO`), cleanly aborting the slower `AbortController`.
- **Multi-Tenant Virtual Keys & Runaway-Loop Breaker:** Timing-safe (`crypto.timingSafeEqual`) `sk-oa-...` virtual keys with model allowlists, sliding RPM/TPM limits, hard/soft USD budgets, and FNV-1a runaway agent loop protection.
- **Sub-Linear Tiered Hybrid Cache:** Tier 1 canonical SHA-256 exact LRU (`0.30µs` p50) + Tier 2 64-bit SimHash & 4-band LSH semantic cache (`135.7x` faster than O(N) linear scanning at N=2,000) + dedicated `/v1/embeddings` vector cache.
- **Quality-Gated Structured Output Cascade:** Pure-JS deterministic JSON repair (`repairJson`), JSON Schema validation (`validateJsonSchema`), refusal detection (`isRefusal`), and automatic fast-to-smart tier escalation.
- **Rolling-Window Stream DLP & Deferred SSE:** Tail-overlap rolling buffer catches secrets (`sk-`, `sk-ant-`, `ghp_`, `AIza`, `hf_`, `AKIA`, `eyJ`, PEM keys, cards, SSNs) split across arbitrary SSE chunks, with pre-connect stream fallback, stall watchdogs, and streaming token/cost metering.
- **MCP `2025-11-25` Streamable HTTP & Native A2A:** Stateful/stateless `GET`/`POST`/`DELETE /v1/mcp` (`Mcp-Session-Id`, DNS-rebinding Origin protection, async `tasks/*`) alongside `GET /.well-known/agent.json` and `POST /a2a` (`message/send`, `message/stream`, `tasks/get`, `tasks/cancel`).
- **Deterministic Flight Recorder & OTel GenAI:** Zero-allocation ring buffer storing sanitized `requestSnapshot` payloads for real `POST /v1/traces/:id/replay` diffing and `GET /v1/traces/export` with official OpenTelemetry `gen_ai.*` semantic conventions.

---

## Quick Start (< 60s)

### 1. Run Immediately via npx or Global Install
```bash
# Launch gateway immediately (zero config, built-in local fallback ready)
npx @shenald/one-api

# Or install globally
npm install -g @shenald/one-api
one-api start --port 3000
```

### 2. Or Clone & Run Locally
```bash
git clone https://github.com/shenald-dev/one-api.git
cd one-api
npm install
cp .env.example .env
npm start
```

### 3. Send Your First Adaptive Request
```bash
# Adaptive complexity + Thompson-sampling routing with fastest strategy
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "X-Routing-Strategy: fastest" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Explain zero-allocation ring buffers concisely."}]
  }'
```

```bash
# Real-time SSE streaming (bypasses gzip buffering automatically)
curl -N -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "fast",
    "messages": [{"role": "user", "content": "Count from 1 to 5."}],
    "stream": true
  }'
```

---

## v4.0.0 Breakthrough Innovations

### 1. Virtual Key Governance & Runaway-Loop Breaker (`src/engine/governance.js`, `src/routes/keys.js`)
- **Timing-Safe Master & Scoped Virtual Keys:** `ONE_API_KEY` and `sk-oa-...` virtual keys are verified via SHA-256 digests and `crypto.timingSafeEqual`.
- **Granular Guardrails per Key:** Enforce `models` allowlists (`["gpt-4.1-mini", "auto"]` or `"*"`), sliding-window `rpm` and `tpm`, hard `budgetUsd` caps (`402 budget_exceeded`), and `softBudgetUsd` warnings (`X-Budget-Warning: soft_limit_reached`, `X-Budget-Remaining-USD`).
- **Agent Runaway-Loop Breaker:** Computes FNV-1a signatures over `(model, messages, tool_calls)` in a bounded 60s rolling window (`LOOP_BREAKER_THRESHOLD`, default `6`). Repeating identical loop payloads return HTTP `429` (`code: "agent_runaway_loop"`), preventing infinite agent loops from draining upstream spend.

### 2. Adaptive Complexity & Thompson-Sampling Router + TTFT Hedging (`src/engine/adaptive-router.js`)
- **`model: "auto"` Routing:** `scoreComplexity()` inspects character length, turn count, markdown code fences, JSON blocks, reasoning keywords, `tools`, and `response_format` in microseconds, classifying requests into `fast`, `smart`, or `reasoning`.
- **Online Bayesian Bandits:** Each candidate maintains `(alpha, beta)` reliability Beta posteriors plus EMA latency, TTFT, variance, and cost estimates. `X-Routing-Strategy` (`balanced`, `fastest`, `cheapest`, `reliable`) weights utility sampling in real time.
- **TTFT Request Hedging:** Enable globally (`HEDGE_ENABLED=true`) or per request (`X-Hedge-Enabled: true`). If the primary candidate does not respond within `HEDGE_DELAY_MS` (default `350ms`) and the token-bucket budget (`HEDGE_BUDGET_RATIO`, default `0.10`) has tokens, a fallback candidate races in parallel. The winner cancels the loser via `AbortController` and emits `X-Hedged: true` and `X-Hedge-Winner`.

### 3. 64-bit SimHash + 4-Band LSH Tiered Hybrid Cache (`src/engine/cache.js`)
- **Tier 1 (Canonical Exact LRU):** Normalizes prompt whitespace, message roles, and key parameters (`temperature`, `max_tokens`, `top_p`, `tools`, `response_format`, `seed`, `stop`, `presence_penalty`, `frequency_penalty`) for `0.30µs` hits (`X-Cache: HIT`).
- **Tier 2 (Sub-Linear SimHash + LSH):** Maps Unicode NFD/CJK shingles into a 64-bit SimHash across four 16-bit LSH bands with 1-bit and weak 2-bit multi-probe lookup, reducing semantic miss/lookup cost from O(N) to O(1) (**135.7x speedup at N=2,000**) while verifying exact Jaccard similarity and system/tool context isolation.
- **Embedding Vector Cache:** `/v1/embeddings` caches dense vectors by `(model, input, dimensions)` via `getEmbedding` / `setEmbedding`.

### 4. Quality-Gated Structured Output & Cascade (`src/engine/structured.js`)
- **Deterministic JSON Repair:** `repairJson()` strips markdown code fences and surrounding prose, removes comments/trailing commas, converts Python/JS literals (`True`, `False`, `None`, `undefined`), and balances unclosed strings/braces/brackets.
- **Zero-Dependency JSON Schema Enforcement:** Validates `json_object` and `json_schema` against `type`, `required`, `properties`, `additionalProperties`, `items`, `enum`, `const`, `minLength`/`maxLength`, `minimum`/`maximum`, `pattern`, `anyOf`, and `oneOf`.
- **Smart-Tier Escalation:** If a fast-tier model produces an unrepairable JSON failure or safety refusal (`isRefusal`), `CASCADE_ENABLED=true` automatically escalates to a `smart` candidate and sets `X-Cascade-Applied: true`.

### 5. Rolling-Window Stream DLP & Resilient Streaming (`src/engine/guardrails.js`, `src/routes/completions.js`)
- **Split-Chunk Secret Redaction:** `createStreamGuardrail()` maintains a 128-char tail-overlap buffer (up to 4,096 chars for PEM blocks) that holds back only partial secret prefixes (`sk-`, `sk-ant-`, `ghp_`, `AIza`, `hf_`, `AKIA`, `eyJ`, `-----BEGIN`, card/SSN prefixes) while streaming safe text immediately and flushing cleanly on completion.
- **Deferred SSE & Stall Watchdog:** Delays `initSSE()` until the upstream stream emits its first chunk so pre-connect failures fall back seamlessly to backup providers. Enforces `STREAM_TIMEOUT_MS` mid-stream stall watchdogs and bypasses gzip compression for SSE.

### 6. Protocol Plane: MCP `2025-11-25` Streamable HTTP & Agent2Agent (`src/routes/mcp.js`, `src/mcp/server.js`, `src/routes/a2a.js`)
- **MCP Streamable HTTP (`2025-11-25`):** Supports `POST`, `GET`, and `DELETE` on `/v1/mcp` and `/mcp` with `Mcp-Session-Id` lifecycle, `MCP-Protocol-Version` negotiation (`2025-11-25` and `2024-11-05`), `Mcp-Method`/`Mcp-Name` header hints, Origin DNS-rebinding protection, and MCP Async Tasks (`tasks/get`, `tasks/result`, `tasks/cancel`, `tasks/list`).
- **Native A2A Gateway:** Exposes `GET /.well-known/agent.json` Agent Card discovery and `POST /a2a` JSON-RPC 2.0 (`message/send`, `message/stream`, `tasks/get`, `tasks/cancel`) with full `traceparent`, guardrails, and flight recording integration.

### 7. Deterministic Flight Recorder & OTel GenAI (`src/engine/flight-recorder.js`, `src/routes/traces.js`)
- Captures sanitized, PII-redacted `requestSnapshot` payloads on traces so `POST /v1/traces/:traceId/replay` re-executes the real prompt and returns side-by-side latency/cost/output diffs (`original`, `replayed`, `diff`).
- Exports OpenTelemetry spans via `GET /v1/traces/export` using official GenAI semantic conventions (`gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`).

---

## System Architecture

### End-to-End Dataflow (Mermaid)

```mermaid
flowchart LR
    Client["Clients, SDKs, MCP & A2A Agents"] --> Auth["Timing-Safe Auth & Virtual Keys (sk-oa-...)"]
    Auth --> Gov["Budget, RPM/TPM & Runaway-Loop Breaker"]
    Gov --> GuardIn["Neuro-Symbolic Input Guardrails"]
    GuardIn --> Router["Adaptive Complexity & Thompson-Bandit Router"]
    Router --> Cache{"Tiered Cache: Exact LRU -> SimHash LSH"}
    Cache -->|"HIT (EXACT / SEMANTIC)"| Resp["Client Response + OTel Trace"]
    Cache -->|"MISS"| Exec["TTFT Hedging, Retries & Circuit Breakers"]
    Exec --> Providers["Provider Mesh (OpenAI, Anthropic, Gemini, DeepSeek, Groq, Ollama)"]
    Providers --> Cascade["Structured JSON Repair, Schema Check & Smart Cascade"]
    Cascade --> StreamDLP["Rolling-Window Stream DLP & Token/Cost Metering"]
    StreamDLP --> Flight["Flight Recorder (OTel gen_ai.* & Replay Snapshots)"]
    Flight --> Planes["/v1/traces/export, /v1/mcp (2025-11-25), /a2a & /dashboard"]
    StreamDLP --> Resp
```

### Runtime Pipeline (ASCII)

```text
  HTTP / SSE / MCP (2025-11-25) / A2A
                  │
                  ▼
  ┌────────────────────────────────────────────────────────────────────┐
  │ 1. Auth & Governance: timingSafeEqual(ONE_API_KEY | sk-oa-...)     │
  │    -> Model allowlist, RPM/TPM, USD budget, FNV-1a Loop Breaker    │
  └────────────────────────────────────────────────────────────────────┘
                  │
                  ▼
  ┌────────────────────────────────────────────────────────────────────┐
  │ 2. Input Guardrails & Adaptive Bandit Router (model: "auto")       │
  │    -> Complexity scorer (fast/smart/reasoning) + Thompson Sampling │
  └────────────────────────────────────────────────────────────────────┘
                  │
                  ▼
  ┌────────────────────────────────────────────────────────────────────┐
  │ 3. Tiered Hybrid Cache                                             │
  │    -> Tier 1 SHA-256 Exact LRU (0.30µs)                            │
  │    -> Tier 2 64-bit SimHash + 4-Band LSH (42.6µs @ N=2,000)        │
  └──────────────────────┬──────────────────────────┬──────────────────┘
                         │ HIT                      │ MISS
                         ▼                          ▼
                ┌─────────────────┐   ┌────────────────────────────────┐
                │ Return + $0     │   │ 4. Provider Mesh & Hedging     │
                │ Cost Saved      │   │    -> Retry + Circuit Breaker  │
                └─────────────────┘   │    -> TTFT Hedge Race          │
                                      │    -> Structured Cascade       │
                                      └─────────────┬──────────────────┘
                                                    │
                                                    ▼
  ┌────────────────────────────────────────────────────────────────────┐
  │ 5. Rolling-Window Stream DLP + Cost Accounting + Flight Recorder   │
  │    -> Split-chunk secret redaction & OTel gen_ai.* / Replay Store  │
  └────────────────────────────────────────────────────────────────────┘
```

---

## Supported Providers & Virtual Aliases

| Provider | Example Models | Protocol & Auth |
| :--- | :--- | :--- |
| **OpenAI** | `gpt-4.1`, `gpt-4.1-mini`, `gpt-4o`, `o3`, `o4-mini` | Native REST + SSE (`stream_options: { include_usage: true }`) |
| **Anthropic** | `claude-sonnet-4`, `claude-3-7-sonnet`, `claude-3-5-sonnet`, `claude-haiku-4-5` | `/v1/messages` + Tool & `json_schema` translation + prompt-cache tokens |
| **Google Gemini** | `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.0-flash`, `gemini-1.5-pro` | `generateContent` / SSE via `x-goog-api-key` header + streaming `tool_calls` |
| **DeepSeek** | `deepseek-chat`, `deepseek-reasoner`, `deepseek-r1` | OpenAI-compatible upstream + cache-hit token pricing |
| **Groq Cloud** | `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`, `mixtral-8x7b-32768` | OpenAI-compatible upstream |
| **Mistral AI** | `mistral-large-latest`, `codestral-latest` | OpenAI-compatible upstream |
| **Together / xAI / Perplexity** | `grok-3`, `sonar-pro`, `sonar`, `together/*` | OpenAI-compatible upstream |
| **Ollama (Local)** | `ollama/llama3`, `ollama/qwen`, `ollama/mistral` | Native `/api/chat` with `tools`, `num_predict`, `top_p`, `format` |
| **Zero-Config Local** | Any model (when upstream key omitted) | Deterministic local generator + JSON Schema mock synthesis |

### Built-In Virtual Model Aliases
- `auto`: Adaptive complexity & Thompson-sampling router (`fast` / `smart` / `reasoning` tiers)
- `fast` -> `gpt-4o-mini` | `fast-next` -> `gpt-4.1-mini` | `flash` -> `gemini-2.5-flash`
- `smart` -> `claude-3-5-sonnet-20241022` | `smart-4` -> `claude-sonnet-4` | `frontier` -> `gpt-4.1`
- `reasoning` -> `deepseek-reasoner` | `reasoner-r1` -> `deepseek-r1` | `deep-think` -> `o3`
- `code` -> `claude-3-5-sonnet-20241022` | `vision` -> `gpt-4o`

---

## Empirical Performance Benchmarks

Measured via `npm run benchmark` (`benchmarks/gateway.bench.js`) on `one-api v4.0.0`:

| Component / Subsystem | Benchmark Metric | Result (p50 / p95 / p99) | Throughput / Gain |
| :--- | :--- | :--- | :--- |
| **Tier 1 Exact Cache (LRU)** | Canonical Exact Lookup | `0.30 µs` / `0.60 µs` / `0.90 µs` | **2,821,233 ops/sec** |
| **Tier 2 Semantic Cache (Hot)** | Fuzzy Match Lookup | `32.90 µs` / `73.20 µs` / `199.80 µs` | **22,802 ops/sec** |
| **Tier 2 SimHash + 4-Band LSH (N=2,000)** | Sub-Linear LSH vs O(N) Linear Scan | `42.60 µs` / `94.00 µs` / `145.00 µs` | **18,193 ops/sec (135.7x vs 134 ops/s)** |
| **Adaptive Bandit Router** | `scoreComplexity` + `selectCandidate` + `recordOutcome` | `6.60 µs` / `16.90 µs` / `33.30 µs` | **110,434 ops/sec** |
| **Structured Output Engine** | `repairJson` + `validateJsonSchema` | `16.50 µs` / `34.60 µs` / `73.00 µs` | **48,907 ops/sec** |
| **Neuro-Symbolic Guardrails** | Secret & Injection Scan | `1.10 µs` p50 / `4.50 µs` p99 | **630,271 scans/sec (47.24 MB/sec)** |
| **Flight Recorder Ingestion** | Circular Ring Buffer Write | `0.40 µs` p50 / `1.40 µs` p99 | **1,956,922 traces/sec (`0.51 µs/trace`)** |
| **OTel `gen_ai.*` Export** | 500 Spans / Batch Export | `0.152 ms` p50 / `1.875 ms` p99 | **1,916,286 spans/sec (3,832.6 batches/sec)** |
| **MCP Message Dispatch** | JSON-RPC 2.0 `tools/call` | `4.20 µs` p50 / `11.70 µs` p99 | **190,197 calls/sec** |
| **Memory Profile** | 51,000+ Operations Delta | `11.81 MB` -> `12.58 MB` Heap | **+0.77 MB Heap Delta** |
| **Automated Test Gauntlet** | `npm test` | **156 / 156 Passing** | **0 Failed, 0 Skipped** |

---

## CLI Experience & System Doctor

```bash
# Launch HTTP/SSE/MCP/A2A gateway on custom port
npx @shenald/one-api start --port 3000

# Launch MCP 2025-11-25 server on stdio (clean JSON-RPC stdout)
npx @shenald/one-api mcp

# Launch interactive terminal REPL with /auto, /json, /stats, /model
npx @shenald/one-api chat auto

# Run System Doctor (providers, bandit router, virtual keys, SimHash LSH, MCP/A2A readiness)
npx @shenald/one-api doctor

# Run the full 9-part empirical benchmark suite
npx @shenald/one-api benchmark

# Check version or help
one-api --version
one-api --help
```

### Interactive Chat REPL Slash Commands (`one-api chat`)
- `/auto [balanced|fastest|cheapest|reliable]` — Switch to adaptive `auto` routing with chosen strategy
- `/json` — Toggle structured JSON output mode (`response_format: { type: "json_object" }`)
- `/stats` — Print session turns, latency, tokens, cost, cache hits, hedge budget, and bandit posteriors
- `/model <name>` — Switch active model or alias
- `/models` — List virtual aliases and popular upstream models
- `/clear` / `/exit` — Reset conversation or quit

---

## API Reference

### 1. Chat Completions (`POST /v1/chat/completions`)
Supports OpenAI chat completions, `stream: true`, `tools`, `response_format` (`json_object` / `json_schema`), `seed`, `stop`, `presence_penalty`, `frequency_penalty`, and v4.0.0 routing headers:

- **Request Headers / Body Options:**
  - `model: "auto"` (or set `routing_strategy` in body)
  - `X-Routing-Strategy: balanced | fastest | cheapest | reliable`
  - `X-Adaptive-Routing: false` (disable adaptive routing per request)
  - `X-Hedge-Enabled: true` (race backup candidate after `HEDGE_DELAY_MS`)
  - `X-Allow-Semantic-Cache: true` / `X-Cache-Bypass: true`
- **Response Headers:**
  - `X-Served-By-Model`, `X-Token-Cost-USD`, `X-Routing-Tier`, `X-Complexity-Score`
  - `X-Cache` (`HIT` | `MISS`), `X-Cache-Type` (`SEMANTIC`), `X-Cache-Similarity`
  - `X-Hedged`, `X-Hedge-Winner` (`primary` | `hedge`), `X-Cascade-Applied`, `X-Fallback-Applied`
  - `X-Budget-Remaining-USD`, `X-Budget-Warning`, `X-Guardrails-Violated`, `X-Guardrails-Action`
  - `traceparent`, `X-Trace-Id`, `X-Request-Id`

```bash
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-oa-your-virtual-key" \
  -H "X-Routing-Strategy: reliable" \
  -H "X-Hedge-Enabled: true" \
  -d '{
    "model": "auto",
    "response_format": { "type": "json_object" },
    "messages": [{"role": "user", "content": "Return status ok in JSON."}]
  }'
```

### 2. Virtual Keys Management (`/v1/keys`)
Requires master key (`ONE_API_KEY`) or an `admin` role key when auth is enabled (`403 insufficient_permissions` for `developer` keys):

```bash
# Create a scoped virtual key (raw sk-oa-... key is returned once)
curl -X POST http://localhost:3000/v1/keys \
  -H "Authorization: Bearer $ONE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "agent-worker",
    "models": ["gpt-4.1-mini", "auto"],
    "rpm": 60,
    "tpm": 100000,
    "budgetUsd": 5.0,
    "softBudgetUsd": 4.0,
    "role": "developer"
  }'

# List masked keys and live window usage
curl http://localhost:3000/v1/keys -H "Authorization: Bearer $ONE_API_KEY"

# Revoke a virtual key by id
curl -X DELETE http://localhost:3000/v1/keys/<KEY_ID> -H "Authorization: Bearer $ONE_API_KEY"
```

### 3. Model Context Protocol (`2025-11-25` Streamable HTTP & Stdio)
Endpoints: `POST /v1/mcp`, `GET /v1/mcp`, `DELETE /v1/mcp` (and `/mcp`, `POST /mcp/messages`).
Headers: `Mcp-Session-Id`, `MCP-Protocol-Version` (`2025-11-25` or `2024-11-05`), optional `Mcp-Method` / `Mcp-Name`. Cross-origin requests from untrusted `Origin` headers are blocked with `403` DNS-rebinding protection.

```bash
# Initialize a Streamable HTTP session
curl -i -X POST http://localhost:3000/v1/mcp \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": { "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": { "name": "client", "version": "1.0.0" } }
  }'

# Terminate session
curl -X DELETE http://localhost:3000/v1/mcp -H "Mcp-Session-Id: <SESSION_ID>"
```

**Built-in MCP Tools:** `oneapi_chat_completion`, `oneapi_list_models`, `oneapi_evaluate_guardrails`, `oneapi_calculate_cost`, `oneapi_inspect_gateway`, `oneapi_get_traces`.
**Async Tasks:** `tools/call` with `params.task` (or `_meta.task`) + `tasks/get`, `tasks/result`, `tasks/cancel`, `tasks/list`.
**Resources & Prompts:** `oneapi://models`, `oneapi://metrics`, `oneapi://circuits`, `oneapi://traces/recent`; prompts `summarize_incident`, `optimize_model_choice`.

#### Stdio Configuration (`claude_desktop_config.json` / Cursor)
```json
{
  "mcpServers": {
    "one-api": {
      "command": "npx",
      "args": ["@shenald/one-api", "mcp"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "ANTHROPIC_API_KEY": "sk-ant-...",
        "GOOGLE_API_KEY": "AIza..."
      }
    }
  }
}
```

### 4. Agent2Agent (A2A) Protocol (`/.well-known/agent.json` & `/a2a`)
```bash
# Discover Agent Card (public)
curl http://localhost:3000/.well-known/agent.json

# Send synchronous A2A task (supports message/send, message/stream, tasks/get, tasks/cancel)
curl -X POST http://localhost:3000/a2a \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "message/send",
    "params": {
      "model": "auto",
      "message": { "role": "user", "parts": [{ "kind": "text", "text": "Summarize gateway health." }] }
    }
  }'
```

### 5. Flight Recorder Traces, Replay & OpenTelemetry GenAI Export
- `GET /v1/traces` — Filter by `limit`, `offset`, `model`, `provider`, `status`, `errorsOnly`, `slowThresholdMs`, `source`
- `GET /v1/traces/stats` — Live `p50`, `p90`, `p99`, `error_rate`, `avg_ttft_ms`
- `GET /v1/traces/:traceId` — Full trace record + microsecond spans + sanitized `requestSnapshot`
- `POST /v1/traces/:traceId/replay` — Replay stored snapshot against original or overridden `model` and return `original` vs `replayed` `diff`
- `GET /v1/traces/export` — Export OpenTelemetry `resourceSpans` with `gen_ai.*` attributes (`?limit=50`)

```bash
# Replay a captured trace on an alternate model
curl -X POST http://localhost:3000/v1/traces/<TRACE_ID>/replay \
  -H "Content-Type: application/json" \
  -d '{ "model": "claude-sonnet-4" }'

# Export OpenTelemetry GenAI spans
curl http://localhost:3000/v1/traces/export?limit=25
```

### 6. Models, Embeddings, Telemetry & Dashboard
- `GET /v1/models` & `GET /v1/models/:model` — Unified model & alias catalog (includes `auto` + live bandit stats)
- `POST /v1/embeddings` — OpenAI/Gemini/local 1536-dim embeddings with `X-Cache` vector caching
- `GET /v1/metrics` & `GET /health/detailed` — Throughput, cache tier hit counts, cost savings, bandit posteriors, governance summary, and circuit breakers
- `GET /health` — Zero-overhead health probe (`{"status":"ok"}`)
- `POST /v1/cache/clear` — Flush Tier 1 & Tier 2 caches
- `GET /dashboard` — Cyberpunk Glassmorphism Edge Dashboard with Bearer token `sessionStorage` auth, bandit posteriors, virtual key manager, A2A/MCP status, and interactive Trace Replay diff modal

---

## Docker Deployment

```bash
docker build -t shenald/one-api .
docker run -d \
  -p 3000:3000 \
  -e PORT=3000 \
  -e ONE_API_KEY=your-master-secret \
  -e ADAPTIVE_ROUTING_ENABLED=true \
  -e CACHE_ENABLED=true \
  -e OPENAI_API_KEY=sk-... \
  -e ANTHROPIC_API_KEY=sk-ant-... \
  -e GOOGLE_API_KEY=... \
  shenald/one-api
```

---

## Configuration Reference

See [`.env.example`](.env.example) for the complete template:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Gateway bind address and port |
| `ONE_API_KEY` | `""` | Master Bearer API key (`timingSafeEqual`) |
| `ONE_API_VIRTUAL_KEYS` | `""` | JSON array/map of pre-seeded scoped virtual keys (`sk-oa-...`) |
| `LOOP_BREAKER_THRESHOLD` | `6` | Identical prompt repeats in 60s before `429 agent_runaway_loop` |
| `ADAPTIVE_ROUTING_ENABLED` | `true` | Enable complexity + Thompson-sampling routing for `auto` |
| `HEDGE_ENABLED` | `false` | Enable TTFT-triggered hedged requests globally |
| `HEDGE_DELAY_MS` | `350` | Delay in ms before launching secondary hedged request |
| `HEDGE_BUDGET_RATIO` | `0.10` | Token-bucket hedge budget refill per call |
| `CASCADE_ENABLED` | `true` | Escalate invalid/refused `response_format` calls to smart tier |
| `REQUEST_TIMEOUT_MS` | `60000` | Upstream HTTP request timeout in ms |
| `STREAM_TIMEOUT_MS` | `60000` | Mid-stream idle/stall watchdog timeout in ms |
| `CACHE_ENABLED` / `SEMANTIC_CACHE_ENABLED` | `false` / `true` | Enable Tier 1 Exact LRU and Tier 2 SimHash + LSH cache |
| `SEMANTIC_CACHE_THRESHOLD` | `0.80` | Minimum Jaccard similarity for Tier 2 semantic hits |
| `GUARDRAILS_ENABLED` / `GUARDRAILS_ACTION` | `false` / `redact` | Enable secret/PII scanning (`redact` or `block`) |
| `GUARDRAILS_INJECTION_CHECK` | `false` | Enable heuristic prompt-injection detection |
| `FLIGHT_RECORDER_CAPACITY` | `1000` | Circular ring buffer capacity (`1` to `100000`) |
| `ALLOWED_ORIGINS` | `""` | Comma-separated CORS & MCP trusted origin allowlist |
| `RATE_LIMIT_RPM` | `0` | Per-IP sliding-window RPM limit (`0` = disabled) |

---

## Client SDK Integration

### OpenAI Node.js SDK
```typescript
import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.ONE_API_KEY || 'dummy-key',
  baseURL: 'http://localhost:3000/v1'
});

const response = await client.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: 'Design a rate limiter in TypeScript.' }],
  stream: true
});

for await (const chunk of response) {
  process.stdout.write(chunk.choices[0]?.delta?.content || '');
}
```

### Python SDK
```python
from openai import OpenAI

client = OpenAI(
    api_key="your-one-api-or-virtual-key",
    base_url="http://localhost:3000/v1"
)

response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Hello from Python!"}]
)
print(response.choices[0].message.content)
```

---

## Development & Testing

```bash
# Run the complete test suite (156 passing tests, 0 failures)
npm test

# Run the 9-part empirical benchmark suite
npm run benchmark

# Run system diagnostics
npm run doctor

# Start interactive terminal chat REPL
npm run chat
```

---

## License

GNU General Public License v3.0 (`GPL-3.0-or-later`). See [LICENSE](LICENSE) for details.
