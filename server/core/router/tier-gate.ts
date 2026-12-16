import type { ChannelRecord } from '../../db/repositories.js';
import { getCreditsRepository } from '../../db/credits-repo.js';
import { PLATFORM_MERCHANT_ID, type FlashDatabase } from '../../db/sqlite.js';
import { getSubscriptionRepository } from '../../db/subscription-repo.js';
import { wildcardMatch } from '../pricing.js';

export type ChannelAccessMode =
  | 'standard'
  | 'plan'
  | 'trial_promo'
  | 'paid_authorized'
  | 'requires_paid_auth'
  | 'denied';

export interface ActiveScopedPromoRule {
  id: string;
  label: string;
  issuerMerchantId: string;
  allowedModels: string[];
  allowedChannelGroups: string[];
  bypassPlanGate: boolean;
  remainingMicroCny: number;
  expiresAt: number | null;
}

export interface ChannelModelAccessDecision {
  allowed: boolean;
  accessMode: ChannelAccessMode;
  reason: string;
  matchedPromoIds: string[];
}

export interface PlanTierAccessContext {
  activePlanCode: string | null;
  activePlanVersion: number | null;
  activePlanResourceTier: string | null;
  activePlanAllowedModels: string[];
  /** True ONLY when caller has positive real paid balance (never general promo). */
  hasRealPaidBalance: boolean;
  /** Legacy compatibility alias (real paid balance or unlimited wallet). */
  hasPaygBalance: boolean;
  /** True ONLY when caller explicitly authorized paid PAYG access for high-tier resources. */
  explicitPaidAuth: boolean;
  scopedPromos: ActiveScopedPromoRule[];
  /** Legacy group sets for unrestricted-model bypass promos. */
  bypassPromoGroups: Set<string>;
  bypassPromoAnyGroup: boolean;
}

const PAID_AUTH_TRUTHY = new Set(['1', 'true', 'yes', 'allow', 'authorized']);

export function extractExplicitPaidAuthorization(
  headers?: Headers | Record<string, string | undefined> | null,
): boolean {
  if (!headers) return false;
  let raw: string | null | undefined;
  if (typeof (headers as Headers).get === 'function') {
    const h = headers as Headers;
    raw =
      h.get('x-flash-allow-paid') ??
      h.get('x-flash-paid-auth') ??
      h.get('x-flash-authorize-paid');
  } else {
    const rec = headers as Record<string, string | undefined>;
    raw =
      rec['x-flash-allow-paid'] ??
      rec['X-Flash-Allow-Paid'] ??
      rec['x-flash-paid-auth'] ??
      rec['X-Flash-Paid-Auth'] ??
      rec['x-flash-authorize-paid'];
  }
  if (!raw) return false;
  return PAID_AUTH_TRUTHY.has(raw.trim().toLowerCase());
}

function safeParseStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function matchesPlanModels(
  allowedModels: readonly string[],
  modelId?: string | null,
): boolean {
  if (!allowedModels || allowedModels.length === 0) return true;
  const clean = modelId?.trim();
  if (!clean) return true;
  return allowedModels.some((pat) => wildcardMatch(pat, clean));
}

function promoMatchesChannelAndModel(
  promo: ActiveScopedPromoRule,
  channel: Pick<ChannelRecord, 'channelGroup' | 'ownerMerchantId'>,
  modelId?: string | null,
): boolean {
  const channelOwner = (channel.ownerMerchantId || PLATFORM_MERCHANT_ID).trim();
  if (promo.issuerMerchantId !== channelOwner) {
    return false;
  }
  const chGroup = (channel.channelGroup || 'default').trim().toLowerCase();
  if (
    promo.allowedChannelGroups.length > 0 &&
    !promo.allowedChannelGroups.some((g) => g.toLowerCase() === chGroup)
  ) {
    return false;
  }
  const cleanModel = modelId?.trim();
  if (promo.allowedModels.length > 0 && cleanModel) {
    return promo.allowedModels.some((pat) => wildcardMatch(pat, cleanModel));
  }
  return true;
}

/**
 * Single source of truth for resolving a caller's subscription plan tier,
 * real paid balance (excluding general promo), explicit paid authorization,
 * and active scoped promo grants. Shared across `/v1/models`, `/v1beta/models`,
 * `/v1/quota`, `/api/me`, `/api/me/playground/models-catalog`, `key-test`,
 * explicit `@channel/model` pins, model aliases, and actual inference routing.
 */
