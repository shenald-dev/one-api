// Gateway Telemetry & Performance Metrics Collector (O(1) Circular Ring Buffer)

class MetricsCollector {
  constructor(options = {}) {
    this.startTime = Date.now();
    this.requests = {
      total: 0,
      active: 0,
      success: 0,
      clientError: 0,
      serverError: 0
    };
    this.maxLatencyHistory = options.maxLatencyHistory || 500;
    this.latencies = new Float64Array(this.maxLatencyHistory);
    this.latencyWriteIndex = 0;
    this.latencyCount = 0;
    this.latencySum = 0;

    this.tokens = {
      prompt: 0,
      completion: 0,
      total: 0,
      total_cost_usd: 0,
      cost_saved_usd: 0
    };

    this.cacheTiers = {
      exact: 0,
      semantic: 0,
      miss: 0
    };

    this.routing = {
      hedgesTriggered: 0,
      hedgesWon: 0,
      cascades: 0
    };

    this.governance = {
      loopsBlocked: 0
    };
  }

  _recordLatency(durationMs) {
    if (this.latencyCount >= this.maxLatencyHistory) {
      this.latencySum -= this.latencies[this.latencyWriteIndex];
    } else {
      this.latencyCount++;
    }
    this.latencies[this.latencyWriteIndex] = durationMs;
    this.latencySum += durationMs;
    this.latencyWriteIndex = (this.latencyWriteIndex + 1) % this.maxLatencyHistory;
  }

  middleware() {
    return (req, res, next) => {
      this.requests.total++;
      this.requests.active++;
      const start = Date.now();

      let settled = false;
      const finalize = () => {
        if (settled) return;
        settled = true;
        this.requests.active = Math.max(0, this.requests.active - 1);
        const duration = Math.max(0, Date.now() - start);

        this._recordLatency(duration);

        if (res.statusCode >= 200 && res.statusCode < 400) {
          this.requests.success++;
        } else if (res.statusCode >= 400 && res.statusCode < 500) {
          this.requests.clientError++;
        } else if (res.statusCode >= 500) {
          this.requests.serverError++;
        }
      };

      res.on('finish', finalize);
      res.on('close', finalize);

      next();
    };
  }

  recordTokens(promptTokens = 0, completionTokens = 0, costUsd = 0) {
    this.tokens.prompt += promptTokens;
    this.tokens.completion += completionTokens;
    this.tokens.total += promptTokens + completionTokens;
    if (costUsd > 0) {
      this.tokens.total_cost_usd = Number((this.tokens.total_cost_usd + costUsd).toFixed(6));
    }
  }

  recordCacheTier(tier) {
    const normalized = String(tier || '').toLowerCase();
    if (normalized === 'exact') {
      this.cacheTiers.exact++;
    } else if (normalized === 'semantic') {
      this.cacheTiers.semantic++;
    } else if (normalized === 'miss') {
      this.cacheTiers.miss++;
    }
  }

  recordHedge(won = false) {
    this.routing.hedgesTriggered++;
    if (won) {
      this.routing.hedgesWon++;
    }
  }

  recordCascade() {
    this.routing.cascades++;
  }

  recordLoopBlocked() {
    this.governance.loopsBlocked++;
  }

  recordCostSavings(usd = 0) {
    const numeric = Number(usd);
    if (numeric > 0) {
      this.tokens.cost_saved_usd = Number((this.tokens.cost_saved_usd + numeric).toFixed(6));
    }
  }

  getSnapshot() {
    const uptimeSec = Math.trunc((Date.now() - this.startTime) / 1000);
    const avgLatency = this.latencyCount > 0
      ? parseFloat((this.latencySum / this.latencyCount).toFixed(2))
      : 0;

    return {
      uptime_seconds: uptimeSec,
      requests: { ...this.requests },
      latency: {
        avg_ms: avgLatency,
        samples: this.latencyCount
      },
      tokens: { ...this.tokens },
      cache_tiers: { ...this.cacheTiers },
      routing: { ...this.routing },
      governance: { ...this.governance }
    };
  }

  reset() {
    this.requests = { total: 0, active: 0, success: 0, clientError: 0, serverError: 0 };
    this.latencies.fill(0);
    this.latencyWriteIndex = 0;
    this.latencyCount = 0;
    this.latencySum = 0;
    this.tokens = { prompt: 0, completion: 0, total: 0, total_cost_usd: 0, cost_saved_usd: 0 };
    this.cacheTiers = { exact: 0, semantic: 0, miss: 0 };
    this.routing = { hedgesTriggered: 0, hedgesWon: 0, cascades: 0 };
    this.governance = { loopsBlocked: 0 };
  }
}

const metricsCollector = new MetricsCollector();
module.exports = metricsCollector;
