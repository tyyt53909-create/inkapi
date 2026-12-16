import { creditsMicroToCredits } from '../core/credits/units.js';
import {
  getCatalogPlanMetadata,
  microCnyToCny,
  microCnyToCredits,
} from '../core/subscriptions/plans-catalog.js';
import {
  inferPlanResourceTier,
  safeParseStringArray,
  type PlanBillingUnit,
  type PlanFallbackPolicy,
  type SubscriptionPlanRecord,
  type SubscriptionPlanRow,
  type SubscriptionPlanSnapshot,
  type SubscriptionStatus,
  type UserSubscriptionRecord,
  type UserSubscriptionRow,
} from './subscription-types.js';

export function parsePlanSnapshot(
  raw: string | null | undefined,
): SubscriptionPlanSnapshot | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const code = typeof parsed.code === 'string' ? parsed.code.trim() : '';
    if (!code) return null;
    const w5hMicro = Math.max(0, Math.round(Number(parsed.window5hMicroCny ?? 0)));
    const dailyMicro = Math.max(0, Math.round(Number(parsed.dailyLimitMicroCny ?? 0)));
    const monthlyMicro = Math.max(0, Math.round(Number(parsed.monthlyLimitMicroCny ?? 0)));
    const w5hCr = Math.max(
      0,
      Math.round(Number(parsed.window5hCreditsMicro ?? w5hMicro)),
    );
    const dailyCr = Math.max(
      0,
      Math.round(Number(parsed.dailyLimitCreditsMicro ?? dailyMicro)),
    );
    const monthlyCr = Math.max(
      0,
      Math.round(Number(parsed.monthlyLimitCreditsMicro ?? monthlyMicro)),
    );
    const allowedModels = Array.isArray(parsed.allowedModels)
      ? parsed.allowedModels
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.trim())
          .filter(Boolean)
      : [];
    return {
      code,
      version: Math.max(1, Math.round(Number(parsed.version ?? 1))),
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : code,
      priceMicroCny: Math.max(0, Math.round(Number(parsed.priceMicroCny ?? 0))),
      durationDays: Math.max(1, Math.round(Number(parsed.durationDays ?? 30))),
      window5hEnabled: parsed.window5hEnabled !== false,
      dailyLimitEnabled: parsed.dailyLimitEnabled !== false,
      monthlyLimitEnabled: parsed.monthlyLimitEnabled !== false,
      window5hMicroCny: w5hMicro,
      dailyLimitMicroCny: dailyMicro,
      monthlyLimitMicroCny: monthlyMicro,
      window5hCreditsMicro: w5hCr,
      dailyLimitCreditsMicro: dailyCr,
      monthlyLimitCreditsMicro: monthlyCr,
      resourceTier:
        typeof parsed.resourceTier === 'string' && parsed.resourceTier.trim()
          ? parsed.resourceTier.trim()
          : inferPlanResourceTier(code),
      preferChannelGroup:
        typeof parsed.preferChannelGroup === 'string' &&
        parsed.preferChannelGroup.trim()
          ? parsed.preferChannelGroup.trim()
          : 'economy_pool',
      fallbackChannelGroup:
        typeof parsed.fallbackChannelGroup === 'string' &&
        parsed.fallbackChannelGroup.trim()
          ? parsed.fallbackChannelGroup.trim()
          : 'official_pool',
      allowedModels,
      fallbackPolicy:
        parsed.fallbackPolicy === 'hard_stop'
          ? 'hard_stop'
          : 'fallback_to_wallet',
      billingUnit: parsed.billingUnit === 'cny' ? 'cny' : 'credits',
    };
  } catch {
    return null;
  }
}

