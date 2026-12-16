import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { randomHex } from '../db/crypto.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import {
  getWalletSpendable,
  getWalletSpendableMicro,
  type FlashRepository,
} from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { getCreditsRepository } from '../db/credits-repo.js';
import { ScopedPromoRepository } from '../db/scoped-promo-repo.js';
import {
  SubscriptionError,
  activateUserSubscriptionFromOrder,
  getSubscriptionRepository,
  type SubscriptionStatus,
} from '../db/subscription-repo.js';
import {
  TopupPackError,
  getTopupPackRepository,
} from '../db/topup-pack-repo.js';
import type { RuntimeState } from '../core/runtime-state.js';
import { creditsMicroToCredits } from '../core/credits/units.js';
import {
  DEFAULT_PHASE2A_PRICING_CATALOG,
  calculateTopupBonus,
  cnyToMicroCny,
  getOffPeakWindowStatus,
  microCnyToCredits,
} from '../core/subscriptions/plans-catalog.js';
import { requireAuth } from './auth.js';

export interface SubscriptionRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  runtime: RuntimeState;
}

const precheckSchema = z.object({
  planCode: z.string().trim().min(1, '请选择套餐档位').max(64),
});

const policySchema = z.object({
  autoFallbackWallet: z.boolean(),
});

const upsertPlanSchema = z.object({
  name: z.string().trim().min(1, '套餐名称不能为空').max(80),
  priceMicroCny: z.number().int().min(0),
  durationDays: z.number().int().min(1).max(365).optional(),
  window5hEnabled: z.boolean().optional(),
  dailyLimitEnabled: z.boolean().optional(),
  monthlyLimitEnabled: z.boolean().optional(),
  window5hMicroCny: z.number().int().min(0),
  dailyLimitMicroCny: z.number().int().min(0),
  monthlyLimitMicroCny: z.number().int().min(0),
  window5hCredits: z.number().min(0).optional(),
  dailyLimitCredits: z.number().min(0).optional(),
  monthlyLimitCredits: z.number().min(0).optional(),
  resourceTier: z.string().trim().min(1).max(40).optional(),
  defaultFallbackPolicy: z.enum(['fallback_to_wallet', 'hard_stop']).optional(),
  preferChannelGroup: z.string().trim().min(1).max(64).optional(),
  fallbackChannelGroup: z.string().trim().min(1).max(64).optional(),
  allowedModels: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(-1000).max(10000).optional(),
  badge: z.string().trim().max(40).optional(),
  valueLeverage: z.string().trim().max(200).optional(),
  maxConcurrency: z.number().int().min(1).max(500).optional(),
  rpmLimit: z.number().int().min(1).max(100_000).optional(),
  targetUsers: z.string().trim().max(240).optional(),
  billingUnit: z.enum(['credits', 'cny']).optional(),
});

const upsertTopupPackSchema = z.object({
  name: z.string().trim().min(1, '充值包名称不能为空').max(80),
  badge: z.string().trim().max(40).nullable().optional(),
  amountMicroCny: z.number().int().positive('充值金额必须大于 0'),
  bonusRate: z.number().min(0).max(5).optional(),
  bonusMicroCny: z.number().int().min(0).optional(),
  limitPerUser: z.number().int().min(1).max(1000).nullable().optional(),
  firstOnlineOnly: z.boolean().optional(),
  supportedProviders: z
    .array(z.enum(['epay', 'stripe', 'alipay_official', 'wechat_official']))
    .min(1, '至少选择一个支付渠道')
    .max(4)
    .optional(),
  eligibleForReferral: z.boolean().optional(),
  highlightNote: z.string().trim().max(300).optional(),
  displayUnit: z.enum(['credits', 'cny']).optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(-1000).max(10000).optional(),
});

const activateSubscriptionSchema = z.object({
  userId: z.string().trim().min(1, 'userId 不能为空').max(80),
  walletMemberId: z.string().trim().max(80).nullable().optional(),
  planCode: z.string().trim().min(1, 'planCode 不能为空').max(64),
  sourceOrderId: z.string().trim().max(128).optional(),
  durationDays: z.number().int().min(1).max(365).optional(),
  autoFallbackWallet: z.boolean().optional(),
  allowDisabledPlan: z.boolean().optional(),
});

