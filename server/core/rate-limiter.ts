export type RateLimitScope = 'key' | 'member';
export type RateLimitDimension = 'rpm' | 'tpm';

export interface TokenBucketState {
  tokens: number;
  capacity: number;
  refillPerMs: number;
  lastRefillAt: number;
  lastAccessedAt: number;
}

export interface TokenBucketCheckResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

export interface ProxyRateLimitInput {
  apiKeyId: string;
  keyRpmLimit: number | null;
  keyTpmLimit: number | null;
  memberId: string | null;
  memberName?: string | null;
  memberRpmLimit: number | null;
  memberTpmLimit: number | null;
  estimatedInputTokens: number;
  now?: number;
}

export type ProxyRateLimitResult =
  | {
      allowed: true;
      settleActualTokens: (actualTotalTokens: number, settleNow?: number) => void;
    }
  | {
      allowed: false;
      scope: RateLimitScope;
      dimension: RateLimitDimension;
      limit: number;
      retryAfterSec: number;
      message: string;
    };

const WINDOW_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 10_000;
const IDLE_EVICT_MS = 120_000;
const EVICT_CHECK_INTERVAL_MS = 30_000;

export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, TokenBucketState>();
  private lastEvictAt = 0;
  private readonly maxBuckets: number;

  constructor(opts?: { maxBuckets?: number }) {
    this.maxBuckets = Math.max(16, opts?.maxBuckets ?? DEFAULT_MAX_BUCKETS);
  }

  public get size(): number {
    return this.buckets.size;
  }

  private getOrRefillBucket(
    bucketKey: string,
    limitPerMin: number,
    now: number,
  ): TokenBucketState {
    this.maybeEvict(now);
    const capacity = Math.max(1, limitPerMin);
    const refillPerMs = capacity / WINDOW_MS;
    const existing = this.buckets.get(bucketKey);

    if (!existing) {
      if (this.buckets.size >= this.maxBuckets) {
        this.forceEvictOldest();
      }
      const created: TokenBucketState = {
        tokens: capacity,
        capacity,
        refillPerMs,
        lastRefillAt: now,
        lastAccessedAt: now,
      };
      this.buckets.set(bucketKey, created);
      return created;
    }

    const elapsedMs = Math.max(0, now - existing.lastRefillAt);
    if (elapsedMs > 0) {
      existing.tokens = Math.min(
        existing.capacity,
        existing.tokens + elapsedMs * existing.refillPerMs,
      );
      existing.lastRefillAt = now;
    }

    if (existing.capacity !== capacity) {
      existing.capacity = capacity;
      existing.refillPerMs = refillPerMs;
      if (existing.tokens > capacity) {
        existing.tokens = capacity;
      }
    }

    existing.lastAccessedAt = now;
    return existing;
  }

  public peek(
    bucketKey: string,
    limitPerMin: number,
    cost: number,
    now = Date.now(),
  ): TokenBucketCheckResult {
    const safeCost = Math.max(0, cost);
    const bucket = this.getOrRefillBucket(bucketKey, limitPerMin, now);
    if (bucket.tokens >= safeCost) {
      return {
        allowed: true,
        retryAfterSec: 0,
        remaining: Math.max(0, bucket.tokens - safeCost),
      };
    }
    const deficit = safeCost - bucket.tokens;
    const waitMs = deficit / bucket.refillPerMs;
    const retryAfterSec = Math.max(1, Math.min(60, Math.ceil(waitMs / 1000)));
    return {
      allowed: false,
      retryAfterSec,
      remaining: Math.max(0, bucket.tokens),
    };
  }

  public tryConsume(
    bucketKey: string,
    limitPerMin: number,
    cost: number,
    now = Date.now(),
  ): TokenBucketCheckResult {
    const check = this.peek(bucketKey, limitPerMin, cost, now);
    if (!check.allowed) {
      return check;
    }
    const bucket = this.buckets.get(bucketKey)!;
    bucket.tokens = Math.max(0, bucket.tokens - Math.max(0, cost));
    bucket.lastAccessedAt = now;
    return {
      allowed: true,
      retryAfterSec: 0,
      remaining: bucket.tokens,
    };
  }

  /**
   * Reconciles pre-deducted estimated tokens against actual total tokens after completion.
   * Positive delta consumes extra tokens (floored at -capacity so bursty completions are smoothed
   * without permanently locking out a key); negative delta refunds unused tokens up to capacity.
   */
  public reconcile(
    bucketKey: string,
    limitPerMin: number,
    preDeducted: number,
    actualTotal: number,
    now = Date.now(),
  ): void {
    if (limitPerMin <= 0) return;
    const safePre = Math.max(0, preDeducted);
    const safeActual = Math.max(0, actualTotal);
    const delta = safeActual - safePre;
    if (delta === 0) return;

    const bucket = this.getOrRefillBucket(bucketKey, limitPerMin, now);
    if (delta > 0) {
      bucket.tokens = Math.max(-bucket.capacity, bucket.tokens - delta);
    } else {
      bucket.tokens = Math.min(bucket.capacity, bucket.tokens - delta);
    }
    bucket.lastAccessedAt = now;
  }

  public getRemaining(
    bucketKey: string,
    limitPerMin: number | null,
    now = Date.now(),
  ): number | null {
    if (limitPerMin === null || limitPerMin <= 0) return null;
    const existing = this.buckets.get(bucketKey);
    if (!existing) return limitPerMin;
    const bucket = this.getOrRefillBucket(bucketKey, limitPerMin, now);
    return Math.max(0, Math.floor(bucket.tokens));
  }

  public deletePrefix(prefix: string): void {
    for (const key of this.buckets.keys()) {
      if (key.startsWith(prefix)) {
        this.buckets.delete(key);
      }
    }
  }

  public clear(): void {
    this.buckets.clear();
  }

  private maybeEvict(now: number): void {
    if (
      this.buckets.size < this.maxBuckets &&
      now - this.lastEvictAt < EVICT_CHECK_INTERVAL_MS
    ) {
      return;
    }
    this.lastEvictAt = now;
    for (const [k, b] of this.buckets.entries()) {
      const idleMs = now - b.lastAccessedAt;
      if (idleMs >= IDLE_EVICT_MS) {
        const refilled = b.tokens + Math.max(0, now - b.lastRefillAt) * b.refillPerMs;
        if (refilled >= b.capacity) {
          this.buckets.delete(k);
        }
      }
    }
  }

  private forceEvictOldest(): void {
    let oldestKey: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [k, b] of this.buckets.entries()) {
      if (b.lastAccessedAt < oldestAt) {
        oldestAt = b.lastAccessedAt;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) {
      this.buckets.delete(oldestKey);
    }
  }
}

