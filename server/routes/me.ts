import { Hono } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { mountMeTotpRoutes } from './me-totp.js';
import { roundMicroCny } from '../core/billing-chain.js';
import {
  BuyerExportValidationError,
  parseBuyerLogFilterQuery,
  queryPersonalUserRequestLogs,
  registerBuyerExportRoutes,
} from '../core/buyer-export.js';
import { InvalidIpAllowlistError } from '../core/key-pool-and-ip.js';
import { InvalidModelAliasError } from '../core/model-aliases.js';
import { parseCacheDays } from '../core/cache-stats.js';
import { notifyMerchantApplicationPending } from '../core/marketplace-alerts.js';
import type { MysteryShopperEngine } from '../core/mystery-shopper.js';
import type { AlertNotifier } from '../core/notifier.js';
import type { UsagePoller } from '../core/usage-poller.js';
import { UserAlertsService } from '../core/user-alerts.js';
import {
  buildChannelAccessContext,
  collectExposedModelsFromEntries,
  isKeyModelAllowed,
  resolveChainModelMatch,
  resolveEffectiveAllowedGroups,
  resolveEffectiveAllowedSourceTypes,
  resolveEligibleChannelEntries,
} from '../core/router.js';
import {
  evaluateChannelModelAccess,
  extractExplicitPaidAuthorization,
  resolveCallerPlanTierContext,
} from '../core/router/tier-gate.js';
import { getCreditsRepository } from '../db/credits-repo.js';
import { ScopedPromoRepository } from '../db/scoped-promo-repo.js';
import { getSubscriptionRepository } from '../db/subscription-repo.js';
import { creditsMicroToCredits } from '../core/credits/units.js';
import type { RuntimeState } from '../core/runtime-state.js';
import {
  IdentityRepository,
  IdentityValidationError,
} from '../db/identity-repo.js';
import {
  VALID_LEDGER_ENTRY_KINDS,
  type LedgerAccountType,
  type LedgerEntryKind,
} from '../db/ledger-repo.js';
import {
  MerchantPortalConflictError,
  MerchantPortalForbiddenError,
  MerchantPortalGoneError,
  MerchantPortalNotFoundError,
  MerchantPortalRepository,
  MerchantPortalValidationError,
} from '../db/merchant-portal-repo.js';
import {
  RedeemConflictError,
  RedeemGoneError,
  RedeemNotFoundError,
  RedeemRepository,
  RedeemValidationError,
} from '../db/redeem-repo.js';
import {
  VALID_CHANNEL_SOURCE_TYPES,
  getWalletSpendable,
  getWalletSpendableMicro,
  type ChannelSourceType,
  type FlashRepository,
  type PublicApiKeyView,
} from '../db/repositories.js';
import {
  BOOTSTRAP_ADMIN_USERNAME,
  resolveActiveAnnouncement,
  resolveUserAnnouncementFeed,
  toPlainArray,
  type FlashDatabase,
} from '../db/sqlite.js';
import {
  buildAuthenticatedUser,
  createIpFailureLimiter,
  getClientIp,
  requireAuth,
  verifyAdminPassword,
} from './auth.js';
import { createMeStatsRoutes } from './me-stats.js';
import { registerMeKeyTestRoutes } from './key-test.js';
import { toMerchantApiView } from './merchants.js';

export const MAX_SELF_SERVICE_KEYS_PER_USER = 20;
const REDEEM_RATE_WINDOW_MS = 15 * 60 * 1000;
const REDEEM_MAX_FAILURES = 10;
const TOTP_SENSITIVE_RATE_WINDOW_MS = 15 * 60 * 1000;
const TOTP_SENSITIVE_MAX_FAILURES = 8;
const TOTP_SENSITIVE_MAX_TRACKED = 2_000;

export interface MeRouteDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  redeem?: RedeemRepository;
  merchantPortal?: MerchantPortalRepository;
  userAlerts?: UserAlertsService;
  runtime?: RuntimeState;
  notifier?: AlertNotifier;
  usagePoller?: UsagePoller;
  mysteryShopper?: MysteryShopperEngine;
}

export interface UserLedgerItemView {
  id: string;
  createdAt: number;
  requestId: string | null;
  requestModel: string | null;
  accountType: LedgerAccountType;
  kind: LedgerEntryKind;
  amountCny: number;
  merchantId: string | null;
  merchantName: string | null;
  note: string;
}

const sourceTypeEnum = z.enum([
  'official_payg',
  'subscription_relay',
  'self_hosted',
]);

const keyScopeEnum = z.enum([
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
]);

const updatePreferencesSchema = z
  .object({
    displayName: z.string().trim().max(60, '显示名称最多 60 个字符').optional(),
    allowedSourceTypes: z.array(sourceTypeEnum).max(3).optional(),
  })
  .refine(
    (d) => d.displayName !== undefined || d.allowedSourceTypes !== undefined,
    { message: '请至少提供一项需要更新的偏好设置' },
  );

// Strictly omits priceMultiplier, memberId, ownerUserId, allowedGroups, exposeUpstreamQuota
const createSelfKeySchema = z.object({
  name: z.string().trim().min(1, '请输入子 Key 名称').max(80),
  dailyTokenSoftLimit: z
    .number()
    .int()
    .min(1000)
    .max(1_000_000_000)
    .nullable()
    .optional(),
  dailyCostSoftLimitCny: z
    .number()
    .positive()
    .max(100_000)
    .nullable()
    .optional(),
  dailyCostLimitCny: z
    .number()
    .positive()
    .max(100_000)
    .nullable()
    .optional(),
  totalCostLimitCny: z
    .number()
    .min(0, '总费用上限不能小于 0')
    .max(10_000_000)
    .nullable()
    .optional(),
  enforceDailyTokenLimit: z.boolean().optional(),
  enforceDailyCostLimit: z.boolean().optional(),
  enforceTotalCostLimit: z.boolean().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  maxConcurrency: z.number().int().min(1).max(200).nullable().optional(),
  rpmLimit: z.number().int().min(1).max(10_000).nullable().optional(),
  tpmLimit: z.number().int().min(100).max(100_000_000).nullable().optional(),
  allowedModels: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  allowedSourceTypes: z.array(sourceTypeEnum).max(3).optional(),
  scopes: z
    .array(keyScopeEnum)
    .max(9, '协议 scope 最多选择 9 项')
    .optional(),
  allowedIps: z
    .array(z.string().trim().max(80))
    .max(32, '每个子 Key 最多允许配置 32 条 IP / CIDR 白名单规则')
    .optional(),
  modelAliases: z.record(z.string(), z.string()).optional(),
});