const extendSubscriptionSchema = z.object({
  extendDays: z.number().int().min(1, '延期天数至少为 1 天').max(365),
});

function handleSubscriptionError(c: Context, err: unknown): Response {
  if (err instanceof SubscriptionError) {
    return c.json(
      { error: err.code, message: err.message },
      err.statusCode as 400 | 404 | 409,
    );
  }
  const msg = err instanceof Error ? err.message : '套餐处理失败';
  return c.json({ error: 'subscription_error', message: msg }, 500);
}

/**
 * User-facing subscription routes mounted at `/api/me/subscriptions`.
 */
export function createMeSubscriptionsRoutes(deps: SubscriptionRouteDeps): Hono {
  const router = new Hono();
  const subRepo = getSubscriptionRepository(deps.db);

  router.use('*', requireAuth());

  router.get('/', (c) => {
    const authUser = c.get('user')!;
    const now = Date.now();
    const plans = subRepo.listPlans({ includeDisabled: false });
    const active = subRepo.getActiveSubscriptionForCaller(
      authUser.id,
      authUser.walletMemberId,
      now,
    );
    const activeSubscription = active
      ? subRepo.getSubscriptionUsageDetail(
          active,
          now,
          deps.runtime.getPlanPendingMicro(active.subscription.id),
        )
      : null;

    const walletMember = authUser.walletMemberId
      ? deps.repo.getMemberById(authUser.walletMemberId) ?? null
      : null;
    const pendingCostCny = walletMember
      ? deps.runtime.getMemberPendingCost(walletMember.id)
      : 0;
    const spendableMicroCny = walletMember
      ? getWalletSpendableMicro(walletMember, pendingCostCny)
      : null;
    const spendableCny = walletMember
      ? getWalletSpendable(walletMember, pendingCostCny)
      : null;

    const creditCfg = deps.db.getSystemSettings().credits;
    const creditAcct = walletMember
      ? getCreditsRepository(deps.db).getWalletAccount(walletMember.id)
      : null;
    const spendableCreditsMicro =
      creditAcct && creditAcct.migrationStatus === 'migrated'
        ? creditAcct.spendableCreditsMicro
        : spendableMicroCny !== null
          ? Math.round(spendableMicroCny)
          : null;
    const spendableCredits =
      spendableCreditsMicro !== null
        ? creditsMicroToCredits(spendableCreditsMicro)
        : spendableMicroCny !== null
          ? microCnyToCredits(spendableMicroCny)
          : null;
    const dynamicTiers = getTopupPackRepository(deps.db).listPacks({
      includeDisabled: false,
      rechargeCreditsPerCny: creditCfg.rechargeCreditsPerCny,
      roundingMode: creditCfg.roundingMode,
    });
    const scopedPromos = new ScopedPromoRepository(deps.db)
      .listForUser(authUser.id, authUser.walletMemberId, now)
      .filter((g) => g.status === 'active' && g.remainingMicroCny > 0);

    return c.json({
      plans,
      activeSubscription,
      scopedPromos,
      wallet: {
        memberId: walletMember?.id ?? null,
        spendableCny,
        spendableMicroCny,
        spendableCredits,
        spendableCreditsMicro,
        paidCredits:
          creditAcct && creditAcct.migrationStatus === 'migrated'
            ? creditAcct.paidCredits
            : spendableCredits,
        promoCredits:
          creditAcct && creditAcct.migrationStatus === 'migrated'
            ? creditAcct.promoCredits
            : 0,
        creditsPerCny: creditCfg.rechargeCreditsPerCny,
        rechargeCreditsPerCny: creditCfg.rechargeCreditsPerCny,
        saleCreditsPerCny: creditCfg.saleCreditsPerCny,
        rateVersion: creditCfg.rateVersion,
        conversionSummary: `当前充值比例：${creditCfg.rechargeCreditsPerCny} ${creditCfg.unitName} = ¥1（售价基准 ${creditCfg.saleCreditsPerCny} ${creditCfg.unitName}/¥1）`,
        validityNote: DEFAULT_PHASE2A_PRICING_CATALOG.walletValidityNote,
      },
      topupTiers: dynamicTiers,
      offPeak: getOffPeakWindowStatus(now),
      offPeakZone: DEFAULT_PHASE2A_PRICING_CATALOG.offPeakZone,
    });
  });

  router.get('/usage', (c) => {
    const authUser = c.get('user')!;
    const now = Date.now();
    const active = subRepo.getActiveSubscriptionForCaller(
      authUser.id,
      authUser.walletMemberId,
      now,
    );
    const activeSubscription = active
      ? subRepo.getSubscriptionUsageDetail(
          active,
          now,
          deps.runtime.getPlanPendingMicro(active.subscription.id),
        )
      : null;

    return c.json({
      activeSubscription,
      offPeak: getOffPeakWindowStatus(now),
    });
  });

  router.get('/off-peak', (c) => {
    const nowParam = c.req.query('nowMs');
    const parsedNow =
      nowParam && /^\d+$/.test(nowParam) ? Number(nowParam) : Date.now();
    return c.json({
      offPeak: getOffPeakWindowStatus(parsedNow),
      offPeakZone: DEFAULT_PHASE2A_PRICING_CATALOG.offPeakZone,
    });
  });

  router.get('/topup-preview', (c) => {
    const rawMicro = c.req.query('amountMicroCny');
    const rawCny = c.req.query('amountCny');
    const tierId = c.req.query('tierId') || undefined;

    let amountMicroCny = 0;
    if (rawMicro !== undefined && rawMicro !== '') {
      const parsed = Number(rawMicro);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return c.json(
          { error: 'invalid_amount', message: 'amountMicroCny 必须为非负整数' },
          400,
        );
      }
      amountMicroCny = Math.round(parsed);
    } else if (rawCny !== undefined && rawCny !== '') {
      const parsed = Number(rawCny);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return c.json(
          { error: 'invalid_amount', message: 'amountCny 必须为非负数字' },
          400,
        );
      }
      amountMicroCny = cnyToMicroCny(parsed);
    }

    const activePacks = getTopupPackRepository(deps.db).listPacks({
      includeDisabled: false,
    });
    return c.json({
      preview: calculateTopupBonus(amountMicroCny, {
        tierId,
        tiers: activePacks as unknown as typeof DEFAULT_PHASE2A_PRICING_CATALOG.topupTiers,
      }),
      topupTiers: activePacks,
    });
  });

  router.post('/precheck', async (c) => {
    const authUser = c.get('user')!;
    const raw = await c.req.json().catch(() => null);
    const parsed = precheckSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '参数不合法',
        },
        400,
      );
    }
    try {
      const result = subRepo.precheckSubscriptionOrder(
        authUser.id,
        parsed.data.planCode,
      );
      return c.json({ precheck: result });
    } catch (err) {
      return handleSubscriptionError(c, err);
    }
  });

  router.patch('/policy', async (c) => {
    const authUser = c.get('user')!;
    const raw = await c.req.json().catch(() => null);
    const parsed = policySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '参数不合法',
        },
        400,
      );
    }
    const now = Date.now();
    const active = subRepo.getActiveSubscriptionForUser(authUser.id, now);
    if (!active) {
      return c.json(
        { error: 'subscription_not_found', message: '当前没有生效中的周期月卡' },
        404,
      );
    }
    try {
      const updated = subRepo.setAutoFallbackWallet(
        active.subscription.id,
        authUser.id,
        parsed.data.autoFallbackWallet,
        now,
      );
      return c.json({ subscription: updated });
    } catch (err) {
      return handleSubscriptionError(c, err);
    }
  });

  return router;
}