export function resolveCallerPlanTierContext(params: {
  db: FlashDatabase;
  ownerUserId?: string | null;
  walletMemberId?: string | null;
  walletSpendableMicro?: number | null;
  explicitPaidAuth?: boolean;
  now?: number;
}): PlanTierAccessContext {
  const now = params.now ?? Date.now();
  const userId = params.ownerUserId?.trim() || null;
  const walletId = params.walletMemberId?.trim() || null;

  let activePlanCode: string | null = null;
  let activePlanVersion: number | null = null;
  let activePlanResourceTier: string | null = null;
  let activePlanAllowedModels: string[] = [];

  if (userId || walletId) {
    try {
      const subRepo = getSubscriptionRepository(params.db);
      const active = subRepo.getActiveSubscriptionForCaller(
        userId,
        walletId,
        now,
      );
      if (active?.plan?.code) {
        activePlanCode = active.plan.code.trim().toLowerCase();
        activePlanVersion = active.plan.version;
        activePlanResourceTier = active.plan.resourceTier;
        activePlanAllowedModels = [...active.plan.allowedModels];
      }
    } catch {
      activePlanCode = null;
    }
  }

  // Real paid balance check: general promo NEVER unlocks high-tier resources.
  let hasRealPaidBalance = false;
  if (params.walletSpendableMicro === null) {
    hasRealPaidBalance = true;
  } else if (walletId) {
    try {
      const creditsAcct = getCreditsRepository(params.db).getWalletAccount(walletId);
      if (creditsAcct && creditsAcct.migrationStatus === 'unlimited') {
        hasRealPaidBalance = true;
      } else if (creditsAcct && creditsAcct.migrationStatus === 'migrated') {
        hasRealPaidBalance =
          creditsAcct.paidCreditsMicro -
            creditsAcct.lockedCreditsMicro -
            creditsAcct.debtCreditsMicro >
          0;
      } else {
        const mRow = params.db.raw
          .prepare(
            `SELECT total_cost_limit_cny, earned_cny, used_cost_cny, locked_cny,
                    withdrawal_locked_cny, promo_credit_cny, promo_used_cny
             FROM members WHERE id = ? LIMIT 1`,
          )
          .get(walletId) as
          | {
              total_cost_limit_cny: number | null;
              earned_cny: number;
              used_cost_cny: number;
              locked_cny: number;
              withdrawal_locked_cny?: number;
              promo_credit_cny?: number;
              promo_used_cny?: number;
            }
          | undefined;
        if (mRow) {
          if (mRow.total_cost_limit_cny === null) {
            hasRealPaidBalance = true;
          } else {
            const spendMicro =
              Math.round(Number(mRow.total_cost_limit_cny) * 1_000_000) +
              Math.round(Number(mRow.earned_cny ?? 0) * 1_000_000) -
              Math.round(Number(mRow.used_cost_cny ?? 0) * 1_000_000) -
              Math.round(Number(mRow.locked_cny ?? 0) * 1_000_000) -
              Math.round(Number(mRow.withdrawal_locked_cny ?? 0) * 1_000_000);
            const promoRemMicro = Math.max(
              0,
              Math.round(Number(mRow.promo_credit_cny ?? 0) * 1_000_000) -
                Math.round(Number(mRow.promo_used_cny ?? 0) * 1_000_000),
            );
            hasRealPaidBalance = spendMicro - promoRemMicro > 0;
          }
        } else if (
          typeof params.walletSpendableMicro === 'number' &&
          params.walletSpendableMicro > 0
        ) {
          hasRealPaidBalance = true;
        }
      }
    } catch {
      hasRealPaidBalance =
        typeof params.walletSpendableMicro === 'number' &&
        params.walletSpendableMicro > 0;
    }
  } else if (
    typeof params.walletSpendableMicro === 'number' &&
    params.walletSpendableMicro > 0
  ) {
    hasRealPaidBalance = true;
  }

  const scopedPromos: ActiveScopedPromoRule[] = [];
  const bypassPromoGroups = new Set<string>();
  let bypassPromoAnyGroup = false;

  if (userId || walletId) {
    try {
      const rows = params.db.raw
        .prepare(
          `SELECT id, label, issuer_merchant_id, total_micro_cny, used_micro_cny,
                  allowed_models_json, allowed_channel_groups_json,
                  bypass_plan_gate, expires_at
           FROM scoped_promo_grants
           WHERE status = 'active'
             AND used_micro_cny < total_micro_cny
             AND (expires_at IS NULL OR expires_at > ?)
             AND (user_id = ? OR (? <> '' AND wallet_member_id = ?))
           ORDER BY COALESCE(expires_at, 9999999999999) ASC, created_at ASC`,
        )
        .all(now, userId ?? '', walletId ?? '', walletId ?? '') as Array<{
        id: string;
        label?: string;
        issuer_merchant_id?: string;
        total_micro_cny: number;
        used_micro_cny: number;
        allowed_models_json?: string;
        allowed_channel_groups_json?: string;
        bypass_plan_gate?: number;
        expires_at?: number | null;
      }>;
      for (const row of rows) {
        const remainingMicroCny = Math.max(
          0,
          Math.trunc(Number(row.total_micro_cny ?? 0)) -
            Math.trunc(Number(row.used_micro_cny ?? 0)),
        );
        if (remainingMicroCny <= 0) continue;
        const allowedModels = safeParseStringList(row.allowed_models_json);
        const allowedChannelGroups = safeParseStringList(
          row.allowed_channel_groups_json,
        );
        const bypassPlanGate = Number(row.bypass_plan_gate ?? 0) === 1;
        scopedPromos.push({
          id: String(row.id),
          label: String(row.label ?? ''),
          issuerMerchantId: String(
            row.issuer_merchant_id || PLATFORM_MERCHANT_ID,
          ).trim(),
          allowedModels,
          allowedChannelGroups,
          bypassPlanGate,
          remainingMicroCny,
          expiresAt:
            row.expires_at !== null && row.expires_at !== undefined
              ? Number(row.expires_at)
              : null,
        });
        if (bypassPlanGate && allowedModels.length === 0) {
          if (allowedChannelGroups.length === 0) {
            bypassPromoAnyGroup = true;
          } else {
            for (const g of allowedChannelGroups) {
              bypassPromoGroups.add(g.toLowerCase());
            }
          }
        }
      }
    } catch {
      // Table may not exist on legacy snapshots before migration 0021
    }
  }

  return {
    activePlanCode,
    activePlanVersion,
    activePlanResourceTier,
    activePlanAllowedModels,
    hasRealPaidBalance,
    hasPaygBalance: hasRealPaidBalance,
    explicitPaidAuth: Boolean(params.explicitPaidAuth),
    scopedPromos,
    bypassPromoGroups,
    bypassPromoAnyGroup,
  };
}