const updateSelfKeySchema = createSelfKeySchema.partial().extend({
  enabled: z.boolean().optional(),
});

const totpCodeSchema = z.object({
  code: z.string().trim().min(6, '请输入 6 位验证码').max(16),
});

const totpDisableSchema = z.object({
  password: z.string().min(1, '请输入登录密码'),
  code: z.string().trim().min(6, '请输入 6 位验证码').max(16),
});

async function verifySessionUserPassword(
  deps: MeRouteDeps,
  userId: string,
  password: string,
): Promise<boolean> {
  const user = deps.identity.getUserById(userId);
  if (!user) return false;
  if (user.username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME) {
    // The operator `admin` password may come from the env var or from the
    // settings table (after a UI password change). Reuse auth.ts's single
    // source of truth so disable-TOTP never diverges from login.
    return verifyAdminPassword(password, deps);
  }
  return deps.identity.verifyUserPassword(user, password);
}

const redeemSchema = z.object({
  code: z.string().trim().min(1, '请输入积分兑换码').max(64),
});

const submitMerchantApplicationSchema = z.object({
  proposedName: z.string().trim().min(1, '请输入商家名称').max(80, '商家名称最多 80 个字符'),
  intro: z.string().max(500, '简介最多 500 个字符').optional().default(''),
  plannedSourceTypes: z.array(sourceTypeEnum).max(3).optional().default([]),
  riskAcknowledged: z.boolean().optional().default(false),
});

const redeemChannelInviteSchema = z.object({
  code: z.string().trim().min(1, '请输入渠道邀请码').max(64),
});

function attachKeyRuntime(
  item: PublicApiKeyView,
  runtime?: RuntimeState,
): PublicApiKeyView {
  if (!runtime) return item;
  return {
    ...item,
    activeConcurrency: runtime.getKeyActiveCount(item.id),
    rpmCurrent: runtime.getKeyRpm(item.id),
  };
}

function computeUserExposedModels(params: {
  db: FlashDatabase;
  repo: FlashRepository;
  portalRepo: MerchantPortalRepository;
  userId: string;
  walletMemberId: string | null;
  userAllowedSourceTypes: ChannelSourceType[];
  explicitPaidAuth?: boolean;
}): string[] {
  const settings = params.db.getSystemSettings();
  const allChannels = params.repo.listChannels();
  const member = params.walletMemberId
    ? params.repo.getMemberById(params.walletMemberId) ?? null
    : null;

  const effectiveGroups = resolveEffectiveAllowedGroups(null, member);
  const effectiveSources = resolveEffectiveAllowedSourceTypes(
    null,
    member,
    params.userAllowedSourceTypes,
  );
  const { caller, resaleResolver } = buildChannelAccessContext({
    repo: params.repo,
    portalRepo: params.portalRepo,
    allChannels,
    ownerUserId: params.userId,
    walletMemberId: params.walletMemberId,
  });
  const resolved = resolveEligibleChannelEntries({
    allChannels,
    caller,
    resaleResolver,
    groupFilter: effectiveGroups,
    sourceFilter: effectiveSources,
  });

  if (
    resolved.visibilityOrCascadeFilteredAll ||
    resolved.groupFilteredAll ||
    resolved.sourceFilteredAll
  ) {
    return [];
  }

  const tierCtx = resolveCallerPlanTierContext({
    db: params.db,
    ownerUserId: params.userId,
    walletMemberId: params.walletMemberId,
    walletSpendableMicro: member ? getWalletSpendableMicro(member) : null,
    explicitPaidAuth: params.explicitPaidAuth,
  });

  const candidates = collectExposedModelsFromEntries(
    settings,
    resolved.eligibleEntries,
  ).filter(
    (id) =>
      !member ||
      member.allowedModels.length === 0 ||
      isKeyModelAllowed({ allowedModels: member.allowedModels }, id),
  );

  return candidates.filter((modelId) =>
    resolved.eligibleEntries.some(
      (entry) =>
        resolveChainModelMatch(entry.chainChannels, modelId, settings).matched &&
        evaluateChannelModelAccess(entry.entryChannel, modelId, tierCtx).allowed,
    ),
  );
}

