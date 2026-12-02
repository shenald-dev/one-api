// In-Memory Sliding Window Rate Limiter with Bounded LRU & Lazy TTL Sweep

class RateLimiter {
  constructor(requestsPerMinute = 0, options = {}) {
    this.rpm = requestsPerMinute;
    this.windowMs = options.windowMs || 60 * 1000;
    this.maxClients = options.maxClients || 10000;
    this.sweepIntervalMs = options.sweepIntervalMs || this.windowMs;
    this.clients = new Map();
    this.lastSweep = Date.now();
    this.evictions = 0;
    this.totalChecks = 0;
    this.totalBlocked = 0;
  }

  _sweepExpired(now) {
    const windowStart = now - this.windowMs;
    for (const [key, timestamps] of this.clients.entries()) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= windowStart) {
        this.clients.delete(key);
      }
    }
    this.lastSweep = now;
  }

  isRateLimited(clientId) {
    if (this.rpm <= 0) return false;

    const now = Date.now();
    this.totalChecks++;

    if (now - this.lastSweep >= this.sweepIntervalMs) {
      this._sweepExpired(now);
    }

    let timestamps = this.clients.get(clientId);
    if (timestamps) {
      // Refresh LRU position
      this.clients.delete(clientId);
      this.clients.set(clientId, timestamps);
    } else {
      if (this.clients.size >= this.maxClients) {
        const oldestKey = this.clients.keys().next().value;
        this.clients.delete(oldestKey);
        this.evictions++;
      }
      timestamps = [];
      this.clients.set(clientId, timestamps);
    }

    const windowStart = now - this.windowMs;
    let startIndex = 0;
    while (startIndex < timestamps.length && timestamps[startIndex] <= windowStart) {
      startIndex++;
    }
    if (startIndex > 0) {
      timestamps.splice(0, startIndex);
    }

    if (timestamps.length >= this.rpm) {
      this.totalBlocked++;
      return true;
    }

    timestamps.push(now);
    return false;
  }

  check(clientId) {
    const limited = this.isRateLimited(clientId);
    return {
      allowed: !limited,
      limited,
      remaining: this.getRemaining(clientId),
      limit: this.rpm
    };
  }

  getRemaining(clientId) {
    if (this.rpm <= 0) return Infinity;
    const timestamps = this.clients.get(clientId);
    if (!timestamps) return this.rpm;

    const windowStart = Date.now() - this.windowMs;
    let validCount = 0;
    for (let i = timestamps.length - 1; i >= 0; i--) {
      if (timestamps[i] > windowStart) validCount++;
      else break;
    }

    return Math.max(0, this.rpm - validCount);
  }

  getStats() {
    return {
      rpm: this.rpm,
      windowMs: this.windowMs,
      activeClients: this.clients.size,
      maxClients: this.maxClients,
      evictions: this.evictions,
      totalChecks: this.totalChecks,
      totalBlocked: this.totalBlocked
    };
  }

  reset() {
    this.clients.clear();
    this.evictions = 0;
    this.totalChecks = 0;
    this.totalBlocked = 0;
    this.lastSweep = Date.now();
  }
}

module.exports = RateLimiter;