/**
 * Unified model+channel entitlement decision distinguishing:
 * - `plan`: covered by caller's active monthly plan tier
 * - `trial_promo`: unlocked by a matching, active, non-expired scoped promo grant
 * - `paid_authorized`: high-tier PAYG explicitly authorized by caller with real paid credits
 * - `requires_paid_auth`: high-tier PAYG available only after explicit paid authorization (NOT auto-unlocked by old balance or general promo)
 * - `standard`: open-tier channel accessible via normal wallet/plan
 * - `denied`: restricted to higher plan tiers
 */
export function evaluateChannelModelAccess(
  channel: Pick<
    ChannelRecord,
    'allowedPlanCodes' | 'allowPaygAccess' | 'channelGroup' | 'ownerMerchantId'
  >,
  modelId: string | null | undefined,
  ctx: PlanTierAccessContext,
): ChannelModelAccessDecision {
  const allowedPlans = (channel.allowedPlanCodes ?? [])
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);

  const matchingPromos = ctx.scopedPromos.filter((p) =>
    promoMatchesChannelAndModel(p, channel, modelId),
  );
  const matchingBypassPromos = matchingPromos.filter((p) => p.bypassPlanGate);

  if (allowedPlans.length === 0) {
    if (
      ctx.activePlanCode &&
      matchesPlanModels(ctx.activePlanAllowedModels, modelId)
    ) {
      return {
        allowed: true,
        accessMode: 'plan',
        reason: 'open_tier_plan_eligible',
        matchedPromoIds: matchingPromos.map((p) => p.id),
      };
    }
    if (matchingPromos.length > 0) {
      return {
        allowed: true,
        accessMode: 'trial_promo',
        reason: 'open_tier_promo_eligible',
        matchedPromoIds: matchingPromos.map((p) => p.id),
      };
    }
    return {
      allowed: true,
      accessMode: 'standard',
      reason: 'open_tier',
      matchedPromoIds: [],
    };
  }

  // High-tier resource (`allowedPlanCodes.length > 0`):
  if (
    ctx.activePlanCode &&
    allowedPlans.includes(ctx.activePlanCode) &&
    matchesPlanModels(ctx.activePlanAllowedModels, modelId)
  ) {
    return {
      allowed: true,
      accessMode: 'plan',
      reason: 'active_plan_tier',
      matchedPromoIds: matchingPromos.map((p) => p.id),
    };
  }

  if (matchingBypassPromos.length > 0) {
    return {
      allowed: true,
      accessMode: 'trial_promo',
      reason: 'scoped_promo_bypass',
      matchedPromoIds: matchingBypassPromos.map((p) => p.id),
    };
  }

  if (channel.allowPaygAccess) {
    if (ctx.explicitPaidAuth && ctx.hasRealPaidBalance) {
      return {
        allowed: true,
        accessMode: 'paid_authorized',
        reason: 'explicit_paid_authorized',
        matchedPromoIds: [],
      };
    }
    return {
      allowed: false,
      accessMode: 'requires_paid_auth',
      reason: ctx.hasRealPaidBalance
        ? 'requires_explicit_paid_authorization'
        : 'requires_real_paid_credits_and_authorization',
      matchedPromoIds: [],
    };
  }

  return {
    allowed: false,
    accessMode: 'denied',
    reason: 'plan_tier_restricted',
    matchedPromoIds: [],
  };
}