export function createMeRoutes(deps: MeRouteDeps): Hono {
  const router = new Hono();
  const redeemRepo = deps.redeem ?? new RedeemRepository(deps.db);
  const portalRepo =
    deps.merchantPortal ?? new MerchantPortalRepository(deps.db, deps.identity);
  const userAlerts =
    deps.userAlerts ?? new UserAlertsService(deps.db, deps.repo, deps.identity);
  const redeemLimiter = createIpFailureLimiter(
    REDEEM_RATE_WINDOW_MS,
    REDEEM_MAX_FAILURES,
    2000,
  );
  // TOTP setup-confirm / disable verify both a password and a one-time code,
  // so brute-force attempts must be rate limited just like login.
  const totpSensitiveLimiter = createIpFailureLimiter(
    TOTP_SENSITIVE_RATE_WINDOW_MS,
    TOTP_SENSITIVE_MAX_FAILURES,
    TOTP_SENSITIVE_MAX_TRACKED,
  );

  router.use('*', requireAuth());

  router.get('/', (c) => {
    const sessionUser = c.get('user')!;
    const dbUser = deps.identity.getUserById(sessionUser.id);
    const effectiveUser = dbUser
      ? buildAuthenticatedUser(deps.identity, dbUser, {
          adminPasswordConfigured: sessionUser.hasPassword,
        })
      : sessionUser;

    const memberView = effectiveUser.walletMemberId
      ? deps.repo.getMemberWithUsageById(effectiveUser.walletMemberId)
      : undefined;

    const creditAcct = memberView
      ? getCreditsRepository(deps.db).getWalletAccount(memberView.id)
      : null;
    const settings = deps.db.getSystemSettings();
    const legacySpendableMicro = memberView
      ? getWalletSpendableMicro(memberView)
      : null;
    const spendableCreditsMicro =
      creditAcct && creditAcct.migrationStatus === 'migrated'
        ? creditAcct.spendableCreditsMicro
        : legacySpendableMicro !== null
          ? Math.round(legacySpendableMicro)
          : null;
    const paidCreditsMicro =
      creditAcct && creditAcct.migrationStatus === 'migrated'
        ? creditAcct.paidCreditsMicro
        : legacySpendableMicro !== null
          ? Math.max(
              0,
              legacySpendableMicro -
                Math.max(
                  0,
                  Math.round(
                    ((memberView?.promoCreditCny ?? 0) -
                      (memberView?.promoUsedCny ?? 0)) *
                      1_000_000,
                  ),
                ),
            )
          : null;
    const promoCreditsMicro =
      creditAcct && creditAcct.migrationStatus === 'migrated'
        ? creditAcct.promoCreditsMicro
        : legacySpendableMicro !== null
          ? Math.max(
              0,
              Math.round(
                ((memberView?.promoCreditCny ?? 0) -
                  (memberView?.promoUsedCny ?? 0)) *
                  1_000_000,
              ),
            )
          : null;

    const wallet = memberView
      ? {
          id: memberView.id,
          name: memberView.name,
          enabled: memberView.enabled,
          dailyCostLimitCny: memberView.dailyCostLimitCny,
          totalCostLimitCny: memberView.totalCostLimitCny,
          enforceDailyCostLimit: memberView.enforceDailyCostLimit,
          enforceTotalCostLimit: memberView.enforceTotalCostLimit,
          usedCostCny: roundMicroCny(memberView.usedCostCny),
          earnedCny: roundMicroCny(memberView.earnedCny),
          lockedCny: roundMicroCny(memberView.lockedCny),
          spendableCny: getWalletSpendable(memberView),
          spendableCredits:
            spendableCreditsMicro !== null
              ? creditsMicroToCredits(spendableCreditsMicro)
              : null,
          spendableCreditsMicro,
          paidCredits:
            paidCreditsMicro !== null
              ? creditsMicroToCredits(paidCreditsMicro)
              : null,
          paidCreditsMicro,
          promoCredits:
            promoCreditsMicro !== null
              ? creditsMicroToCredits(promoCreditsMicro)
              : null,
          promoCreditsMicro,
          migrationStatus: creditAcct?.migrationStatus ?? 'migrated',
          todayCostCny: memberView.todayEstimatedCostCny,
          todayTokens: memberView.todayTokens,
          todayRequests: memberView.todayRequests,
          allowedGroups: memberView.allowedGroups,
          allowedModels: memberView.allowedModels,
          allowedSourceTypes: memberView.allowedSourceTypes,
        }
      : null;

    const now = Date.now();
    const subRepo = getSubscriptionRepository(deps.db);
    const activeSub = subRepo.getActiveSubscriptionForCaller(
      effectiveUser.id,
      effectiveUser.walletMemberId,
      now,
    );
    const activeSubscriptionUsage = activeSub
      ? subRepo.getSubscriptionUsageDetail(
          activeSub,
          now,
          deps.runtime?.getPlanPendingMicro(activeSub.subscription.id) ?? 0,
        )
      : null;
    const scopedPromos = new ScopedPromoRepository(deps.db)
      .listForUser(effectiveUser.id, effectiveUser.walletMemberId, now)
      .filter((g) => g.status === 'active' && g.remainingMicroCny > 0);
    const activeCouponCreditsMicro = scopedPromos.reduce(
      (sum, g) => sum + g.remainingMicroCny,
      0,
    );

    const ownerMap = new Map([[effectiveUser.id, effectiveUser.username]]);
    const merchants = deps.db.singleMerchant ? [] : deps.identity
      .listMerchantsByOwner(effectiveUser.id)
      .map((m) => toMerchantApiView(m, ownerMap));

    const exposedModels = computeUserExposedModels({
      db: deps.db,
      repo: deps.repo,
      portalRepo,
      userId: effectiveUser.id,
      walletMemberId: effectiveUser.walletMemberId,
      userAllowedSourceTypes: effectiveUser.allowedSourceTypes,
      explicitPaidAuth: extractExplicitPaidAuthorization(c.req.raw.headers),
    });
    const usageSummary = deps.repo.getUserUsageSummary(
      effectiveUser.id,
      now,
      effectiveUser.walletMemberId,
    );
    const merchantApplication = deps.db.singleMerchant ? null : portalRepo.getLatestApplicationByUser(
      effectiveUser.id,
    );

    return c.json({
      user: effectiveUser,
      wallet,
      entitlements: {
        permanentCredits: wallet?.spendableCredits ?? null,
        permanentCreditsMicro: wallet?.spendableCreditsMicro ?? null,
        paidCredits: wallet?.paidCredits ?? null,
        promoCredits: wallet?.promoCredits ?? null,
        monthlyPlan: activeSubscriptionUsage
          ? {
              subscriptionId: activeSubscriptionUsage.subscription.id,
              planCode: activeSubscriptionUsage.plan.code,
              planName: activeSubscriptionUsage.plan.name,
              planVersion: activeSubscriptionUsage.plan.version,
              resourceTier: activeSubscriptionUsage.plan.resourceTier,
              remainingCredits: activeSubscriptionUsage.planRemainingCredits,
              monthlyLimitCredits: activeSubscriptionUsage.plan.monthlyLimitCredits,
              window5hCredits: activeSubscriptionUsage.plan.window5hCredits,
              dailyLimitCredits: activeSubscriptionUsage.plan.dailyLimitCredits,
              expiresAt: activeSubscriptionUsage.subscription.expiresAt,
              autoFallbackWallet:
                activeSubscriptionUsage.subscription.autoFallbackWallet,
            }
          : null,
        coupons: {
          activeCount: scopedPromos.length,
          totalRemainingCredits: creditsMicroToCredits(activeCouponCreditsMicro),
          items: scopedPromos,
        },
      },
      usageSummary,
      merchants,
      merchantApplication,
      merchantOnboarding: settings.merchantOnboarding,
      featureFlags: settings.featureFlags,
      exposedModels,
      publicModelId: settings.publicModelId,
      rechargeNotice: settings.rechargeNotice,
      credits: settings.credits,
      privacyRedactionEnabled: settings.privacyRedaction.enabled,
      announcement: resolveActiveAnnouncement(settings.announcement),
      announcements: resolveUserAnnouncementFeed(
        settings.announcement,
        settings.announcementHistory,
      ),
      alerts: userAlerts.toPublicAlertView(
        effectiveUser.id,
        effectiveUser.walletMemberId,
      ),
    });
  });

  router.get('/announcements', (c) => {
    const settings = deps.db.getSystemSettings();
    const now = Date.now();
    const active = resolveActiveAnnouncement(settings.announcement, now);
    const items = resolveUserAnnouncementFeed(
      settings.announcement,
      settings.announcementHistory,
      now,
    );
    return c.json({
      active,
      items,
      total: items.length,
    });
  });

  router.get('/merchant-application', (c) => {
    const sessionUser = c.get('user')!;
    const settings = deps.db.getSystemSettings();
    const application = portalRepo.getLatestApplicationByUser(sessionUser.id);
    return c.json({
      application,
      merchantOnboarding: settings.merchantOnboarding,
      featureFlags: settings.featureFlags,
    });
  });

  router.post('/merchant-application', async (c) => {
    const sessionUser = c.get('user')!;
    const settings = deps.db.getSystemSettings();
    if (
      !settings.featureFlags.merchantSelfService ||
      settings.merchantOnboarding === 'closed'
    ) {
      return c.json(
        {
          error: 'feature_disabled',
          message: '当前暂未开放商家自助入驻申请',
        },
        403,
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = submitMerchantApplicationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    try {
      const result = portalRepo.submitApplication({
        userId: sessionUser.id,
        proposedName: parsed.data.proposedName,
        intro: parsed.data.intro,
        plannedSourceTypes: parsed.data.plannedSourceTypes,
        riskAcknowledged: parsed.data.riskAcknowledged,
      });
      if (result.autoApproved) {
        deps.repo.invalidateCaches();
      } else if (result.application.status === 'pending') {
        notifyMerchantApplicationPending(deps.notifier, {
          id: result.application.id,
          userId: sessionUser.id,
          applicantUsername: sessionUser.username,
          proposedName: result.application.proposedName,
          plannedSourceTypes: result.application.plannedSourceTypes,
        });
      }
      deps.db.flushGroupCommit({ rethrow: true });
      const ownerMap = new Map([[sessionUser.id, sessionUser.username]]);
      return c.json(
        {
          application: result.application,
          merchant: result.merchant
            ? toMerchantApiView(result.merchant, ownerMap)
            : null,
          autoApproved: result.autoApproved,
        },
        201,
      );
    } catch (err) {
      if (err instanceof MerchantPortalForbiddenError) {
        return c.json({ error: err.code, message: err.message }, 403);
      }
      if (err instanceof MerchantPortalValidationError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof MerchantPortalConflictError) {
        return c.json({ error: err.code, message: err.message }, 409);
      }
      if (err instanceof MerchantPortalNotFoundError) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      throw err;
    }
  });

  router.get('/channel-access', (c) => {
    const sessionUser = c.get('user')!;
    const freshUser = deps.identity.getUserById(sessionUser.id);
    const walletMemberId =
      freshUser?.walletMemberId ?? sessionUser.walletMemberId ?? null;
    const channels = portalRepo.listUserUnlockedChannels(
      sessionUser.id,
      walletMemberId,
      deps.repo,
    );
    return c.json({ channels });
  });

  router.post('/channel-invites/redeem', async (c) => {
    const sessionUser = c.get('user')!;
    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limiterKey = `chinv|${clientIp}|${sessionUser.id}`;
    const limitState = redeemLimiter.checkAndBegin(limiterKey, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `兑换尝试过于频繁，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    try {
      const body = await c.req.json().catch(() => null);
      const parsed = redeemChannelInviteSchema.safeParse(body);
      if (!parsed.success) {
        redeemLimiter.recordFailure(limiterKey, Date.now());
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '请输入渠道邀请码',
          },
          400,
        );
      }

      const freshUser = deps.identity.getUserById(sessionUser.id);
      const walletMemberId =
        freshUser?.walletMemberId ?? sessionUser.walletMemberId ?? null;

      try {
        const grant = portalRepo.redeemChannelInvite(
          parsed.data.code,
          sessionUser.id,
          walletMemberId,
          deps.repo,
          now,
        );
        redeemLimiter.clear(limiterKey);
        deps.db.flushGroupCommit({ rethrow: true });
        return c.json({ ok: true, grant });
      } catch (err) {
        if (err instanceof MerchantPortalNotFoundError) {
          redeemLimiter.recordFailure(limiterKey, Date.now());
          return c.json({ error: err.code, message: err.message }, 404);
        }
        if (err instanceof MerchantPortalGoneError) {
          redeemLimiter.recordFailure(limiterKey, Date.now());
          return c.json({ error: err.code, message: err.message }, 410);
        }
        if (err instanceof MerchantPortalConflictError) {
          redeemLimiter.recordFailure(limiterKey, Date.now());
          return c.json({ error: err.code, message: err.message }, 409);
        }
        if (err instanceof MerchantPortalValidationError) {
          redeemLimiter.recordFailure(limiterKey, Date.now());
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    } finally {
      limitState.release();
    }
  });

  router.patch('/preferences', async (c) => {
    const sessionUser = c.get('user')!;
    const body = await c.req.json().catch(() => null);
    const parsed = updatePreferencesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    try {
      const updated = deps.identity.updateUser(sessionUser.id, {
        displayName: parsed.data.displayName,
        allowedSourceTypes: parsed.data.allowedSourceTypes,
      });
      if (!updated) {
        return c.json({ error: 'not_found', message: '账号不存在' }, 404);
      }
      deps.db.flushGroupCommit({ rethrow: true });
      const authUser = buildAuthenticatedUser(deps.identity, updated);
      const exposedModels = computeUserExposedModels({
        db: deps.db,
        repo: deps.repo,
        portalRepo,
        userId: authUser.id,
        walletMemberId: authUser.walletMemberId,
        userAllowedSourceTypes: authUser.allowedSourceTypes,
      });
      return c.json({ user: authUser, exposedModels });
    } catch (err) {
      if (err instanceof IdentityValidationError) {
        return c.json({ error: 'invalid_request', message: err.message }, 400);
      }
      throw err;
    }
  });

  router.get('/keys', (c) => {
    const user = c.get('user')!;
    const keys = deps.repo
      .listApiKeysWithUsageByOwner(user.id)
      .filter((k) => !k.orgId)
      .map((k) => attachKeyRuntime(k, deps.runtime));
    return c.json({ keys });
  });

  router.get('/cache', (c) => {
    const user = c.get('user')!;
    const days = parseCacheDays(c.req.query('days'));
    if (!days) {
      return c.json(
        { error: 'invalid_request', message: 'days 参数仅支持 7 或 30' },
        400,
      );
    }
    return c.json(deps.repo.getOwnerCacheStats(user.id, days));
  });

  router.get('/keys/:id/cache', (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id');
    const days = parseCacheDays(c.req.query('days'));
    if (!days) {
      return c.json(
        { error: 'invalid_request', message: 'days 参数仅支持 7 或 30' },
        400,
      );
    }
    const key = deps.repo.getApiKeyByIdAndOwner(id, user.id);
    if (!key) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (key.orgId) {
      return c.json({ error: 'forbidden', message: '团队子 Key 请在团队预算空间内管理' }, 403);
    }
    return c.json(deps.repo.getApiKeyCacheStats(id, days));
  });

  router.post('/keys', async (c) => {
    const sessionUser = c.get('user')!;
    const freshUser = deps.identity.getUserById(sessionUser.id);
    const walletMemberId =
      freshUser?.walletMemberId ?? sessionUser.walletMemberId;

    const boundWallet = walletMemberId
      ? deps.repo.getMemberById(walletMemberId)
      : undefined;
    if (!boundWallet) {
      return c.json(
        {
          error: 'wallet_required',
          message: '当前账号尚未绑定钱包，请联系管理员开通后再创建 Key',
        },
        400,
      );
    }
    if (!boundWallet.enabled) {
      return c.json(
        {
          error: 'wallet_disabled',
          message: '当前绑定的钱包已被停用，无法签发新子 Key',
        },
        400,
      );
    }

    const personalKeyCountRow = deps.db.raw
      .prepare(
        'SELECT COUNT(*) AS cnt FROM api_keys WHERE owner_user_id = ? AND org_id IS NULL',
      )
      .get(sessionUser.id) as { cnt?: number } | undefined;
    if (Number(personalKeyCountRow?.cnt ?? 0) >= MAX_SELF_SERVICE_KEYS_PER_USER) {
      return c.json(
        {
          error: 'limit_exceeded',
          message: `单个账号最多可创建 ${MAX_SELF_SERVICE_KEYS_PER_USER} 个子 Key，请先清理不用的旧 Key`,
        },
        400,
      );
    }

    const body = await c.req.json().catch(() => null);
    const parsed = createSelfKeySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const resolvedDailyCostLimit =
      parsed.data.dailyCostSoftLimitCny !== undefined
        ? parsed.data.dailyCostSoftLimitCny
        : parsed.data.dailyCostLimitCny;
    const nextDailyCostLimit = resolvedDailyCostLimit ?? null;
    const nextTotalCostLimit = parsed.data.totalCostLimitCny ?? null;

    if (
      boundWallet.rpmLimit !== null &&
      parsed.data.rpmLimit != null &&
      parsed.data.rpmLimit > boundWallet.rpmLimit
    ) {
      return c.json(
        { error: 'invalid_request', message: `子 Key 的 RPM 上限不能超过钱包上限 (${boundWallet.rpmLimit})` },
        400,
      );
    }
    if (
      boundWallet.tpmLimit !== null &&
      parsed.data.tpmLimit != null &&
      parsed.data.tpmLimit > boundWallet.tpmLimit
    ) {
      return c.json(
        { error: 'invalid_request', message: `子 Key 的 TPM 上限不能超过钱包上限 (${boundWallet.tpmLimit})` },
        400,
      );
    }

    let created: ReturnType<typeof deps.repo.createApiKey>;
    try {
      created = deps.repo.createApiKey({
        name: parsed.data.name,
        memberId: boundWallet.id,
        ownerUserId: sessionUser.id,
        dailyTokenSoftLimit: parsed.data.dailyTokenSoftLimit ?? null,
        dailyCostSoftLimitCny: nextDailyCostLimit,
        totalCostLimitCny: nextTotalCostLimit,
        enforceDailyTokenLimit:
          parsed.data.enforceDailyTokenLimit ??
          (parsed.data.dailyTokenSoftLimit != null),
        enforceDailyCostLimit:
          parsed.data.enforceDailyCostLimit ?? (nextDailyCostLimit !== null),
        enforceTotalCostLimit:
          parsed.data.enforceTotalCostLimit ?? (nextTotalCostLimit !== null),
        priceMultiplier: 1.0,
        expiresAt: parsed.data.expiresAt ?? null,
        maxConcurrency: parsed.data.maxConcurrency ?? null,
        rpmLimit: parsed.data.rpmLimit ?? null,
        tpmLimit: parsed.data.tpmLimit ?? null,
        allowedModels: parsed.data.allowedModels ?? [],
        allowedGroups: [],
        allowedSourceTypes: parsed.data.allowedSourceTypes ?? [],
        scopes: parsed.data.scopes ?? [],
        allowedIps: parsed.data.allowedIps ?? [],
        modelAliases: parsed.data.modelAliases ?? {},
        exposeUpstreamQuota: false,
      });
    } catch (err) {
      if (
        err instanceof InvalidIpAllowlistError ||
        err instanceof InvalidModelAliasError
      ) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }
    const { record, plaintextKey } = created;
    deps.db.flushGroupCommit({ rethrow: true });

    const view = deps.repo.getApiKeyWithUsageById(record.id);
    return c.json(
      {
        key: view
          ? {
              ...attachKeyRuntime(view, deps.runtime),
              activeConcurrency: 0,
              rpmCurrent: 0,
            }
          : undefined,
        plaintextKey,
      },
      201,
    );
  });

  router.patch('/keys/:id', async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id');
    const existing = deps.repo.getApiKeyByIdAndOwner(id, user.id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (existing.orgId) {
      return c.json({ error: 'forbidden', message: '团队子 Key 请在团队预算空间内管理' }, 403);
    }

    const freshUser = deps.identity.getUserById(user.id);
    const walletId =
      freshUser?.walletMemberId ?? user.walletMemberId ?? null;
    const boundWallet = walletId
      ? deps.repo.getMemberById(walletId)
      : undefined;
    if (user.role === 'user') {
      if (!boundWallet) {
        return c.json(
          {
            error: 'wallet_required',
            message: '当前账号尚未绑定钱包，请联系管理员开通',
          },
          400,
        );
      }
      if (!boundWallet.enabled) {
        return c.json(
          {
            error: 'wallet_disabled',
            message: '当前绑定的钱包已被停用，无法修改子 Key',
          },
          400,
        );
      }
    }

    const body = await c.req.json().catch(() => null);
    const parsed = updateSelfKeySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const resolvedDailyCostLimit =
      parsed.data.dailyCostSoftLimitCny !== undefined
        ? parsed.data.dailyCostSoftLimitCny
        : parsed.data.dailyCostLimitCny;
    const resolvedEnforceTotal =
      parsed.data.enforceTotalCostLimit !== undefined
        ? parsed.data.enforceTotalCostLimit
        : parsed.data.totalCostLimitCny !== undefined
          ? parsed.data.totalCostLimitCny !== null
          : undefined;
    const resolvedEnforceDailyCost =
      parsed.data.enforceDailyCostLimit !== undefined
        ? parsed.data.enforceDailyCostLimit
        : resolvedDailyCostLimit !== undefined
          ? resolvedDailyCostLimit !== null
          : undefined;
    const resolvedEnforceDailyToken =
      parsed.data.enforceDailyTokenLimit !== undefined
        ? parsed.data.enforceDailyTokenLimit
        : parsed.data.dailyTokenSoftLimit !== undefined
          ? parsed.data.dailyTokenSoftLimit !== null
          : undefined;

    if (
      boundWallet &&
      boundWallet.rpmLimit !== null &&
      parsed.data.rpmLimit != null &&
      parsed.data.rpmLimit > boundWallet.rpmLimit
    ) {
      return c.json(
        { error: 'invalid_request', message: `子 Key 的 RPM 上限不能超过钱包上限 (${boundWallet.rpmLimit})` },
        400,
      );
    }
    if (
      boundWallet &&
      boundWallet.tpmLimit !== null &&
      parsed.data.tpmLimit != null &&
      parsed.data.tpmLimit > boundWallet.tpmLimit
    ) {
      return c.json(
        { error: 'invalid_request', message: `子 Key 的 TPM 上限不能超过钱包上限 (${boundWallet.tpmLimit})` },
        400,
      );
    }

    let updated;
    try {
      updated = deps.repo.updateApiKey(id, {
        name: parsed.data.name,
        enabled: parsed.data.enabled,
        ...(user.role === 'user' && boundWallet
          ? { memberId: boundWallet.id }
          : {}),
        dailyTokenSoftLimit: parsed.data.dailyTokenSoftLimit,
        dailyCostSoftLimitCny: resolvedDailyCostLimit,
        totalCostLimitCny: parsed.data.totalCostLimitCny,
        enforceDailyTokenLimit: resolvedEnforceDailyToken,
        enforceDailyCostLimit: resolvedEnforceDailyCost,
        enforceTotalCostLimit: resolvedEnforceTotal,
        expiresAt: parsed.data.expiresAt,
        maxConcurrency: parsed.data.maxConcurrency,
        rpmLimit: parsed.data.rpmLimit,
        tpmLimit: parsed.data.tpmLimit,
        allowedModels: parsed.data.allowedModels,
        allowedSourceTypes: parsed.data.allowedSourceTypes,
        scopes: parsed.data.scopes,
        allowedIps: parsed.data.allowedIps,
        modelAliases: parsed.data.modelAliases,
      });
    } catch (err) {
      if (
        err instanceof InvalidIpAllowlistError ||
        err instanceof InvalidModelAliasError
      ) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }
    if (!updated) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    deps.db.flushGroupCommit({ rethrow: true });

    const view = deps.repo.getApiKeyWithUsageById(id);
    return c.json({
      key: view ? attachKeyRuntime(view, deps.runtime) : undefined,
    });
  });

  router.delete('/keys/:id', (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id');
    const existing = deps.repo.getApiKeyByIdAndOwner(id, user.id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (existing.orgId) {
      return c.json({ error: 'forbidden', message: '团队子 Key 请在团队预算空间内管理' }, 403);
    }
    const deleted = deps.repo.deleteApiKeyByOwner(id, user.id);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    deps.runtime?.removeApiKey(id);
    deps.db.flushGroupCommit({ rethrow: true });
    return c.json({ ok: true });
  });

  router.post('/keys/:id/rotate', (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id');
    const existing = deps.repo.getApiKeyByIdAndOwner(id, user.id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (existing.orgId) {
      return c.json({ error: 'forbidden', message: '团队子 Key 请在团队预算空间内管理' }, 403);
    }

    if (user.role === 'user') {
      const freshUser = deps.identity.getUserById(user.id);
      const walletId =
        freshUser?.walletMemberId ?? user.walletMemberId ?? null;
      const boundWallet = walletId
        ? deps.repo.getMemberById(walletId)
        : undefined;
      if (!boundWallet) {
        return c.json(
          {
            error: 'wallet_required',
            message: '当前账号尚未绑定钱包，请联系管理员开通',
          },
          400,
        );
      }
      if (!boundWallet.enabled) {
        return c.json(
          {
            error: 'wallet_disabled',
            message: '当前绑定的钱包已被停用，无法轮换子 Key 密钥',
          },
          400,
        );
      }
    }

    const rotated = deps.repo.rotateApiKeySecretByOwner(id, user.id);
    if (!rotated) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }

    deps.db.recordSecurityAudit({
      actorUserId: user.id,
      action: 'api_key_rotated',
      targetType: 'api_key',
      targetId: rotated.record.id,
      details: {
        keyName: rotated.record.name,
        previousKeyPrefix: rotated.previousKeyPrefix,
        newKeyPrefix: rotated.record.keyPrefix,
        selfService: true,
      },
    });

    const view = deps.repo.getApiKeyWithUsageById(rotated.record.id);
    deps.db.flushGroupCommit({ rethrow: true });
    return c.json({
      key: view ? attachKeyRuntime(view, deps.runtime) : undefined,
      plaintextKey: rotated.plaintextKey,
    });
  });

  if (deps.runtime) {
    registerMeKeyTestRoutes(router, {
      config: deps.config,
      db: deps.db,
      repo: deps.repo,
      runtime: deps.runtime,
      merchantPortal: portalRepo,
      usagePoller: deps.usagePoller,
      notifier: deps.notifier,
      mysteryShopper: deps.mysteryShopper,
    });
  }

  router.route('/stats', createMeStatsRoutes({ db: deps.db, repo: deps.repo }));

  router.get('/logs', (c) => {
    const user = c.get('user')!;
    let filters;
    try {
      filters = parseBuyerLogFilterQuery(c);
    } catch (err) {
      if (err instanceof BuyerExportValidationError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }

    const result = queryPersonalUserRequestLogs(deps.db, user.id, {
      ...filters,
      limit: filters.limit ?? 50,
      offset: filters.offset ?? 0,
    });

    return c.json(result);
  });

  registerBuyerExportRoutes(router, {
    db: deps.db,
    repo: deps.repo,
    identity: deps.identity,
  });

  userAlerts.registerRoutes(router);

  router.get('/ledger', (c) => {
    const sessionUser = c.get('user')!;
    const freshUser = deps.identity.getUserById(sessionUser.id);
    const walletId =
      freshUser?.walletMemberId ?? sessionUser.walletMemberId ?? null;
    const ownMerchants = deps.identity.listMerchantsByOwner(sessionUser.id);
    const ownMerchantIds = ownMerchants.map((m) => m.id);

    const rawKind = c.req.query('kind')?.trim();
    if (rawKind && !VALID_LEDGER_ENTRY_KINDS.has(rawKind as LedgerEntryKind)) {
      return c.json(
        { error: 'invalid_request', message: '无效的账本流水类型' },
        400,
      );
    }

    const rawLimit = Number(c.req.query('limit') ?? 50);
    const rawOffset = Number(c.req.query('offset') ?? 0);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.floor(rawLimit), 1), 200)
      : 50;
    const offset =
      Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

    const scopeOrClauses: string[] = [];
    const params: Array<string | number> = [];

    if (walletId) {
      const ownMerchantClause =
        ownMerchantIds.length > 0
          ? `(l.kind IN ('merchant_earning', 'pending_settle', 'deposit_lock', 'deposit_unlock', 'deposit_slash', 'complaint_reversal') AND l.merchant_id IN (${ownMerchantIds.map(() => '?').join(', ')}))`
          : '0';
      scopeOrClauses.push(
        `(l.account_type = 'wallet' AND l.account_id = ? AND (
          (l.kind = 'usage_charge' AND l.request_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM request_logs rl
            INNER JOIN api_keys ak ON ak.id = rl.api_key_id
            WHERE rl.id = l.request_id AND ak.owner_user_id = ?
          ))
          OR (l.kind IN ('complaint_refund', 'fraud_compensation') AND l.request_id IS NOT NULL AND (
            EXISTS (
              SELECT 1 FROM request_logs rl
              INNER JOIN api_keys ak ON ak.id = rl.api_key_id
              WHERE rl.id = l.request_id AND ak.owner_user_id = ?
            )
            OR EXISTS (
              SELECT 1 FROM complaints cmp
              WHERE cmp.request_id = l.request_id AND cmp.complainant_user_id = ?
            )
          ))
          OR ${ownMerchantClause}
          OR l.kind IN ('adjust', 'payment_topup', 'payment_bonus', 'payment_refund', 'payment_dispute', 'org_fund')
        ))`,
      );
      params.push(
        walletId,
        sessionUser.id,
        sessionUser.id,
        sessionUser.id,
        ...ownMerchantIds,
      );
    }

    scopeOrClauses.push(
      `(l.account_type = 'api_key' AND EXISTS (
        SELECT 1 FROM api_keys ak2
        WHERE ak2.id = l.account_id AND ak2.owner_user_id = ? AND ak2.org_id IS NULL
      ))`,
    );
    params.push(sessionUser.id);

    if (ownMerchantIds.length > 0) {
      const placeholders = ownMerchantIds.map(() => '?').join(', ');
      scopeOrClauses.push(
        `(l.account_type IN ('merchant', 'merchant_pending', 'merchant_deposit') AND l.account_id IN (${placeholders}))`,
      );
      params.push(...ownMerchantIds);
    }

    const whereClauses: string[] = [`(${scopeOrClauses.join(' OR ')})`];
    if (rawKind) {
      whereClauses.push('l.kind = ?');
      params.push(rawKind);
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const countRow = deps.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM ledger_entries l ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT
            l.id,
            l.created_at,
            l.request_id,
            l.account_type,
            l.kind,
            l.amount_cny,
            l.merchant_id,
            l.note,
            rl.request_model,
            m.name AS merchant_name
           FROM ledger_entries l
           LEFT JOIN request_logs rl ON rl.id = l.request_id
           LEFT JOIN merchants m ON m.id = l.merchant_id
           ${whereSql}
           ORDER BY l.created_at DESC, l.rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Array<Record<string, unknown>>,
    );

    const items: UserLedgerItemView[] = rows.map((r) => {
      const kind = String(r.kind) as LedgerEntryKind;
      const isMerchantEarning = kind === 'merchant_earning';
      const isOwnMerchantEntry = Boolean(
        r.merchant_id && ownMerchantIds.includes(String(r.merchant_id)),
      );
      return {
        id: String(r.id),
        createdAt: Number(r.created_at),
        requestId: r.request_id ? String(r.request_id) : null,
        requestModel: r.request_model ? String(r.request_model) : null,
        accountType: String(r.account_type) as LedgerAccountType,
        kind,
        amountCny: roundMicroCny(Number(r.amount_cny ?? 0)),
        merchantId:
          (isMerchantEarning || isOwnMerchantEntry) && r.merchant_id
            ? String(r.merchant_id)
            : null,
        merchantName:
          (isMerchantEarning || isOwnMerchantEntry) && r.merchant_name
            ? String(r.merchant_name)
            : null,
        note: String(r.note ?? ''),
      };
    });

    return c.json({
      items,
      total: Number(countRow?.cnt ?? 0),
      limit,
      offset,
    });
  });

  router.post('/redeem', async (c) => {
    const sessionUser = c.get('user')!;
    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limiterKey = `${clientIp}|${sessionUser.id}`;
    const limitState = redeemLimiter.checkAndBegin(limiterKey, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `兑换尝试过于频繁，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    try {
      const body = await c.req.json().catch(() => null);
      const parsed = redeemSchema.safeParse(body);
      if (!parsed.success) {
        redeemLimiter.recordFailure(limiterKey, Date.now());
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '请输入兑换码',
          },
          400,
        );
      }

      const freshUser = deps.identity.getUserById(sessionUser.id);
      const walletMemberId =
        freshUser?.walletMemberId ?? sessionUser.walletMemberId;

      try {
        const res = redeemRepo.redeemCreditsCode({
          code: parsed.data.code,
          userId: sessionUser.id,
          walletMemberId,
          repo: deps.repo,
          now,
        });
        redeemLimiter.clear(limiterKey);
        userAlerts.resetCooldownIfRecovered(sessionUser.id, res.wallet.id);
        deps.db.flushGroupCommit({ rethrow: true });
        return c.json({
          ok: true,
          code: res.code.code,
          creditCny: res.creditCny,
          wallet: {
            id: res.wallet.id,
            name: res.wallet.name,
            totalCostLimitCny: res.wallet.totalCostLimitCny,
            usedCostCny: roundMicroCny(res.wallet.usedCostCny),
            earnedCny: roundMicroCny(res.wallet.earnedCny),
            spendableCny: getWalletSpendable(res.wallet),
          },
        });
      } catch (err) {
        if (err instanceof RedeemNotFoundError) {
          redeemLimiter.recordFailure(limiterKey, Date.now());
          return c.json({ error: 'not_found', message: err.message }, 404);
        }
        if (err instanceof RedeemGoneError) {
          redeemLimiter.recordFailure(limiterKey, Date.now());
          return c.json({ error: 'code_gone', message: err.message }, 410);
        }
        if (err instanceof RedeemConflictError) {
          redeemLimiter.recordFailure(limiterKey, Date.now());
          return c.json({ error: 'conflict', message: err.message }, 409);
        }
        if (err instanceof RedeemValidationError) {
          redeemLimiter.recordFailure(limiterKey, Date.now());
          return c.json({ error: 'invalid_request', message: err.message }, 400);
        }
        throw err;
      }
    } finally {
      limitState.release();
    }
  });

  mountMeTotpRoutes(router, {
    db: deps.db,
    config: deps.config,
    totpSensitiveLimiter,
    verifySessionUserPassword: (userId, password) =>
      verifySessionUserPassword(deps, userId, password),
  });

  return router;
}
