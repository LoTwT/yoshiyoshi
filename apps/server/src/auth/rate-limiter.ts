export const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_AUTH_RATE_LIMIT_MAX_FAILURES = 5;
export const DEFAULT_AUTH_RATE_LIMIT_MAX_IPS = 4096;

export interface AuthRateLimiterOptions {
  readonly windowMs?: number;
  readonly maxFailures?: number;
  readonly maxTrackedIps?: number;
  readonly now?: () => number;
}

export interface AuthRateLimitStatus {
  readonly blocked: boolean;
  readonly retryAfterSec: number;
  readonly failuresInWindow: number;
}

/**
 * Per-IP sliding-window brute-force limiter for failed Bearer token attempts.
 * Once `maxFailures` failed attempts occur within `windowMs`, subsequent
 * attempts from that IP are rejected with HTTP 429 (`Retry-After`).
 */
export class SlidingWindowAuthRateLimiter {
  private readonly windowMs: number;
  private readonly maxFailures: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options: AuthRateLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS;
    this.maxFailures =
      options.maxFailures ?? DEFAULT_AUTH_RATE_LIMIT_MAX_FAILURES;
    this.maxTrackedIps =
      options.maxTrackedIps ?? DEFAULT_AUTH_RATE_LIMIT_MAX_IPS;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneKey(key: string, nowMs: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing) {
      return [];
    }
    const cutoff = nowMs - this.windowMs;
    let firstValidIdx = 0;
    while (
      firstValidIdx < existing.length &&
      existing[firstValidIdx]! <= cutoff
    ) {
      firstValidIdx += 1;
    }
    if (firstValidIdx >= existing.length) {
      this.buckets.delete(key);
      return [];
    }
    if (firstValidIdx > 0) {
      existing.splice(0, firstValidIdx);
    }
    return existing;
  }

  check(ip: string): AuthRateLimitStatus {
    const key = ip.trim() || "unknown";
    const nowMs = this.now();
    const active = this.pruneKey(key, nowMs);
    if (active.length < this.maxFailures) {
      return {
        blocked: false,
        retryAfterSec: 0,
        failuresInWindow: active.length,
      };
    }
    const oldest = active[0]!;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + this.windowMs - nowMs) / 1000),
    );
    return {
      blocked: true,
      retryAfterSec,
      failuresInWindow: active.length,
    };
  }

  recordFailure(ip: string): AuthRateLimitStatus {
    const key = ip.trim() || "unknown";
    const nowMs = this.now();
    const active = this.pruneKey(key, nowMs);

    if (active.length === 0 && !this.buckets.has(key)) {
      if (this.buckets.size >= this.maxTrackedIps) {
        // First try sweeping expired buckets before evicting oldest tracked IP.
        for (const candidateKey of this.buckets.keys()) {
          this.pruneKey(candidateKey, nowMs);
          if (this.buckets.size < this.maxTrackedIps) {
            break;
          }
        }
        if (this.buckets.size >= this.maxTrackedIps) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) {
            this.buckets.delete(oldestKey);
          }
        }
      }
      const created = [nowMs];
      this.buckets.set(key, created);
      const blocked = created.length > this.maxFailures;
      return {
        blocked,
        retryAfterSec: blocked ? Math.max(1, Math.ceil(this.windowMs / 1000)) : 0,
        failuresInWindow: created.length,
      };
    }

    active.push(nowMs);
    // Refresh insertion order for LRU eviction
    this.buckets.delete(key);
    this.buckets.set(key, active);

    if (active.length <= this.maxFailures) {
      return {
        blocked: false,
        retryAfterSec: 0,
        failuresInWindow: active.length,
      };
    }

    const oldest = active[0]!;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + this.windowMs - nowMs) / 1000),
    );
    return {
      blocked: true,
      retryAfterSec,
      failuresInWindow: active.length,
    };
  }
}