/**
 * Operator management routes mounted at `/api/subscriptions` (behind `operatorGuard`).
 */
export function createOperatorSubscriptionsRoutes(
  deps: SubscriptionRouteDeps,
): Hono {
  const router = new Hono();
  const subRepo = getSubscriptionRepository(deps.db);
  const packRepo = getTopupPackRepository(deps.db);

  router.get('/plans', (c) => {
    const creditCfg = deps.db.getSystemSettings().credits;
    return c.json({
      plans: subRepo.listPlans({ includeDisabled: true }),
      topupTiers: packRepo.listPacks({
        includeDisabled: true,
        rechargeCreditsPerCny: creditCfg.rechargeCreditsPerCny,
        roundingMode: creditCfg.roundingMode,
      }),
      credits: creditCfg,
      offPeak: getOffPeakWindowStatus(),
    });
  });

  router.put('/plans/:code', async (c) => {
    const code = c.req.param('code');
    const raw = await c.req.json().catch(() => null);
    const parsed = upsertPlanSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '套餐配置参数不合法',
        },
        400,
      );
    }
    try {
      const plan = subRepo.upsertPlan({
        code,
        ...parsed.data,
      });
      const actor = c.get('user');
      deps.db.recordSecurityAudit({
        actorUserId: actor?.id ?? null,
        action: 'subscription_plan.upsert',
        targetType: 'subscription_plan',
        targetId: plan.code,
        details: {
          priceMicroCny: plan.priceMicroCny,
          window5hEnabled: plan.window5hEnabled,
          dailyLimitEnabled: plan.dailyLimitEnabled,
          monthlyLimitEnabled: plan.monthlyLimitEnabled,
          window5hMicroCny: plan.window5hMicroCny,
          dailyLimitMicroCny: plan.dailyLimitMicroCny,
          monthlyLimitMicroCny: plan.monthlyLimitMicroCny,
          billingUnit: plan.billingUnit,
          enabled: plan.enabled,
        },
      });
      return c.json({ plan });
    } catch (err) {
      return handleSubscriptionError(c, err);
    }
  });

  router.delete('/plans/:code', (c) => {
    const code = c.req.param('code');
    try {
      const result = subRepo.deletePlan(code);
      const actor = c.get('user');
      deps.db.recordSecurityAudit({
        actorUserId: actor?.id ?? null,
        action: 'subscription_plan.delete',
        targetType: 'subscription_plan',
        targetId: code,
        details: {},
      });
      return c.json(result);
    } catch (err) {
      return handleSubscriptionError(c, err);
    }
  });

  router.get('/topup-packs', (c) => {
    const creditCfg = deps.db.getSystemSettings().credits;
    return c.json({
      packs: packRepo.listPacks({
        includeDisabled: true,
        rechargeCreditsPerCny: creditCfg.rechargeCreditsPerCny,
        roundingMode: creditCfg.roundingMode,
      }),
      credits: creditCfg,
    });
  });

  router.put('/topup-packs/:id', async (c) => {
    const id = c.req.param('id');
    const raw = await c.req.json().catch(() => null);
    const parsed = upsertTopupPackSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '充值包配置参数不合法',
        },
        400,
      );
    }
    try {
      const pack = packRepo.upsertPack({
        id,
        ...parsed.data,
      });
      const actor = c.get('user');
      deps.db.recordSecurityAudit({
        actorUserId: actor?.id ?? null,
        action: 'topup_pack.upsert',
        targetType: 'topup_pack',
        targetId: pack.id,
        details: {
          name: pack.name,
          amountMicroCny: pack.amountMicroCny,
          bonusRate: pack.bonusRate,
          enabled: pack.enabled,
        },
      });
      return c.json({ pack });
    } catch (err) {
      if (err instanceof TopupPackError) {
        return c.json(
          { error: err.code, message: err.message },
          err.statusCode as 400 | 404,
        );
      }
      const msg = err instanceof Error ? err.message : '充值包保存失败';
      return c.json({ error: 'topup_pack_error', message: msg }, 500);
    }
  });

  router.delete('/topup-packs/:id', (c) => {
    const id = c.req.param('id');
    try {
      const result = packRepo.deletePack(id);
      const actor = c.get('user');
      deps.db.recordSecurityAudit({
        actorUserId: actor?.id ?? null,
        action: 'topup_pack.delete',
        targetType: 'topup_pack',
        targetId: id,
        details: {},
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof TopupPackError) {
        return c.json(
          { error: err.code, message: err.message },
          err.statusCode as 400 | 404,
        );
      }
      const msg = err instanceof Error ? err.message : '充值包删除失败';
      return c.json({ error: 'topup_pack_error', message: msg }, 500);
    }
  });

  router.get('/', (c) => {
    const userId = c.req.query('userId') || undefined;
    const rawStatus = c.req.query('status');
    const status: SubscriptionStatus | undefined =
      rawStatus === 'active' ||
      rawStatus === 'expired' ||
      rawStatus === 'canceled'
        ? rawStatus
        : undefined;
    const limit = Number(c.req.query('limit') ?? 50);
    const offset = Number(c.req.query('offset') ?? 0);

    return c.json(
      subRepo.listUserSubscriptions({
        userId,
        status,
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      }),
    );
  });

  router.post('/activate', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = activateSubscriptionSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '开通参数不合法',
        },
        400,
      );
    }
    const targetUser = deps.identity.getUserById(parsed.data.userId);
    if (!targetUser) {
      return c.json({ error: 'user_not_found', message: '目标用户不存在' }, 404);
    }

    const sourceOrderId =
      parsed.data.sourceOrderId?.trim() || `op_sub_${randomHex(6)}`;
    try {
      const result = activateUserSubscriptionFromOrder(deps.db, {
        userId: targetUser.id,
        walletMemberId:
          parsed.data.walletMemberId !== undefined
            ? parsed.data.walletMemberId
            : targetUser.walletMemberId,
        planCode: parsed.data.planCode,
        sourceOrderId,
        durationDays: parsed.data.durationDays,
        autoFallbackWallet: parsed.data.autoFallbackWallet,
        allowDisabledPlan: parsed.data.allowDisabledPlan,
      });

      const actor = c.get('user');
      deps.db.recordSecurityAudit({
        actorUserId: actor?.id ?? null,
        action: 'subscription.manual_activate',
        targetType: 'user_subscription',
        targetId: result.subscription.id,
        details: {
          userId: targetUser.id,
          planCode: result.plan.code,
          sourceOrderId,
          idempotentReplay: result.idempotentReplay,
          extendedExisting: result.extendedExisting,
        },
      });
      return c.json(result, result.idempotentReplay ? 200 : 201);
    } catch (err) {
      return handleSubscriptionError(c, err);
    }
  });

  router.post('/:id/extend', async (c) => {
    const id = c.req.param('id');
    const raw = await c.req.json().catch(() => null);
    const parsed = extendSubscriptionSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '延期参数不合法',
        },
        400,
      );
    }
    try {
      const subscription = subRepo.extendSubscription(id, parsed.data.extendDays);
      const actor = c.get('user');
      deps.db.recordSecurityAudit({
        actorUserId: actor?.id ?? null,
        action: 'subscription.extend',
        targetType: 'user_subscription',
        targetId: subscription.id,
        details: {
          extendDays: parsed.data.extendDays,
          expiresAt: subscription.expiresAt,
        },
      });
      return c.json({ subscription });
    } catch (err) {
      return handleSubscriptionError(c, err);
    }
  });

  router.post('/:id/cancel', (c) => {
    const id = c.req.param('id');
    try {
      const subscription = subRepo.cancelSubscription(id);
      const actor = c.get('user');
      deps.db.recordSecurityAudit({
        actorUserId: actor?.id ?? null,
        action: 'subscription.cancel',
        targetType: 'user_subscription',
        targetId: subscription.id,
        details: { userId: subscription.userId, planCode: subscription.planCode },
      });
      return c.json({ subscription });
    } catch (err) {
      return handleSubscriptionError(c, err);
    }
  });

  router.get('/:id/usage', (c) => {
    const id = c.req.param('id');
    const sub = subRepo.getSubscriptionById(id);
    if (!sub) {
      return c.json(
        { error: 'subscription_not_found', message: '订阅记录不存在' },
        404,
      );
    }
    const plan = subRepo.getPlanByCode(sub.planCode);
    if (!plan) {
      return c.json(
        { error: 'plan_not_found', message: `套餐 ${sub.planCode} 不存在` },
        404,
      );
    }
    const detail = subRepo.getSubscriptionUsageDetail(
      { subscription: sub, plan },
      Date.now(),
      deps.runtime.getPlanPendingMicro(sub.id),
    );
    return c.json({ usage: detail });
  });

  return router;
}
