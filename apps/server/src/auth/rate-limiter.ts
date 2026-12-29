export const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_AUTH_RATE_LIMIT_MAX_FAILURES = 5;
export const DEFAULT_AUTH_RATE_LIMIT_MAX_IPS = 4096;
export const MAX_AUTH_RATE_LIMIT_KEY_CHARS = 128;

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

function normalizeRateLimitKey(rawIp: string): string {
  const trimmed = rawIp.trim();
  if (trimmed.length === 0) {
    return "unknown";
  }
  return trimmed.length > MAX_AUTH_RATE_LIMIT_KEY_CHARS
    ? trimmed.slice(0, MAX_AUTH_RATE_LIMIT_KEY_CHARS)
    : trimmed;
}

/**
 * Per-IP sliding-window brute-force limiter for failed Bearer token attempts.
 * - Bounds bucket key length (`<= 128` chars);
 * - Caps per-IP timestamp history strictly to `<= maxFailures`;
 * - Caps tracked IP count strictly to `<= maxTrackedIps` (default `4096`) with
 *   expired-bucket sweep + LRU eviction.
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
    if (!Number.isInteger(this.maxFailures) || this.maxFailures < 1) {
      throw new RangeError(
        `Invalid maxFailures: ${String(this.maxFailures)} (expected integer >= 1)`,
      );
    }
    if (!Number.isInteger(this.maxTrackedIps) || this.maxTrackedIps < 1) {
      throw new RangeError(
        `Invalid maxTrackedIps: ${String(this.maxTrackedIps)} (expected integer >= 1)`,
      );
    }
    this.now = options.now ?? (() => Date.now());
  }

  get trackedIpCount(): number {
    return this.buckets.size;
  }

  getBucketSize(ip: string): number {
    const key = normalizeRateLimitKey(ip);
    return this.buckets.get(key)?.length ?? 0;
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
    if (existing.length > this.maxFailures) {
      existing.splice(0, existing.length - this.maxFailures);
    }
    return existing;
  }

  check(ip: string): AuthRateLimitStatus {
    const key = normalizeRateLimitKey(ip);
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
    const key = normalizeRateLimitKey(ip);
    const nowMs = this.now();
    const active = this.pruneKey(key, nowMs);

    if (active.length === 0 && !this.buckets.has(key)) {
      if (this.buckets.size >= this.maxTrackedIps) {
        // First sweep expired buckets before evicting the oldest tracked IP.
        for (const candidateKey of this.buckets.keys()) {
          this.pruneKey(candidateKey, nowMs);
          if (this.buckets.size < this.maxTrackedIps) {
            break;
          }
        }
        while (this.buckets.size >= this.maxTrackedIps) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey === undefined) {
            break;
          }
          this.buckets.delete(oldestKey);
        }
      }
      const created = [nowMs];
      this.buckets.set(key, created);
      return {
        blocked: false,
        retryAfterSec: 0,
        failuresInWindow: created.length,
      };
    }

    const wasAlreadyAtLimit = active.length >= this.maxFailures;
    if (active.length >= this.maxFailures) {
      active.splice(0, active.length - this.maxFailures + 1);
    }
    active.push(nowMs);

    // Refresh insertion order for LRU eviction.
    this.buckets.delete(key);
    this.buckets.set(key, active);

    if (!wasAlreadyAtLimit) {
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