export function applySnapshotToPlan(
  livePlan: SubscriptionPlanRecord | null,
  sub: UserSubscriptionRecord,
): SubscriptionPlanRecord | null {
  const snap = sub.planSnapshot;
  if (!snap) return livePlan;
  const meta = getCatalogPlanMetadata(snap.code);
  return {
    code: snap.code,
    version: snap.version,
    name: snap.name,
    priceMicroCny: snap.priceMicroCny,
    priceCny: microCnyToCny(snap.priceMicroCny),
    priceCredits: microCnyToCredits(snap.priceMicroCny),
    durationDays: snap.durationDays,
    window5hEnabled: snap.window5hEnabled !== false,
    dailyLimitEnabled: snap.dailyLimitEnabled !== false,
    monthlyLimitEnabled: snap.monthlyLimitEnabled !== false,
    window5hMicroCny: snap.window5hMicroCny,
    window5hCreditsMicro: snap.window5hCreditsMicro,
    window5hCredits: creditsMicroToCredits(snap.window5hCreditsMicro),
    dailyLimitMicroCny: snap.dailyLimitMicroCny,
    dailyLimitCreditsMicro: snap.dailyLimitCreditsMicro,
    dailyLimitCredits: creditsMicroToCredits(snap.dailyLimitCreditsMicro),
    monthlyLimitMicroCny: snap.monthlyLimitMicroCny,
    monthlyLimitCreditsMicro: snap.monthlyLimitCreditsMicro,
    monthlyLimitCredits: creditsMicroToCredits(snap.monthlyLimitCreditsMicro),
    resourceTier: snap.resourceTier,
    defaultFallbackPolicy: snap.fallbackPolicy,
    preferChannelGroup: snap.preferChannelGroup,
    fallbackChannelGroup: snap.fallbackChannelGroup,
    allowedModels: [...snap.allowedModels],
    enabled: livePlan?.enabled ?? true,
    sortOrder: livePlan?.sortOrder ?? meta?.sortOrder ?? 50,
    updatedAt: livePlan?.updatedAt ?? sub.createdAt,
    badge: livePlan?.badge ?? meta?.badge ?? '',
    valueLeverage: livePlan?.valueLeverage ?? meta?.valueLeverage ?? '',
    maxConcurrency: livePlan?.maxConcurrency ?? meta?.maxConcurrency ?? 3,
    rpmLimit: livePlan?.rpmLimit ?? meta?.rpmLimit ?? 30,
    targetUsers: livePlan?.targetUsers ?? meta?.targetUsers ?? '',
    billingUnit: snap.billingUnit === 'cny' ? 'cny' : 'credits',
  };
}

