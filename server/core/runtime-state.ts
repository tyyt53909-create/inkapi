import type { ChannelRecord, FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import {
  evaluateSubscriptionWindowGuard,
  isWithinBeijingQuietHours,
  sampleHumanJitterDelayMs,
  type SubscriptionProtectionPolicy,
  type SubscriptionWindowUsage,
} from './account-protector.js';
import { OutageCorrelationTracker } from './ban-detector.js';
import { ChannelKeyPoolRuntime } from './key-pool-and-ip.js';
import { GatewayRateLimiter } from './rate-limiter.js';
import {
  ActiveUserSlotTracker,
  type ActiveUserSlotCheckResult,
  type ActiveUserSlotSnapshot,
} from './runtime/active-user-slots.js';
import {
  InFlightLeaseStore,
  type InFlightLeaseStoreOptions,
  type LeaseWriteStats,
  type ScopedPromoAllocation,
} from './runtime/lease-store.js';
import { closeOrgCascadeLeaseManager } from './orgs/budget-cascade.js';
import {
  AIMD_DECREASE_COOLDOWN_MS,
  AIMD_DEFAULT_SLOW_P95_MS,
  AIMD_INCREASE_INTERVAL_MS,
  BACKOFF_STEPS_MS,
  FAILURE_DECAY_AFTER_EXPIRY_MS,
  LATENCY_WINDOW_MS,
  MAX_LATENCY_SAMPLES,
  MAX_STICKY_ENTRIES,
  MAX_SUBSCRIPTION_SESSIONS_PER_CHANNEL,
  QUOTA_BYPASS_DURATION_MS,
  RPM_WINDOW_MS,
  SUBSCRIPTION_5H_MS,
  SUBSCRIPTION_7D_MS,
  SUBSCRIPTION_BUCKET_MS,
  clampInt,
  isMeterActive,
  parseRetryAfterMs,
  pickSortedPercentile,
  pruneTimestamps,
  seedAimdConcurrency,
  type AdaptiveRoutingPolicy,
  type AimdChannelState,
  type BalanceMeter,
  type ChannelProbeStatus,
  type ChannelQuotaSnapshot,
  type ChannelRecentLatency,
  type ChannelRuntimeSnapshot,
  type CooldownState,
  type KeyBalanceEntry,
  type PendingCostReservation,
  type QuotaGuardEvaluation,
  type QuotaSnapshotSource,
  type StickyEntry,
  type SubscriptionProtectionRuntime,
  type SubscriptionUsageBucket,
  type UsageWindowMeter,
} from './runtime/types-windows.js';
import {
  computeSelfHostedLoad,
  type SelfHostedTelemetrySnapshot,
} from './self-hosted-poller.js';
import { getBeijingDayStartMs } from './time.js';

export {
  parseRetryAfterMs,
  type AdaptiveRoutingPolicy,
  type BalanceMeter,
  type ChannelProbeStatus,
  type ChannelQuotaSnapshot,
  type ChannelRecentLatency,
  type ChannelRuntimeSnapshot,
  type CooldownState,
  type KeyBalanceEntry,
  type PendingCostReservation,
  type QuotaGuardEvaluation,
  type QuotaSnapshotSource,
  type StickyEntry,
  type SubscriptionProtectionRuntime,
  type UsageWindowMeter,
};

export class RuntimeState {
  public readonly rateLimiter = new GatewayRateLimiter();
  public readonly activeUserSlots = new ActiveUserSlotTracker();
  private readonly activeCounts = new Map<string, number>();
  private readonly keyActiveCounts = new Map<string, number>();
  private readonly cooldowns = new Map<string, CooldownState>();
  private readonly stickyMap = new Map<string, StickyEntry>();
  private readonly keyTimestamps = new Map<string, number[]>();
  private readonly channelTimestamps = new Map<string, number[]>();
  private readonly channelQuotas = new Map<string, ChannelQuotaSnapshot>();
  private readonly quotaBypassUntil = new Map<string, number>();
  private readonly probeStatuses = new Map<string, ChannelProbeStatus>();
  private readonly latencySamples = new Map<
    string,
    Array<{ at: number; ttftMs: number }>
  >();
  private readonly latencyStatsCache = new Map<
    string,
    { samples: number; p50Ms: number | null; p95Ms: number | null; oldestAt: number }
  >();
  private readonly leaseStore: InFlightLeaseStore;
  private readonly elasticSlotInUse = new Set<string>();
  private readonly selfHostedTelemetry = new Map<
    string,
    SelfHostedTelemetrySnapshot
  >();
  private readonly aimdStates = new Map<string, AimdChannelState>();
  private readonly riskProbationUntil = new Map<string, number>();
  private readonly subscriptionSessions = new Map<string, Map<string, number>>();
  private readonly nextAllowedAtByChannel = new Map<string, number>();
  private readonly subscriptionUsageBuckets = new Map<
    string,
    Map<number, SubscriptionUsageBucket>
  >();
  public readonly outageTracker = new OutageCorrelationTracker();
  public readonly keyPool = new ChannelKeyPoolRuntime();

  constructor(db?: FlashDatabase, leaseOptions?: InFlightLeaseStoreOptions) {
    this.leaseStore = new InFlightLeaseStore(db, leaseOptions);
  }

  public rehydrateInFlightReservations(now = Date.now()): void {
    this.leaseStore.rehydrateInFlightReservations(now);
  }

  public flushPendingLeases(): { upserted: number; deleted: number } {
    return this.leaseStore.flush();
  }

  public close(): void {
    this.leaseStore.close();
    closeOrgCascadeLeaseManager(this);
  }

  public getLeaseWriteStats(): LeaseWriteStats {
    return this.leaseStore.getWriteStats();
  }

  // --- Channel concurrency & RPM ---

  public getActiveCount(channelId: string): number {
    return this.activeCounts.get(channelId) ?? 0;
  }

  public getChannelRpm(channelId: string, now = Date.now()): number {
    const pruned = pruneTimestamps(this.channelTimestamps.get(channelId), now);
    if (pruned.length === 0) {
      this.channelTimestamps.delete(channelId);
      return 0;
    }
    this.channelTimestamps.set(channelId, pruned);
    return pruned.length;
  }

  public isChannelRpmSaturated(
    channelId: string,
    rpmLimit: number | null | undefined,
    now = Date.now(),
  ): boolean {
    if (!rpmLimit || rpmLimit <= 0) return false;
    return this.getChannelRpm(channelId, now) >= rpmLimit;
  }

  public isElasticSlotInUse(channelId: string): boolean {
    return this.elasticSlotInUse.has(channelId);
  }

  public hasElasticSlotActive(channelId: string): boolean {
    return this.elasticSlotInUse.has(channelId);
  }

  public tryAcquire(
    channelId: string,
    maxConcurrency: number,
    rpmLimit?: number | null,
    now = Date.now(),
    opts?: { allowElasticStickySlot?: boolean },
  ): boolean {
    const current = this.activeCounts.get(channelId) ?? 0;
    let usingElasticSlot = false;
    if (maxConcurrency > 0 && current >= maxConcurrency) {
      if (
        opts?.allowElasticStickySlot === true &&
        current === maxConcurrency &&
        !this.elasticSlotInUse.has(channelId)
      ) {
        usingElasticSlot = true;
      } else {
        return false;
      }
    }
    const pruned = pruneTimestamps(this.channelTimestamps.get(channelId), now);
    if (rpmLimit && rpmLimit > 0 && pruned.length >= rpmLimit) {
      this.channelTimestamps.set(channelId, pruned);
      return false;
    }
    pruned.push(now);
    this.channelTimestamps.set(channelId, pruned);
    const nextActive = current + 1;
    this.activeCounts.set(channelId, nextActive);
    if (usingElasticSlot) {
      this.elasticSlotInUse.add(channelId);
    }
    const aimd = this.aimdStates.get(channelId);
    if (aimd && nextActive > aimd.peakActiveSinceEval) {
      aimd.peakActiveSinceEval = nextActive;
    }
    return true;
  }

  public release(channelId: string): void {
    const current = this.activeCounts.get(channelId) ?? 0;
    if (current <= 1) {
      this.activeCounts.delete(channelId);
    } else {
      this.activeCounts.set(channelId, current - 1);
    }
    if (this.elasticSlotInUse.has(channelId)) {
      this.elasticSlotInUse.delete(channelId);
    }
  }

  // --- Self-hosted telemetry & AIMD auto-concurrency (S3-D1) ---

  public setRiskProbation(
    channelId: string,
    durationMs: number,
    now = Date.now(),
  ): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const until = now + Math.round(durationMs);
    const prev = this.riskProbationUntil.get(channelId) ?? 0;
    this.riskProbationUntil.set(channelId, Math.max(prev, until));
  }

  public clearRiskProbation(channelId: string): void {
    this.riskProbationUntil.delete(channelId);
  }

  public isInRiskProbation(channelId: string, now = Date.now()): boolean {
    const until = this.riskProbationUntil.get(channelId);
    if (until === undefined) return false;
    if (until <= now) {
      this.riskProbationUntil.delete(channelId);
      return false;
    }
    return true;
  }

  public getEffectiveMaxConcurrency(
    channel: Pick<
      ChannelRecord,
      'id' | 'maxConcurrency' | 'minConcurrency' | 'concurrencyMode' | 'engineType'
    >,
    now = Date.now(),
  ): number {
    if (this.isInRiskProbation(channel.id, now)) {
      return 1;
    }
    const maxC = Math.max(1, Math.round(channel.maxConcurrency || 1));
    if (channel.concurrencyMode !== 'auto') {
      return maxC;
    }
    const minC = clampInt(channel.minConcurrency || 1, 1, maxC);
    const state = this.aimdStates.get(channel.id);
    if (state) {
      return clampInt(state.effectiveMaxConcurrency, minC, maxC);
    }
    const telemetry = this.selfHostedTelemetry.get(channel.id);
    return seedAimdConcurrency(channel, telemetry);
  }

  public getSelfHostedTelemetry(
    channelId: string,
  ): SelfHostedTelemetrySnapshot | null {
    const snap = this.selfHostedTelemetry.get(channelId);
    return snap ? { ...snap } : null;
  }

  public setSelfHostedTelemetry(
    channelId: string,
    rawTelemetry: SelfHostedTelemetrySnapshot,
    channelConfig?: Pick<
      ChannelRecord,
      'id' | 'maxConcurrency' | 'minConcurrency' | 'concurrencyMode' | 'engineType'
    >,
    adaptivePolicy?: AdaptiveRoutingPolicy,
    now = Date.now(),
  ): SelfHostedTelemetrySnapshot {
    let effectiveMax = rawTelemetry.effectiveMaxConcurrency;

    if (channelConfig) {
      const maxC = Math.max(1, Math.round(channelConfig.maxConcurrency || 1));
      const minC = clampInt(channelConfig.minConcurrency || 1, 1, maxC);

      if (channelConfig.concurrencyMode === 'auto') {
        let state = this.aimdStates.get(channelId);
        if (!state) {
          state = {
            effectiveMaxConcurrency: seedAimdConcurrency(
              channelConfig,
              rawTelemetry,
            ),
            peakActiveSinceEval: this.getActiveCount(channelId),
            lastIncreaseAt: 0,
            lastDecreaseAt: 0,
            windowErrorCount: 0,
            lastErrorAt: 0,
            prevPreemptionsTotal: rawTelemetry.preemptionsTotal,
          };
          this.aimdStates.set(channelId, state);
        }

        state.effectiveMaxConcurrency = clampInt(
          state.effectiveMaxConcurrency,
          minC,
          maxC,
        );

        let preemptionsDelta = 0;
        if (rawTelemetry.preemptionsTotal !== null) {
          if (state.prevPreemptionsTotal !== null) {
            preemptionsDelta = Math.max(
              0,
              rawTelemetry.preemptionsTotal - state.prevPreemptionsTotal,
            );
          }
          state.prevPreemptionsTotal = rawTelemetry.preemptionsTotal;
        }

        if (
          state.windowErrorCount > 0 &&
          state.lastErrorAt > 0 &&
          now - state.lastErrorAt >= AIMD_INCREASE_INTERVAL_MS
        ) {
          state.windowErrorCount = 0;
        }

        const active = this.getActiveCount(channelId);
        // Only gateway-observed concurrency may drive AIMD additive increase.
        const gatewayPeakActive = Math.max(state.peakActiveSinceEval, active);
        const latency = this.getChannelRecentLatency(
          channelId,
          adaptivePolicy,
          now,
        );
        const p95Ms = latency.p95Ms;
        const slowP95Ms =
          adaptivePolicy?.slowP95Ms ?? AIMD_DEFAULT_SLOW_P95_MS;

        const kvKnownAndLow =
          rawTelemetry.kvCacheUsageRatio !== null &&
          rawTelemetry.kvCacheUsageRatio < 0.7;
        const kvHigh =
          rawTelemetry.kvCacheUsageRatio !== null &&
          rawTelemetry.kvCacheUsageRatio >= 0.92;
        const queueHigh =
          rawTelemetry.waitingReqs !== null &&
          rawTelemetry.waitingReqs >=
            (kvKnownAndLow
              ? Math.max(4, state.effectiveMaxConcurrency)
              : Math.max(2, Math.ceil(state.effectiveMaxConcurrency * 0.5)));
        const noMetricsSlow =
          rawTelemetry.metricsSupported === false &&
          p95Ms !== null &&
          p95Ms > slowP95Ms &&
          active > 1;

        const shouldDecrease =
          kvHigh || preemptionsDelta > 0 || queueHigh || noMetricsSlow;

        if (shouldDecrease) {
          if (
            state.lastDecreaseAt === 0 ||
            now - state.lastDecreaseAt >= AIMD_DECREASE_COOLDOWN_MS
          ) {
            state.effectiveMaxConcurrency = Math.max(
              minC,
              Math.floor(state.effectiveMaxConcurrency * 0.7),
            );
            state.lastDecreaseAt = now;
            state.lastIncreaseAt = now;
            state.peakActiveSinceEval = 0;
            state.windowErrorCount = 0;
          }
        } else {
          const canIncreaseTime =
            state.lastIncreaseAt === 0 ||
            now - state.lastIncreaseAt >= AIMD_INCREASE_INTERVAL_MS;
          const loadHighEnough =
            gatewayPeakActive >= Math.ceil(0.8 * state.effectiveMaxConcurrency);
          const healthySignals =
            state.windowErrorCount === 0 &&
            (rawTelemetry.waitingReqs ?? 0) === 0 &&
            (rawTelemetry.kvCacheUsageRatio === null ||
              rawTelemetry.kvCacheUsageRatio < 0.8) &&
            (kvKnownAndLow || p95Ms === null || p95Ms <= slowP95Ms);

          if (canIncreaseTime && loadHighEnough && healthySignals) {
            state.effectiveMaxConcurrency = Math.min(
              maxC,
              state.effectiveMaxConcurrency + 1,
            );
            state.lastIncreaseAt = now;
            state.peakActiveSinceEval = 0;
            state.windowErrorCount = 0;
          }
        }
      }

      effectiveMax = this.getEffectiveMaxConcurrency(channelConfig, now);
    }

    const { loadFactor, loadSaturated } = computeSelfHostedLoad(
      rawTelemetry.kvCacheUsageRatio,
      rawTelemetry.waitingReqs,
      effectiveMax,
    );

    const enriched: SelfHostedTelemetrySnapshot = {
      ...rawTelemetry,
      effectiveMaxConcurrency: effectiveMax,
      loadFactor,
      loadSaturated,
    };
    this.selfHostedTelemetry.set(channelId, enriched);
    return { ...enriched };
  }

  public recordSelfHostedError(
    channel: Pick<
      ChannelRecord,
      'id' | 'maxConcurrency' | 'minConcurrency' | 'concurrencyMode' | 'engineType'
    >,
    statusCode: number | null,
    now = Date.now(),
  ): void {
    const maxC = Math.max(1, Math.round(channel.maxConcurrency || 1));
    const minC = clampInt(channel.minConcurrency || 1, 1, maxC);
    let state = this.aimdStates.get(channel.id);
    if (!state && channel.concurrencyMode === 'auto') {
      const prevSnap = this.selfHostedTelemetry.get(channel.id);
      state = {
        effectiveMaxConcurrency: seedAimdConcurrency(channel, prevSnap),
        peakActiveSinceEval: this.getActiveCount(channel.id),
        lastIncreaseAt: 0,
        lastDecreaseAt: 0,
        windowErrorCount: 0,
        lastErrorAt: 0,
        prevPreemptionsTotal: prevSnap?.preemptionsTotal ?? null,
      };
      this.aimdStates.set(channel.id, state);
    }
    if (!state) return;

    state.windowErrorCount += 1;
    state.lastErrorAt = now;

    if (
      channel.concurrencyMode === 'auto' &&
      (statusCode === 429 || statusCode === 503)
    ) {
      if (
        state.lastDecreaseAt === 0 ||
        now - state.lastDecreaseAt >= AIMD_DECREASE_COOLDOWN_MS
      ) {
        state.effectiveMaxConcurrency = Math.max(
          minC,
          Math.floor(state.effectiveMaxConcurrency * 0.7),
        );
        state.lastDecreaseAt = now;
        state.lastIncreaseAt = now;
        state.peakActiveSinceEval = 0;

        const prevSnap = this.selfHostedTelemetry.get(channel.id);
        if (prevSnap) {
          const eff = this.getEffectiveMaxConcurrency(channel, now);
          const { loadFactor, loadSaturated } = computeSelfHostedLoad(
            prevSnap.kvCacheUsageRatio,
            prevSnap.waitingReqs,
            eff,
          );
          this.selfHostedTelemetry.set(channel.id, {
            ...prevSnap,
            effectiveMaxConcurrency: eff,
            loadFactor,
            loadSaturated,
          });
        }
      }
    }
  }

  // --- Subscription account protection state (S3-D3) ---

  private pruneSubscriptionSessions(
    channelId: string,
    now: number,
  ): Map<string, number> | undefined {
    const map = this.subscriptionSessions.get(channelId);
    if (!map) return undefined;
    for (const [key, expiresAt] of map.entries()) {
      if (expiresAt <= now) {
        map.delete(key);
      }
    }
    if (map.size === 0) {
      this.subscriptionSessions.delete(channelId);
      return undefined;
    }
    return map;
  }

  public touchSubscriptionSession(
    channelId: string,
    sessionKey: string,
    idleReleaseSec: number,
    now = Date.now(),
  ): void {
    if (!sessionKey || !Number.isFinite(idleReleaseSec) || idleReleaseSec <= 0) {
      return;
    }
    let map = this.pruneSubscriptionSessions(channelId, now);
    if (!map) {
      map = new Map<string, number>();
      this.subscriptionSessions.set(channelId, map);
    }
    if (map.has(sessionKey)) {
      map.delete(sessionKey);
    }
    map.set(sessionKey, now + Math.round(idleReleaseSec * 1000));
    while (map.size > MAX_SUBSCRIPTION_SESSIONS_PER_CHANNEL) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  public getSubscriptionActiveSessionCount(
    channelId: string,
    now = Date.now(),
  ): number {
    return this.pruneSubscriptionSessions(channelId, now)?.size ?? 0;
  }

  public hasSubscriptionSession(
    channelId: string,
    sessionKey: string,
    now = Date.now(),
  ): boolean {
    if (!sessionKey) return false;
    const map = this.pruneSubscriptionSessions(channelId, now);
    return map ? map.has(sessionKey) : false;
  }

  public getPacingWaitMs(channelId: string, now = Date.now()): number {
    const nextAt = this.nextAllowedAtByChannel.get(channelId);
    if (nextAt === undefined) return 0;
    if (nextAt <= now) {
      this.nextAllowedAtByChannel.delete(channelId);
      return 0;
    }
    return nextAt - now;
  }

  /**
   * Atomically inspects any remaining pacing wait and reserves the next pacing slot
   * so concurrent requests serialize their stagger instead of firing together.
   */
  public reservePacingWaitMs(
    channelId: string,
    policy: Pick<
      SubscriptionProtectionPolicy,
      'minIntervalMs' | 'jitterMs' | 'maxInlineWaitMs'
    >,
    maxWaitMs = policy.maxInlineWaitMs,
    now = Date.now(),
  ): { allowed: boolean; waitMs: number } {
    const nextAt = this.nextAllowedAtByChannel.get(channelId);
    const waitMs = nextAt !== undefined && nextAt > now ? nextAt - now : 0;
    if (waitMs > maxWaitMs) {
      return { allowed: false, waitMs };
    }

    const startAt = Math.max(now, nextAt ?? now);
    const delayMs = sampleHumanJitterDelayMs(
      policy.minIntervalMs,
      policy.jitterMs,
    );
    if (delayMs > 0) {
      this.nextAllowedAtByChannel.set(channelId, startAt + delayMs);
    } else if (nextAt !== undefined && nextAt <= now) {
      this.nextAllowedAtByChannel.delete(channelId);
    }
    return { allowed: true, waitMs };
  }

  public scheduleNextPacedAt(
    channelId: string,
    delayMs: number,
    now = Date.now(),
  ): number {
    if (!Number.isFinite(delayMs) || delayMs <= 0) {
      return this.nextAllowedAtByChannel.get(channelId) ?? now;
    }
    const prev = this.nextAllowedAtByChannel.get(channelId) ?? 0;
    const next = Math.max(prev, now + Math.round(delayMs));
    this.nextAllowedAtByChannel.set(channelId, next);
    return next;
  }

  public clearSubscriptionPacing(channelId: string): void {
    this.nextAllowedAtByChannel.delete(channelId);
  }

  private addSubscriptionBucketEntry(
    channelId: string,
    createdAt: number,
    tokens: number,
    costCny: number,
    pruneRefNow: number,
  ): void {
    const minBucket = Math.floor(
      (pruneRefNow - SUBSCRIPTION_7D_MS) / SUBSCRIPTION_BUCKET_MS,
    );
    const bucketIdx = Math.floor(createdAt / SUBSCRIPTION_BUCKET_MS);
    if (bucketIdx < minBucket) return;

    let buckets = this.subscriptionUsageBuckets.get(channelId);
    if (!buckets) {
      buckets = new Map<number, SubscriptionUsageBucket>();
      this.subscriptionUsageBuckets.set(channelId, buckets);
    } else if (buckets.size > 64) {
      for (const idx of buckets.keys()) {
        if (idx < minBucket) {
          buckets.delete(idx);
        }
      }
    }

    const safeTokens =
      Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
    const safeCost =
      Number.isFinite(costCny) && costCny > 0 ? costCny : 0;
    const prev = buckets.get(bucketIdx);
    if (prev) {
      prev.requests += 1;
      prev.tokens += safeTokens;
      prev.costCny = Math.round((prev.costCny + safeCost) * 1_000_000) / 1_000_000;
    } else {
      buckets.set(bucketIdx, {
        requests: 1,
        tokens: safeTokens,
        costCny: Math.round(safeCost * 1_000_000) / 1_000_000,
      });
    }
  }

  public recordSubscriptionUsage(
    channelId: string,
    data: { tokens: number; costCny: number; now?: number },
  ): void {
    const now = data.now ?? Date.now();
    this.addSubscriptionBucketEntry(
      channelId,
      now,
      data.tokens,
      data.costCny,
      now,
    );
  }

  public hydrateSubscriptionWindows(
    repo: Pick<FlashRepository, 'listRecentSubscriptionLogsForHydration'>,
    now = Date.now(),
  ): number {
    this.subscriptionUsageBuckets.clear();
    const rows = repo.listRecentSubscriptionLogsForHydration(
      now - SUBSCRIPTION_7D_MS,
    );
    for (const row of rows) {
      this.addSubscriptionBucketEntry(
        row.channelId,
        row.createdAt,
        row.tokens,
        row.costCny,
        now,
      );
    }
    return rows.length;
  }

  public getSubscriptionWindowUsage(
    channelId: string,
    now = Date.now(),
  ): SubscriptionWindowUsage {
    const buckets = this.subscriptionUsageBuckets.get(channelId);
    if (!buckets || buckets.size === 0) {
      return {
        requests5h: 0,
        tokens5h: 0,
        dailyRequests: 0,
        weeklyCostCny: 0,
      };
    }

    const minBucket7d = Math.floor(
      (now - SUBSCRIPTION_7D_MS) / SUBSCRIPTION_BUCKET_MS,
    );
    const minBucket5h = Math.floor(
      (now - SUBSCRIPTION_5H_MS) / SUBSCRIPTION_BUCKET_MS,
    );
    const minBucketDay = Math.floor(
      getBeijingDayStartMs(now) / SUBSCRIPTION_BUCKET_MS,
    );
    const maxBucketNow = Math.floor(now / SUBSCRIPTION_BUCKET_MS);

    let requests5h = 0;
    let tokens5h = 0;
    let dailyRequests = 0;
    let weeklyCostCny = 0;

    for (const [idx, bucket] of buckets.entries()) {
      if (idx < minBucket7d) {
        buckets.delete(idx);
        continue;
      }
      if (idx > maxBucketNow) {
        continue;
      }
      weeklyCostCny += bucket.costCny;
      if (idx >= minBucket5h) {
        requests5h += bucket.requests;
        tokens5h += bucket.tokens;
      }
      if (idx >= minBucketDay) {
        dailyRequests += bucket.requests;
      }
    }

    if (buckets.size === 0) {
      this.subscriptionUsageBuckets.delete(channelId);
    }

    return {
      requests5h,
      tokens5h,
      dailyRequests,
      weeklyCostCny: Math.round(weeklyCostCny * 1_000_000) / 1_000_000,
    };
  }

  public evictStickyForChannel(channelId: string): number {
    let evicted = 0;
    for (const [fp, entry] of this.stickyMap.entries()) {
      if (entry.channelId === channelId) {
        this.stickyMap.delete(fp);
        evicted += 1;
      }
    }
    this.subscriptionSessions.delete(channelId);
    return evicted;
  }

  // --- API Key concurrency & RPM ---

  public getKeyActiveCount(apiKeyId: string): number {
    return this.keyActiveCounts.get(apiKeyId) ?? 0;
  }

  public tryAcquireKey(
    apiKeyId: string,
    maxConcurrency: number | null | undefined,
  ): boolean {
    const current = this.keyActiveCounts.get(apiKeyId) ?? 0;
    if (maxConcurrency && maxConcurrency > 0 && current >= maxConcurrency) {
      return false;
    }
    this.keyActiveCounts.set(apiKeyId, current + 1);
    return true;
  }

  public releaseKey(apiKeyId: string): void {
    const current = this.keyActiveCounts.get(apiKeyId) ?? 0;
    if (current <= 1) {
      this.keyActiveCounts.delete(apiKeyId);
    } else {
      this.keyActiveCounts.set(apiKeyId, current - 1);
    }
  }

  public getKeyRpm(apiKeyId: string, now = Date.now()): number {
    const pruned = pruneTimestamps(this.keyTimestamps.get(apiKeyId), now);
    if (pruned.length === 0) {
      this.keyTimestamps.delete(apiKeyId);
      return 0;
    }
    this.keyTimestamps.set(apiKeyId, pruned);
    return pruned.length;
  }

  public tryConsumeKeyRpm(
    apiKeyId: string,
    rpmLimit: number | null | undefined,
    now = Date.now(),
  ): { allowed: boolean; retryAfterSec: number; currentRpm: number } {
    const pruned = pruneTimestamps(this.keyTimestamps.get(apiKeyId), now);
    if (rpmLimit && rpmLimit > 0 && pruned.length >= rpmLimit) {
      this.keyTimestamps.set(apiKeyId, pruned);
      const oldest = pruned[0];
      const retryAfterSec = Math.max(
        1,
        Math.ceil((oldest + RPM_WINDOW_MS - now) / 1000),
      );
      return {
        allowed: false,
        retryAfterSec,
        currentRpm: pruned.length,
      };
    }
    pruned.push(now);
    this.keyTimestamps.set(apiKeyId, pruned);
    return {
      allowed: true,
      retryAfterSec: 0,
      currentRpm: pruned.length,
    };
  }

  // --- In-flight pending cost reservations (integer micro-CNY) ---

  public reservePendingCost(
    apiKeyId: string,
    memberId: string | null,
    costCny: number,
    leaseTtlMs = 11 * 60_000,
  ): string {
    return this.leaseStore.reservePendingCost(
      apiKeyId,
      memberId,
      costCny,
      leaseTtlMs,
    );
  }

  public extendPendingCost(
    reservationId: string | null | undefined,
    additionalCostCny: number,
    leaseTtlMs = 11 * 60_000,
  ): boolean {
    return this.leaseStore.extendPendingCost(
      reservationId,
      additionalCostCny,
      leaseTtlMs,
    );
  }

  public releasePendingCost(reservationId: string | null | undefined): void {
    this.leaseStore.releasePendingCost(reservationId);
  }

  public reservePlanPendingMicro(
    subscriptionId: string,
    costMicro: number,
    leaseTtlMs = 11 * 60_000,
  ): string {
    return this.leaseStore.reservePlanPendingMicro(
      subscriptionId,
      costMicro,
      leaseTtlMs,
    );
  }

  public releasePlanPendingMicro(id: string | null | undefined): void { this.leaseStore.releasePlanPendingMicro(id); }
  public getProxyOnlyPlanPendingMicro(subscriptionId: string): number { return this.leaseStore.getProxyOnlyPlanPendingMicro(subscriptionId); }
  public getPlanPendingMicro(subscriptionId: string): number { return this.leaseStore.getPlanPendingMicro(subscriptionId); }
  public reserveScopedPromoMicro(allocations: readonly ScopedPromoAllocation[], leaseTtlMs = 11 * 60_000): string { return this.leaseStore.reserveScopedPromoMicro(allocations, leaseTtlMs); }
  public releaseScopedPromoMicro(id: string | null | undefined): void { this.leaseStore.releaseScopedPromoMicro(id); }
  public getProxyOnlyScopedPromoPendingMicro(grantId: string): number { return this.leaseStore.getProxyOnlyScopedPromoPendingMicro(grantId); }
  public getScopedPromoPendingMicro(grantId: string): number { return this.leaseStore.getScopedPromoPendingMicro(grantId); }
  public getProxyOnlyKeyPendingMicro(apiKeyId: string): number { return this.leaseStore.getProxyOnlyKeyPendingMicro(apiKeyId); }
  public getKeyPendingMicro(apiKeyId: string): number { return this.leaseStore.getKeyPendingMicro(apiKeyId); }
  public getProxyOnlyMemberPendingMicro(memberId: string): number { return this.leaseStore.getProxyOnlyMemberPendingMicro(memberId); }
  public getMemberPendingMicro(memberId: string): number { return this.leaseStore.getMemberPendingMicro(memberId); }
  public getKeyPendingCost(apiKeyId: string): number { return this.leaseStore.getKeyPendingCost(apiKeyId); }
  public getMemberPendingCost(memberId: string): number { return this.leaseStore.getMemberPendingCost(memberId); }

  public acquireMerchantInFlight(
    merchantIds: readonly string[],
    estimatedCostCny = 0,
  ): () => void {
    return this.leaseStore.acquireMerchantInFlight(
      merchantIds,
      estimatedCostCny,
    );
  }

  public getMerchantActiveRequests(merchantId: string): number {
    return this.leaseStore.getMerchantActiveRequests(merchantId);
  }

  public getMerchantPendingMicro(merchantId: string): number {
    return this.leaseStore.getMerchantPendingMicro(merchantId);
  }

  // --- Provider Quota Guard (OpenCode Go official usage) ---

  public setChannelQuota(
    channelId: string,
    snapshot: ChannelQuotaSnapshot,
  ): void {
    this.channelQuotas.set(channelId, snapshot);
  }

  public getChannelQuota(channelId: string): ChannelQuotaSnapshot | null {
    return this.channelQuotas.get(channelId) ?? null;
  }

  public clearChannelQuota(channelId: string): void {
    this.channelQuotas.delete(channelId);
    this.quotaBypassUntil.delete(channelId);
  }

  public evaluateQuotaGuard(
    channelId: string,
    quotaGuardPercent: number | null | undefined,
    now = Date.now(),
    lowBalanceGuardCny?: number | null,
    usdToCnyRate = 7.2,
  ): QuotaGuardEvaluation {
    const quota = this.channelQuotas.get(channelId);
    if (!quota) {
      return {
        guarded: false,
        reason: '',
        triggerWindow: null,
        triggerPercent: null,
        resetsAt: null,
      };
    }

    const bypassUntil = this.quotaBypassUntil.get(channelId) ?? 0;
    const isBypassed = bypassUntil > now;

    const windows: Array<{
      key: 'rolling' | 'weekly' | 'monthly';
      label: string;
      meter: UsageWindowMeter | null;
    }> = [
      { key: 'rolling', label: '5h', meter: quota.rolling },
      { key: 'weekly', label: '周', meter: quota.weekly },
      { key: 'monthly', label: '月', meter: quota.monthly },
    ];

    for (const w of windows) {
      if (!isMeterActive(w.meter, now) || !w.meter) continue;
      if (w.meter.status === 'rate-limited' || w.meter.percent >= 100) {
        return {
          guarded: true,
          reason: `${w.label}额度已满 (${w.meter.percent}%)`,
          triggerWindow: w.key,
          triggerPercent: w.meter.percent,
          resetsAt: w.meter.resetsAt,
        };
      }
    }

    if (!isBypassed && quotaGuardPercent && quotaGuardPercent > 0) {
      for (const w of windows) {
        if (!isMeterActive(w.meter, now) || !w.meter) continue;
        if (w.meter.percent >= quotaGuardPercent) {
          return {
            guarded: true,
            reason: `${w.label}水位 ${w.meter.percent}% ≥ ${quotaGuardPercent}%`,
            triggerWindow: w.key,
            triggerPercent: w.meter.percent,
            resetsAt: w.meter.resetsAt,
          };
        }
      }
    }

    if (
      !isBypassed &&
      quota.balance &&
      !quota.balance.unlimited &&
      quota.balance.remaining !== null &&
      lowBalanceGuardCny != null &&
      Number.isFinite(lowBalanceGuardCny) &&
      lowBalanceGuardCny >= 0
    ) {
      const rate =
        Number.isFinite(usdToCnyRate) && usdToCnyRate > 0 ? usdToCnyRate : 7.2;
      const remainingCny =
        quota.balance.currency === 'USD'
          ? quota.balance.remaining * rate
          : quota.balance.remaining;
      if (remainingCny <= lowBalanceGuardCny + 1e-4) {
        const reason =
          quota.balance.currency === 'USD'
            ? `上游剩余余额低于阈值（剩余 $${quota.balance.remaining.toFixed(2)} ≈ ¥${remainingCny.toFixed(2)} <= ¥${lowBalanceGuardCny.toFixed(2)}）`
            : `上游剩余余额低于阈值（剩余 ¥${quota.balance.remaining.toFixed(2)} <= ¥${lowBalanceGuardCny.toFixed(2)}）`;
        return {
          guarded: true,
          reason,
          triggerWindow: 'balance',
          triggerPercent: null,
          resetsAt: null,
        };
      }
    }

    return {
      guarded: false,
      reason: '',
      triggerWindow: null,
      triggerPercent: null,
      resetsAt: null,
    };
  }

  public bypassQuotaGuard(
    channelId: string,
    durationMs = QUOTA_BYPASS_DURATION_MS,
    now = Date.now(),
  ): void {
    this.quotaBypassUntil.set(channelId, now + durationMs);
  }

  // --- Cooldowns ---

  private pruneStaleCooldown(
    channelId: string,
    now: number,
  ): CooldownState | undefined {
    const state = this.cooldowns.get(channelId);
    if (!state) return undefined;
    if (
      state.cooldownUntil <= now &&
      now - state.cooldownUntil >= FAILURE_DECAY_AFTER_EXPIRY_MS
    ) {
      this.cooldowns.delete(channelId);
      return undefined;
    }
    return state;
  }

  public isInCooldown(channelId: string, now = Date.now()): boolean {
    const state = this.pruneStaleCooldown(channelId, now);
    if (!state) return false;
    return state.cooldownUntil > now;
  }

  public getExpiredFailedChannelIds(now = Date.now()): string[] {
    const result: string[] = [];
    for (const [channelId, state] of this.cooldowns.entries()) {
      if (state.cooldownUntil <= now) {
        if (now - state.cooldownUntil >= FAILURE_DECAY_AFTER_EXPIRY_MS) {
          this.cooldowns.delete(channelId);
        } else {
          result.push(channelId);
        }
      }
    }
    return result;
  }

  public markSuccess(channelId: string): void {
    this.cooldowns.delete(channelId);
  }

  public markFailure(
    channelId: string,
    opts: {
      statusCode?: number | null;
      error: string;
      retryAfterMs?: number | null;
      now?: number;
    },
  ): CooldownState {
    const now = opts.now ?? Date.now();
    const prev = this.pruneStaleCooldown(channelId, now);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;

    let cooldownMs: number;
    if (opts.retryAfterMs && opts.retryAfterMs > 0) {
      cooldownMs = Math.min(Math.max(opts.retryAfterMs, 5_000), 30 * 60_000);
    } else if (
      opts.statusCode === 401 ||
      opts.statusCode === 402 ||
      opts.statusCode === 403
    ) {
      // Auth failure, quota exhausted or permission issue: longer initial cooldown
      cooldownMs = Math.min(300_000 * consecutiveFailures, 30 * 60_000);
    } else {
      const idx = Math.min(
        consecutiveFailures - 1,
        BACKOFF_STEPS_MS.length - 1,
      );
      cooldownMs = BACKOFF_STEPS_MS[idx];
    }

    const next: CooldownState = {
      cooldownUntil: now + cooldownMs,
      consecutiveFailures,
      lastError: opts.error.slice(0, 300),
      lastStatusCode: opts.statusCode ?? null,
      lastFailureAt: now,
    };
    this.cooldowns.set(channelId, next);
    return next;
  }

  public clearCooldown(channelId: string, now = Date.now()): void {
    this.cooldowns.delete(channelId);
    this.riskProbationUntil.delete(channelId);
    this.nextAllowedAtByChannel.delete(channelId);
    this.outageTracker.clearChannel(channelId);
    this.keyPool.resetChannel(channelId);
    this.bypassQuotaGuard(channelId, QUOTA_BYPASS_DURATION_MS, now);
  }

  public setChannelProbeStatus(
    channelId: string,
    status: {
      ok: boolean;
      latencyMs: number | null;
      message: string;
      autoRecovered?: boolean;
      now?: number;
    },
  ): ChannelProbeStatus {
    const now = status.now ?? Date.now();
    const prev = this.probeStatuses.get(channelId);
    const next: ChannelProbeStatus = {
      lastProbeAt: now,
      lastProbeOk: status.ok,
      lastProbeLatencyMs: status.latencyMs,
      lastProbeMessage: status.message.slice(0, 200),
      autoRecoveredAt: status.autoRecovered
        ? now
        : status.ok
          ? (prev?.autoRecoveredAt ?? null)
          : null,
    };
    this.probeStatuses.set(channelId, next);
    return next;
  }

  public getChannelProbeStatus(channelId: string): ChannelProbeStatus | null {
    return this.probeStatuses.get(channelId) ?? null;
  }

  public markAutoRecovered(
    channelId: string,
    latencyMs: number | null,
    now = Date.now(),
  ): void {
    this.cooldowns.delete(channelId);
    this.setChannelProbeStatus(channelId, {
      ok: true,
      latencyMs,
      message: '后台探活已恢复',
      autoRecovered: true,
      now,
    });
  }

  // --- Rolling TTFT latency window for P95 adaptive routing ---

  public recordChannelLatency(
    channelId: string,
    ttftMs: number | null | undefined,
    now = Date.now(),
  ): void {
    if (
      typeof ttftMs !== 'number' ||
      !Number.isFinite(ttftMs) ||
      ttftMs < 0
    ) {
      return;
    }
    const cutoff = now - LATENCY_WINDOW_MS;
    let list = this.latencySamples.get(channelId);
    if (!list) {
      list = [];
      this.latencySamples.set(channelId, list);
    }
    let drop = 0;
    while (drop < list.length && list[drop]!.at <= cutoff) {
      drop += 1;
    }
    if (drop > 0) {
      list.splice(0, drop);
    }
    list.push({ at: now, ttftMs: Math.round(ttftMs) });
    if (list.length > MAX_LATENCY_SAMPLES) {
      list.splice(0, list.length - MAX_LATENCY_SAMPLES);
    }
    this.latencyStatsCache.delete(channelId);
  }

  public getChannelRecentLatency(
    channelId: string,
    policy?: AdaptiveRoutingPolicy,
    now = Date.now(),
  ): ChannelRecentLatency {
    const cutoff = now - LATENCY_WINDOW_MS;
    let cached = this.latencyStatsCache.get(channelId);
    if (!cached || cached.oldestAt <= cutoff) {
      const list = this.latencySamples.get(channelId);
      if (!list || list.length === 0) {
        this.latencyStatsCache.delete(channelId);
        return { samples: 0, p50Ms: null, p95Ms: null, adaptiveFactor: 1 };
      }
      let drop = 0;
      while (drop < list.length && list[drop]!.at <= cutoff) {
        drop += 1;
      }
      if (drop > 0) {
        list.splice(0, drop);
      }
      if (list.length === 0) {
        this.latencySamples.delete(channelId);
        this.latencyStatsCache.delete(channelId);
        return { samples: 0, p50Ms: null, p95Ms: null, adaptiveFactor: 1 };
      }
      const sorted = new Array<number>(list.length);
      for (let i = 0; i < list.length; i += 1) {
        sorted[i] = list[i]!.ttftMs;
      }
      sorted.sort((a, b) => a - b);
      cached = {
        samples: list.length,
        p50Ms: pickSortedPercentile(sorted, 0.5),
        p95Ms: pickSortedPercentile(sorted, 0.95),
        oldestAt: list[0]!.at,
      };
      this.latencyStatsCache.set(channelId, cached);
    }

    const { samples, p50Ms, p95Ms } = cached;
    let adaptiveFactor = 1;
    if (
      policy?.enabled &&
      p95Ms !== null &&
      samples >= Math.max(1, policy.minSamples) &&
      p95Ms > policy.slowP95Ms
    ) {
      const floor = Math.max(0.1, Math.min(0.9, policy.minWeightFactor));
      adaptiveFactor = Math.max(
        floor,
        Math.round((policy.slowP95Ms / p95Ms) * 100) / 100,
      );
    }

    return {
      samples,
      p50Ms,
      p95Ms,
      adaptiveFactor,
    };
  }

  public getChannelSnapshot(
    channelId: string,
    now = Date.now(),
    quotaGuardPercent?: number | null,
    adaptivePolicy?: AdaptiveRoutingPolicy,
    lowBalanceGuardCny?: number | null,
    usdToCnyRate = 7.2,
    channel?: ChannelRecord,
  ): ChannelRuntimeSnapshot {
    const cd = this.pruneStaleCooldown(channelId, now);
    const activeCooldown = cd && cd.cooldownUntil > now;
    const quota = this.channelQuotas.get(channelId) ?? null;
    const guard = this.evaluateQuotaGuard(
      channelId,
      quotaGuardPercent,
      now,
      lowBalanceGuardCny,
      usdToCnyRate,
    );
    const probe = this.probeStatuses.get(channelId) ?? null;
    const recentLatency = this.getChannelRecentLatency(
      channelId,
      adaptivePolicy,
      now,
    );

    let selfHosted: SelfHostedTelemetrySnapshot | null = null;
    const storedTelemetry = this.selfHostedTelemetry.get(channelId);
    if (channel?.sourceType === 'self_hosted') {
      if (storedTelemetry) {
        const effectiveMaxConcurrency = this.getEffectiveMaxConcurrency(
          channel,
          now,
        );
        const { loadFactor, loadSaturated } = computeSelfHostedLoad(
          storedTelemetry.kvCacheUsageRatio,
          storedTelemetry.waitingReqs,
          effectiveMaxConcurrency,
        );
        selfHosted = {
          ...storedTelemetry,
          effectiveMaxConcurrency,
          loadFactor,
          loadSaturated,
        };
      }
    } else if (!channel && storedTelemetry) {
      selfHosted = { ...storedTelemetry };
    }

    let subscriptionProtection: SubscriptionProtectionRuntime | null = null;
    if (channel?.sourceType === 'subscription_relay') {
      const policy = channel.protectionPolicy;
      const activeSessions = this.getSubscriptionActiveSessionCount(
        channelId,
        now,
      );
      const pacingRemainingMs = this.getPacingWaitMs(channelId, now);
      const inQuietHours = isWithinBeijingQuietHours(
        policy.quietHoursBeijing,
        now,
      );
      const usage = this.getSubscriptionWindowUsage(channelId, now);
      const winGuard = evaluateSubscriptionWindowGuard({
        policy,
        usage,
        isStickySession: false,
      });
      const sessionFull = activeSessions >= policy.maxActiveSessions;
      const guardedForNewSession =
        winGuard.hardBlocked || winGuard.guardedForNewSession || sessionFull;
      const guardReason =
        winGuard.reason ||
        (sessionFull
          ? `活跃会话已达上限 (${activeSessions}/${policy.maxActiveSessions})`
          : inQuietHours
            ? '处于北京时间静默时段'
            : '');
      subscriptionProtection = {
        activeSessions,
        maxActiveSessions: policy.maxActiveSessions,
        pacingRemainingMs,
        inQuietHours,
        window5hRequests: usage.requests5h,
        window5hTokens: usage.tokens5h,
        windowDailyRequests: usage.dailyRequests,
        windowWeeklyCostCny: usage.weeklyCostCny,
        highestWindowPercent: winGuard.highestPercent,
        guardedForNewSession,
        guardReason,
      };
    }

    const poolCount = channel
      ? channel.apiKeys && channel.apiKeys.length > 0
        ? channel.apiKeys.length
        : channel.apiKey
          ? 1
          : 0
      : 0;
    const keyPool =
      poolCount > 0
        ? this.keyPool.getPoolSummary(channelId, poolCount, now)
        : undefined;

    return {
      activeConcurrency: this.getActiveCount(channelId),
      rpmCurrent: this.getChannelRpm(channelId, now),
      inCooldown: Boolean(activeCooldown),
      cooldownRemainingSec: activeCooldown
        ? Math.ceil((cd.cooldownUntil - now) / 1000)
        : 0,
      cooldownUntil: activeCooldown ? cd.cooldownUntil : null,
      consecutiveFailures: cd?.consecutiveFailures ?? 0,
      lastError: cd?.lastError ?? '',
      lastStatusCode: cd?.lastStatusCode ?? null,
      quota,
      quotaGuarded: guard.guarded,
      quotaGuardReason: guard.reason,
      probe,
      recentLatency,
      selfHosted,
      subscriptionProtection,
      ...(keyPool ? { keyPool } : {}),
    };
  }

  // --- Sticky sessions ---

  public getStickyChannel(
    fingerprint: string,
    now = Date.now(),
  ): string | undefined {
    const entry = this.stickyMap.get(fingerprint);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.stickyMap.delete(fingerprint);
      return undefined;
    }
    // Refresh LRU order
    this.stickyMap.delete(fingerprint);
    this.stickyMap.set(fingerprint, { ...entry, updatedAt: now });
    return entry.channelId;
  }

  public setStickyChannel(
    fingerprint: string,
    channelId: string,
    ttlSeconds: number,
    now = Date.now(),
  ): void {
    if (!fingerprint || ttlSeconds <= 0) return;
    if (this.stickyMap.has(fingerprint)) {
      this.stickyMap.delete(fingerprint);
    }
    this.stickyMap.set(fingerprint, {
      channelId,
      expiresAt: now + ttlSeconds * 1000,
      updatedAt: now,
    });
    if (this.stickyMap.size > MAX_STICKY_ENTRIES) {
      const oldestKey = this.stickyMap.keys().next().value;
      if (oldestKey !== undefined) {
        this.stickyMap.delete(oldestKey);
      }
    }
  }

  public removeChannel(channelId: string): void {
    this.activeCounts.delete(channelId);
    this.elasticSlotInUse.delete(channelId);
    this.cooldowns.delete(channelId);
    this.channelTimestamps.delete(channelId);
    this.channelQuotas.delete(channelId);
    this.quotaBypassUntil.delete(channelId);
    this.probeStatuses.delete(channelId);
    this.latencySamples.delete(channelId);
    this.selfHostedTelemetry.delete(channelId);
    this.aimdStates.delete(channelId);
    this.riskProbationUntil.delete(channelId);
    this.subscriptionSessions.delete(channelId);
    this.nextAllowedAtByChannel.delete(channelId);
    this.subscriptionUsageBuckets.delete(channelId);
    this.outageTracker.clearChannel(channelId);
    this.keyPool.resetChannel(channelId);
    for (const [fp, entry] of this.stickyMap.entries()) {
      if (entry.channelId === channelId) {
        this.stickyMap.delete(fp);
      }
    }
  }

  public removeApiKey(apiKeyId: string): void {
    this.keyActiveCounts.delete(apiKeyId);
    this.keyTimestamps.delete(apiKeyId);
    this.rateLimiter.removeApiKey(apiKeyId);
  }

  public removeMember(memberId: string): void {
    this.rateLimiter.removeMember(memberId);
  }

  public getStickyCount(now = Date.now()): number {
    let count = 0;
    for (const [fp, entry] of this.stickyMap.entries()) {
      if (entry.expiresAt <= now) {
        this.stickyMap.delete(fp);
      } else {
        count += 1;
      }
    }
    return count;
  }
}
