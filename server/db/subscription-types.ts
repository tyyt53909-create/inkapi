import type { SubscriptionWindowUsageSnapshot } from '../core/subscriptions/bucket-tracker.js';

export type SubscriptionStatus = 'active' | 'expired' | 'canceled';
export type PlanFallbackPolicy = 'fallback_to_wallet' | 'hard_stop';
export type PlanBillingUnit = 'credits' | 'cny';

export interface SubscriptionPlanSnapshot {
  code: string;
  version: number;
  name: string;
  priceMicroCny: number;
  durationDays: number;
  window5hEnabled: boolean;
  dailyLimitEnabled: boolean;
  monthlyLimitEnabled: boolean;
  window5hMicroCny: number;
  dailyLimitMicroCny: number;
  monthlyLimitMicroCny: number;
  window5hCreditsMicro: number;
  dailyLimitCreditsMicro: number;
  monthlyLimitCreditsMicro: number;
  resourceTier: string;
  preferChannelGroup: string;
  fallbackChannelGroup: string;
  allowedModels: string[];
  fallbackPolicy: PlanFallbackPolicy;
  billingUnit: PlanBillingUnit;
}

export class SubscriptionError extends Error {
  constructor(
    public readonly code:
      | 'plan_not_found'
      | 'plan_disabled'
      | 'subscription_not_found'
      | 'invalid_input'
      | 'user_not_found',
    message: string,
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'SubscriptionError';
  }
}

export interface SubscriptionPlanRecord {
  code: string;
  version: number;
  name: string;
  priceMicroCny: number;
  priceCny: number;
  priceCredits: number;
  durationDays: number;
  window5hEnabled: boolean;
  dailyLimitEnabled: boolean;
  monthlyLimitEnabled: boolean;
  window5hMicroCny: number;
  window5hCreditsMicro: number;
  window5hCredits: number;
  dailyLimitMicroCny: number;
  dailyLimitCreditsMicro: number;
  dailyLimitCredits: number;
  monthlyLimitMicroCny: number;
  monthlyLimitCreditsMicro: number;
  monthlyLimitCredits: number;
  resourceTier: string;
  defaultFallbackPolicy: PlanFallbackPolicy;
  preferChannelGroup: string;
  fallbackChannelGroup: string;
  allowedModels: string[];
  enabled: boolean;
  sortOrder: number;
  updatedAt: number;
  badge: string;
  valueLeverage: string;
  maxConcurrency: number;
  rpmLimit: number;
  targetUsers: string;
  billingUnit: PlanBillingUnit;
}

export interface UpsertSubscriptionPlanInput {
  code: string;
  name: string;
  priceMicroCny: number;
  durationDays?: number;
  window5hEnabled?: boolean;
  dailyLimitEnabled?: boolean;
  monthlyLimitEnabled?: boolean;
  window5hMicroCny: number;
  dailyLimitMicroCny: number;
  monthlyLimitMicroCny: number;
  window5hCredits?: number;
  dailyLimitCredits?: number;
  monthlyLimitCredits?: number;
  window5hCreditsMicro?: number;
  dailyLimitCreditsMicro?: number;
  monthlyLimitCreditsMicro?: number;
  resourceTier?: string;
  defaultFallbackPolicy?: PlanFallbackPolicy;
  preferChannelGroup?: string;
  fallbackChannelGroup?: string;
  allowedModels?: string[];
  enabled?: boolean;
  sortOrder?: number;
  badge?: string;
  valueLeverage?: string;
  maxConcurrency?: number;
  rpmLimit?: number;
  targetUsers?: string;
  billingUnit?: PlanBillingUnit;
}