export function mapPlanRow(row: SubscriptionPlanRow): SubscriptionPlanRecord {
  const code = String(row.code);
  const meta = getCatalogPlanMetadata(code);
  const priceMicroCny = Math.max(0, Math.round(Number(row.price_micro_cny ?? 0)));
  const window5hEnabled =
    row.window_5h_enabled === undefined ? true : Number(row.window_5h_enabled) !== 0;
  const dailyLimitEnabled =
    row.daily_limit_enabled === undefined
      ? true
      : Number(row.daily_limit_enabled) !== 0;
  const monthlyLimitEnabled =
    row.monthly_limit_enabled === undefined
      ? true
      : Number(row.monthly_limit_enabled) !== 0;
  const window5hMicroCny = Math.max(
    0,
    Math.round(Number(row.window_5h_micro_cny ?? 0)),
  );
  const dailyLimitMicroCny = Math.max(
    0,
    Math.round(Number(row.daily_limit_micro_cny ?? 0)),
  );
  const monthlyLimitMicroCny = Math.max(
    0,
    Math.round(Number(row.monthly_limit_micro_cny ?? 0)),
  );
  const window5hCreditsMicro =
    row.window_5h_credits_micro !== undefined &&
    Number(row.window_5h_credits_micro) > 0
      ? Math.round(Number(row.window_5h_credits_micro))
      : window5hMicroCny;
  const dailyLimitCreditsMicro =
    row.daily_limit_credits_micro !== undefined &&
    Number(row.daily_limit_credits_micro) > 0
      ? Math.round(Number(row.daily_limit_credits_micro))
      : dailyLimitMicroCny;
  const monthlyLimitCreditsMicro =
    row.monthly_limit_credits_micro !== undefined &&
    Number(row.monthly_limit_credits_micro) > 0
      ? Math.round(Number(row.monthly_limit_credits_micro))
      : monthlyLimitMicroCny;
  const resourceTier =
    typeof row.resource_tier === 'string' && row.resource_tier.trim()
      ? row.resource_tier.trim()
      : inferPlanResourceTier(code);
  const defaultFallbackPolicy: PlanFallbackPolicy =
    row.default_fallback_policy === 'hard_stop'
      ? 'hard_stop'
      : 'fallback_to_wallet';
  const billingUnit: PlanBillingUnit =
    row.billing_unit === 'cny' ? 'cny' : 'credits';
  const badge =
    row.badge !== undefined && row.badge !== null
      ? String(row.badge)
      : (meta?.badge ?? '');
  const valueLeverage =
    row.value_leverage !== undefined && row.value_leverage !== null
      ? String(row.value_leverage)
      : (meta?.valueLeverage ?? '');
  const maxConcurrency =
    row.max_concurrency !== undefined &&
    row.max_concurrency !== null &&
    Number(row.max_concurrency) > 0
      ? Math.round(Number(row.max_concurrency))
      : (meta?.maxConcurrency ?? 3);
  const rpmLimit =
    row.rpm_limit !== undefined &&
    row.rpm_limit !== null &&
    Number(row.rpm_limit) > 0
      ? Math.round(Number(row.rpm_limit))
      : (meta?.rpmLimit ?? 30);
  const targetUsers =
    row.target_users !== undefined && row.target_users !== null
      ? String(row.target_users)
      : (meta?.targetUsers ?? '');
  return {
    code,
    version: Math.max(1, Math.round(Number(row.version ?? 1))),
    name: String(row.name),
    priceMicroCny,
    priceCny: microCnyToCny(priceMicroCny),
    priceCredits: microCnyToCredits(priceMicroCny),
    durationDays: Math.max(1, Math.round(Number(row.duration_days ?? 30))),
    window5hEnabled,
    dailyLimitEnabled,
    monthlyLimitEnabled,
    window5hMicroCny,
    window5hCreditsMicro,
    window5hCredits: creditsMicroToCredits(window5hCreditsMicro),
    dailyLimitMicroCny,
    dailyLimitCreditsMicro,
    dailyLimitCredits: creditsMicroToCredits(dailyLimitCreditsMicro),
    monthlyLimitMicroCny,
    monthlyLimitCreditsMicro,
    monthlyLimitCredits: creditsMicroToCredits(monthlyLimitCreditsMicro),
    resourceTier,
    defaultFallbackPolicy,
    preferChannelGroup: String(row.prefer_channel_group || 'economy_pool'),
    fallbackChannelGroup: String(row.fallback_channel_group || 'official_pool'),
    allowedModels: safeParseStringArray(row.allowed_models_json),
    enabled: Number(row.enabled ?? 1) !== 0,
    sortOrder: Math.round(Number(row.sort_order ?? 0)),
    updatedAt: Math.round(Number(row.updated_at ?? 0)),
    badge,
    valueLeverage,
    maxConcurrency,
    rpmLimit,
    targetUsers,
    billingUnit,
  };
}

export function mapSubscriptionRow(row: UserSubscriptionRow): UserSubscriptionRecord {
  const rawStatus = String(row.status || 'active');
  const status: SubscriptionStatus =
    rawStatus === 'expired' || rawStatus === 'canceled' ? rawStatus : 'active';
  const planSnapshot = parsePlanSnapshot(row.plan_snapshot_json);
  return {
    id: String(row.id),
    userId: String(row.user_id),
    walletMemberId: row.wallet_member_id ? String(row.wallet_member_id) : null,
    planCode: String(row.plan_code),
    planVersion: Math.max(
      1,
      Math.round(Number(row.plan_version ?? planSnapshot?.version ?? 1)),
    ),
    planSnapshot,
    status,
    startedAt: Math.round(Number(row.started_at ?? 0)),
    expiresAt: Math.round(Number(row.expires_at ?? 0)),
    sourceOrderId: row.source_order_id ? String(row.source_order_id) : null,
    autoFallbackWallet: Number(row.auto_fallback_wallet ?? 1) !== 0,
    createdAt: Math.round(Number(row.created_at ?? 0)),
    updatedAt: Math.round(Number(row.updated_at ?? 0)),
  };
}
