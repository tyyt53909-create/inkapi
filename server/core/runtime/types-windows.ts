import type { ChannelRecord } from '../../db/repositories.js';
import type { SelfHostedTelemetrySnapshot } from '../self-hosted-poller.js';

export interface CooldownState {
  cooldownUntil: number;
  consecutiveFailures: number;
  lastError: string;
  lastStatusCode: number | null;
  lastFailureAt: number;
}

export interface StickyEntry {
  channelId: string;
  expiresAt: number;
  updatedAt: number;
}

export interface UsageWindowMeter {
  status: string;
  percent: number;
  resetsAt: string | null;
  /** v0.19 M5: Pre-rounding raw used percentage & decimal precision preserved for estimator. */
  rawPercent?: number;
  precisionDecimals?: number;
  rawUsedAmount?: number | null;
  rawLimitAmount?: number | null;
  rawUnit?: string;
}

export interface BalanceMeter {
  currency: 'USD' | 'CNY';
  total: number | null;
  used: number | null;
  remaining: number | null;
  unlimited: boolean;
  expiresAt?: number | null;
  planName?: string | null;
}

export interface KeyBalanceEntry {
  keyIndex: number;
  maskedKey: string;
  currency: 'USD' | 'CNY';
  total: number | null;
  used: number | null;
  remaining: number | null;
  unlimited: boolean;
  expiresAt?: number | null;
  planName?: string | null;
  depleted: boolean;
  error: string;
}

export type QuotaSnapshotSource =
  | 'opencode-go'
  | 'new-api'
  | 'sub2api'
  | 'openai-billing'
  | 'deepseek-balance';

export interface ChannelQuotaSnapshot {
  source: QuotaSnapshotSource;
  rolling: UsageWindowMeter | null;
  weekly: UsageWindowMeter | null;
  monthly: UsageWindowMeter | null;
  balance: BalanceMeter | null;
  keyBalances?: KeyBalanceEntry[];
  fetchedAt: number;
  error: string;
}

export interface QuotaGuardEvaluation {
  guarded: boolean;
  reason: string;
  triggerWindow: 'rolling' | 'weekly' | 'monthly' | 'balance' | null;
  triggerPercent: number | null;
  resetsAt: string | null;
}

export interface ChannelProbeStatus {
  lastProbeAt: number;
  lastProbeOk: boolean;
  lastProbeLatencyMs: number | null;
  lastProbeMessage: string;
  autoRecoveredAt: number | null;
}

export interface ChannelRecentLatency {
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  adaptiveFactor: number;
}

export interface AdaptiveRoutingPolicy {
  enabled: boolean;
  slowP95Ms: number;
  minSamples: number;
  minWeightFactor: number;
}

export interface PendingCostReservation {
  id: string;
  apiKeyId: string;
  memberId: string | null;
  costCny: number;
  costMicro: number;
}

export interface SubscriptionProtectionRuntime {
  activeSessions: number;
  maxActiveSessions: number;
  pacingRemainingMs: number;
  inQuietHours: boolean;
  window5hRequests: number;
  window5hTokens: number;
  windowDailyRequests: number;
  windowWeeklyCostCny: number;
  highestWindowPercent: number | null;
  guardedForNewSession: boolean;
  guardReason: string;
}

export interface ChannelRuntimeSnapshot {
  activeConcurrency: number;
  rpmCurrent: number;
  inCooldown: boolean;
  cooldownRemainingSec: number;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  lastError: string;
  lastStatusCode: number | null;
  quota: ChannelQuotaSnapshot | null;
  quotaGuarded: boolean;
  quotaGuardReason: string;
  probe: ChannelProbeStatus | null;
  recentLatency?: ChannelRecentLatency;
  selfHosted?: SelfHostedTelemetrySnapshot | null;
  subscriptionProtection?: SubscriptionProtectionRuntime | null;
  keyPool?: {
    totalKeys: number;
    healthyKeys: number;
    cooledKeys: number;
    depletedKeys?: number;
  };
}

export interface AimdChannelState {
  effectiveMaxConcurrency: number;
  peakActiveSinceEval: number;
  lastIncreaseAt: number;
  lastDecreaseAt: number;
  windowErrorCount: number;
  lastErrorAt: number;
  prevPreemptionsTotal: number | null;
}

export interface SubscriptionUsageBucket {
  requests: number;
  tokens: number;
  costCny: number;
}

export const MAX_STICKY_ENTRIES = 2000;
export const BACKOFF_STEPS_MS = [30_000, 120_000, 300_000, 600_000];
export const RPM_WINDOW_MS = 60_000;
export const QUOTA_BYPASS_DURATION_MS = 15 * 60_000;
export const FAILURE_DECAY_AFTER_EXPIRY_MS = 30 * 60_000;
export const LATENCY_WINDOW_MS = 30 * 60_000;
export const MAX_LATENCY_SAMPLES = 60;
export const AIMD_INCREASE_INTERVAL_MS = 30_000;
export const AIMD_DECREASE_COOLDOWN_MS = 15_000;
export const AIMD_DEFAULT_SLOW_P95_MS = 4_000;
export const SUBSCRIPTION_BUCKET_MS = 5 * 60_000;
export const SUBSCRIPTION_5H_MS = 5 * 60 * 60_000;
export const SUBSCRIPTION_7D_MS = 7 * 24 * 60 * 60_000;
export const MAX_SUBSCRIPTION_SESSIONS_PER_CHANNEL = 1000;

export function clampInt(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function seedAimdConcurrency(
  channel: Pick<
    ChannelRecord,
    'maxConcurrency' | 'minConcurrency' | 'engineType'
  >,
  telemetry?: Pick<SelfHostedTelemetrySnapshot, 'engineType' | 'totalSlots'> | null,
): number {
  const maxC = Math.max(1, Math.round(channel.maxConcurrency || 1));
  const minC = clampInt(channel.minConcurrency || 1, 1, maxC);
  const resolvedEngine =
    telemetry?.engineType ??
    (channel.engineType !== 'auto' && channel.engineType !== 'cloud'
      ? channel.engineType
      : 'openai-compatible');

  if (resolvedEngine === 'llamacpp') {
    const slots =
      telemetry?.totalSlots && telemetry.totalSlots > 0
        ? telemetry.totalSlots
        : 2;
    return clampInt(slots, minC, maxC);
  }
  if (resolvedEngine === 'ollama') {
    return clampInt(2, minC, maxC);
  }
  return clampInt(8, minC, maxC);
}

export function pickSortedPercentile(
  sorted: number[],
  q: number,
): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return Math.round(sorted[0]!);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return Math.round(sorted[lo]!);
  return Math.round(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo));
}

export function pruneTimestamps(
  list: number[] | undefined,
  now: number,
): number[] {
  if (!list || list.length === 0) return [];
  const cutoff = now - RPM_WINDOW_MS;
  let firstValid = 0;
  while (firstValid < list.length && list[firstValid] <= cutoff) {
    firstValid += 1;
  }
  return firstValid === 0 ? list : list.slice(firstValid);
}

export function isMeterActive(
  meter: UsageWindowMeter | null,
  now: number,
): boolean {
  if (!meter) return false;
  if (meter.resetsAt) {
    const resetMs = Date.parse(meter.resetsAt);
    if (!Number.isNaN(resetMs) && resetMs <= now) {
      return false;
    }
  }
  return true;
}

export function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1000);
  }

  const targetDate = Date.parse(trimmed);
  if (!Number.isNaN(targetDate)) {
    const diff = targetDate - Date.now();
    return diff > 0 ? diff : null;
  }

  return null;
}