export interface UserSubscriptionRecord {
  id: string;
  userId: string;
  walletMemberId: string | null;
  planCode: string;
  planVersion: number;
  planSnapshot: SubscriptionPlanSnapshot | null;
  status: SubscriptionStatus;
  startedAt: number;
  expiresAt: number;
  sourceOrderId: string | null;
  autoFallbackWallet: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ActiveUserSubscription {
  subscription: UserSubscriptionRecord;
  plan: SubscriptionPlanRecord;
}

export interface ActivateUserSubscriptionFromOrderInput {
  userId: string;
  walletMemberId?: string | null;
  planCode: string;
  sourceOrderId: string;
  durationDays?: number;
  autoFallbackWallet?: boolean;
  allowDisabledPlan?: boolean;
  planSnapshot?: SubscriptionPlanSnapshot | null;
  now?: number;
}

export interface ActivateUserSubscriptionResult {
  subscription: UserSubscriptionRecord;
  plan: SubscriptionPlanRecord;
  idempotentReplay: boolean;
  extendedExisting: boolean;
}

export interface RollbackSubscriptionForOrderRefundInput {
  userId: string;
  sourceOrderId: string;
  refundRatio?: number;
  durationDays?: number;
  now?: number;
}

export interface RollbackSubscriptionForOrderRefundResult {
  matched: boolean;
  action: 'none' | 'idempotent_replay' | 'shortened' | 'canceled';
  subscription: UserSubscriptionRecord | null;
  deductedDurationMs: number;
  previousExpiresAt: number | null;
  nextExpiresAt: number | null;
}

export interface SubscriptionOrderContribution {
  orderId: string;
  addedDurationMs: number;
  refundedDurationMs: number;
  activatedAt: number;
}

export interface SubscriptionMeta {
  orderContributions?: SubscriptionOrderContribution[];
}

export interface SubscriptionUsageDetailView {
  subscription: UserSubscriptionRecord;
  plan: SubscriptionPlanRecord;
  usage: SubscriptionWindowUsageSnapshot;
  pendingPlanMicroCny: number;
  remaining5hMicroCny: number;
  remainingDailyMicroCny: number;
  remainingMonthlyMicroCny: number;
  planRemainingMicroCny: number;
  planRemainingCredits: number;
  limitingWindow: 'window_5h' | 'daily' | 'monthly' | null;
  window5hPercent: number;
  dailyPercent: number;
  monthlyPercent: number;
  remainingDays: number;
}

export interface SubscriptionPlanRow extends Record<string, unknown> {
  code: string;
  version?: number;
  name: string;
  price_micro_cny: number;
  duration_days: number;
  window_5h_enabled?: number;
  daily_limit_enabled?: number;
  monthly_limit_enabled?: number;
  window_5h_micro_cny: number;
  daily_limit_micro_cny: number;
  monthly_limit_micro_cny: number;
  window_5h_credits_micro?: number;
  daily_limit_credits_micro?: number;
  monthly_limit_credits_micro?: number;
  resource_tier?: string;
  default_fallback_policy?: string;
  prefer_channel_group: string;
  fallback_channel_group: string;
  allowed_models_json: string;
  enabled: number;
  sort_order: number;
  updated_at: number;
  badge?: string;
  value_leverage?: string;
  max_concurrency?: number;
  rpm_limit?: number;
  target_users?: string;
  billing_unit?: string;
}

export interface UserSubscriptionRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  wallet_member_id: string | null;
  plan_code: string;
  plan_version?: number;
  plan_snapshot_json?: string | null;
  status: string;
  started_at: number;
  expires_at: number;
  source_order_id: string | null;
  auto_fallback_wallet: number;
  meta_json?: string | null;
  created_at: number;
  updated_at: number;
}

export function parseSubscriptionMeta(
  raw: string | null | undefined,
): SubscriptionMeta {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw) as { orderContributions?: unknown };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray(parsed.orderContributions)
    ) {
      return {};
    }
    const contributions: SubscriptionOrderContribution[] = [];
    for (const item of parsed.orderContributions) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const orderId = typeof rec.orderId === 'string' ? rec.orderId.trim() : '';
      if (!orderId) continue;
      const addedDurationMs = Math.max(
        0,
        Math.round(Number(rec.addedDurationMs ?? 0)),
      );
      const refundedDurationMs = Math.max(
        0,
        Math.min(addedDurationMs, Math.round(Number(rec.refundedDurationMs ?? 0))),
      );
      contributions.push({
        orderId,
        addedDurationMs,
        refundedDurationMs,
        activatedAt: Math.round(Number(rec.activatedAt ?? 0)),
      });
    }
    return contributions.length > 0 ? { orderContributions: contributions } : {};
  } catch {
    return {};
  }
}

export function emptyRollbackResult(): RollbackSubscriptionForOrderRefundResult {
  return {
    matched: false,
    action: 'none',
    subscription: null,
    deductedDurationMs: 0,
    previousExpiresAt: null,
    nextExpiresAt: null,
  };
}

export function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    );
  } catch {
    return [];
  }
}

export function inferPlanResourceTier(code: string): string {
  const lower = code.trim().toLowerCase();
  if (lower.includes('max')) return 'max';
  if (lower.includes('pro')) return 'pro';
  return 'standard';
}

export function buildPlanSnapshotFromPlan(
  plan: SubscriptionPlanRecord,
  fallbackPolicy?: PlanFallbackPolicy,
): SubscriptionPlanSnapshot {
  return {
    code: plan.code,
    version: plan.version,
    name: plan.name,
    priceMicroCny: plan.priceMicroCny,
    durationDays: plan.durationDays,
    window5hEnabled: plan.window5hEnabled,
    dailyLimitEnabled: plan.dailyLimitEnabled,
    monthlyLimitEnabled: plan.monthlyLimitEnabled,
    window5hMicroCny: plan.window5hMicroCny,
    dailyLimitMicroCny: plan.dailyLimitMicroCny,
    monthlyLimitMicroCny: plan.monthlyLimitMicroCny,
    window5hCreditsMicro: plan.window5hCreditsMicro,
    dailyLimitCreditsMicro: plan.dailyLimitCreditsMicro,
    monthlyLimitCreditsMicro: plan.monthlyLimitCreditsMicro,
    resourceTier: plan.resourceTier,
    preferChannelGroup: plan.preferChannelGroup,
    fallbackChannelGroup: plan.fallbackChannelGroup,
    allowedModels: [...plan.allowedModels],
    fallbackPolicy: fallbackPolicy ?? plan.defaultFallbackPolicy,
    billingUnit: plan.billingUnit,
  };
}