export class GatewayRateLimiter {
  public readonly buckets: TokenBucketRateLimiter;

  constructor(opts?: { maxBuckets?: number }) {
    this.buckets = new TokenBucketRateLimiter(opts);
  }

  public tryConsumeProxyQuota(
    input: ProxyRateLimitInput,
  ): ProxyRateLimitResult {
    const now = input.now ?? Date.now();
    const preTokens = Math.max(1, Math.round(input.estimatedInputTokens || 0));

    const checks: Array<{
      bucketKey: string;
      scope: RateLimitScope;
      dimension: RateLimitDimension;
      limit: number;
      cost: number;
    }> = [];

    if (input.keyRpmLimit !== null && input.keyRpmLimit > 0) {
      checks.push({
        bucketKey: `key:rpm:${input.apiKeyId}`,
        scope: 'key',
        dimension: 'rpm',
        limit: input.keyRpmLimit,
        cost: 1,
      });
    }
    if (
      input.memberId &&
      input.memberRpmLimit !== null &&
      input.memberRpmLimit > 0
    ) {
      checks.push({
        bucketKey: `member:rpm:${input.memberId}`,
        scope: 'member',
        dimension: 'rpm',
        limit: input.memberRpmLimit,
        cost: 1,
      });
    }
    if (input.keyTpmLimit !== null && input.keyTpmLimit > 0) {
      checks.push({
        bucketKey: `key:tpm:${input.apiKeyId}`,
        scope: 'key',
        dimension: 'tpm',
        limit: input.keyTpmLimit,
        cost: preTokens,
      });
    }
    if (
      input.memberId &&
      input.memberTpmLimit !== null &&
      input.memberTpmLimit > 0
    ) {
      checks.push({
        bucketKey: `member:tpm:${input.memberId}`,
        scope: 'member',
        dimension: 'tpm',
        limit: input.memberTpmLimit,
        cost: preTokens,
      });
    }

    // Phase 1: check all configured buckets without mutating any state
    for (const item of checks) {
      const res = this.buckets.peek(item.bucketKey, item.limit, item.cost, now);
      if (!res.allowed) {
        const message = this.formatLimitMessage(
          item.scope,
          item.dimension,
          item.limit,
          res.retryAfterSec,
          input.memberName,
        );
        return {
          allowed: false,
          scope: item.scope,
          dimension: item.dimension,
          limit: item.limit,
          retryAfterSec: res.retryAfterSec,
          message,
        };
      }
    }

    // Phase 2: all passed -> deduct atomically
    for (const item of checks) {
      this.buckets.tryConsume(item.bucketKey, item.limit, item.cost, now);
    }

    let settled = false;
    const settleActualTokens = (actualTotalTokens: number, settleNow?: number) => {
      if (settled) return;
      settled = true;
      const ts = settleNow ?? Date.now();
      if (input.keyTpmLimit !== null && input.keyTpmLimit > 0) {
        this.buckets.reconcile(
          `key:tpm:${input.apiKeyId}`,
          input.keyTpmLimit,
          preTokens,
          actualTotalTokens,
          ts,
        );
      }
      if (
        input.memberId &&
        input.memberTpmLimit !== null &&
        input.memberTpmLimit > 0
      ) {
        this.buckets.reconcile(
          `member:tpm:${input.memberId}`,
          input.memberTpmLimit,
          preTokens,
          actualTotalTokens,
          ts,
        );
      }
    };

    return { allowed: true, settleActualTokens };
  }

  public removeApiKey(apiKeyId: string): void {
    this.buckets.deletePrefix(`key:rpm:${apiKeyId}`);
    this.buckets.deletePrefix(`key:tpm:${apiKeyId}`);
  }

  public removeMember(memberId: string): void {
    this.buckets.deletePrefix(`member:rpm:${memberId}`);
    this.buckets.deletePrefix(`member:tpm:${memberId}`);
  }

  private formatLimitMessage(
    scope: RateLimitScope,
    dimension: RateLimitDimension,
    limit: number,
    retryAfterSec: number,
    memberName?: string | null,
  ): string {
    if (scope === 'key' && dimension === 'rpm') {
      return `Rate limit exceeded for this API key (${limit} req/min). Retry in ${retryAfterSec}s.`;
    }
    if (scope === 'key' && dimension === 'tpm') {
      return `TPM limit exceeded for this API key (${limit} tokens/min). Retry in ${retryAfterSec}s.`;
    }
    const label = memberName ? ` "${memberName}"` : '';
    if (dimension === 'rpm') {
      return `RPM limit exceeded for member${label} (${limit} req/min). Retry in ${retryAfterSec}s.`;
    }
    return `TPM limit exceeded for member${label} (${limit} tokens/min). Retry in ${retryAfterSec}s.`;
  }
}