/**
 * Evaluates whether a channel is accessible under its `allowedPlanCodes` and
 * `allowPaygAccess` hard tier gate for an optional target `modelId`.
 *
 * When `modelId` is omitted (channel-level pre-filter), checks whether ANY
 * model potentially served by this channel can be unlocked.
 */
export function isChannelAllowedByPlanTier(
  channel: Pick<
    ChannelRecord,
    | 'allowedPlanCodes'
    | 'allowPaygAccess'
    | 'channelGroup'
    | 'ownerMerchantId'
    | 'upstreamModel'
    | 'modelPatterns'
  >,
  ctx: PlanTierAccessContext,
  modelId?: string | null,
): boolean {
  if (modelId && modelId.trim()) {
    return evaluateChannelModelAccess(channel, modelId, ctx).allowed;
  }

  // Channel-level pre-check when concrete model isn't known yet
  const allowedPlans = (channel.allowedPlanCodes ?? [])
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  if (allowedPlans.length === 0) return true;
  if (ctx.activePlanCode && allowedPlans.includes(ctx.activePlanCode)) {
    return true;
  }
  if (channel.allowPaygAccess && ctx.explicitPaidAuth && ctx.hasRealPaidBalance) {
    return true;
  }

  // Check if any bypass promo matches this channel's owner/group AND at least one
  // declared model pattern/upstreamModel on this channel (or is wildcard/empty).
  const candidateModels: string[] = [];
  if (channel.upstreamModel?.trim()) {
    candidateModels.push(channel.upstreamModel.trim());
  }
  for (const p of channel.modelPatterns ?? []) {
    if (p?.trim()) candidateModels.push(p.trim());
  }

  for (const promo of ctx.scopedPromos) {
    if (!promo.bypassPlanGate) continue;
    const channelOwner = (channel.ownerMerchantId || PLATFORM_MERCHANT_ID).trim();
    if (promo.issuerMerchantId !== channelOwner) continue;
    const chGroup = (channel.channelGroup || 'default').trim().toLowerCase();
    if (
      promo.allowedChannelGroups.length > 0 &&
      !promo.allowedChannelGroups.some((g) => g.toLowerCase() === chGroup)
    ) {
      continue;
    }
    if (promo.allowedModels.length === 0) {
      return true;
    }
    if (candidateModels.length === 0) {
      // Passthrough channel with no fixed patterns -> defer exact model check to per-model evaluation
      return true;
    }
    const anyModelMatches = candidateModels.some((cm) =>
      promo.allowedModels.some(
        (pm) => wildcardMatch(pm, cm) || wildcardMatch(cm, pm),
      ),
    );
    if (anyModelMatches) {
      return true;
    }
  }

  return false;
}

const ACCESS_MODE_PRIORITY: Record<ChannelAccessMode, number> = {
  plan: 5,
  trial_promo: 4,
  standard: 3,
  paid_authorized: 2,
  requires_paid_auth: 1,
  denied: 0,
};

export function pickHigherPriorityAccessDecision(
  a: ChannelModelAccessDecision | undefined,
  b: ChannelModelAccessDecision,
): ChannelModelAccessDecision {
  if (!a) return b;
  return ACCESS_MODE_PRIORITY[b.accessMode] > ACCESS_MODE_PRIORITY[a.accessMode]
    ? b
    : a;
}
