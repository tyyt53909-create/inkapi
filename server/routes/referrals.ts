import { Hono } from 'hono';
import { z } from 'zod';
import {
  GITHUB_GRANT_TIERS,
  GOOGLE_GRANT_POLICY,
  LINUXDO_GRANT_TIERS,
} from '../core/oauth/anti-abuse.js';
import {
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
  type ModelPricingRule,
} from '../core/pricing.js';
import {
  buildPaygTopupTiersForRate,
} from '../core/payments/types.js';
import {
  CREDIT_SCALE,
  creditsPerCnyToMicro,
  quoteSellingCreditsMicro,
  creditsMicroToCredits,
} from '../core/credits/units.js';
import { getSubscriptionRepository } from '../db/subscription-repo.js';
import { getTopupPackRepository } from '../db/topup-pack-repo.js';
import {
  OAuthReferralRepository,
  ReferralConflictError,
  ReferralValidationError,
  settleDueReferralRewards,
} from '../db/oauth-referral-repo.js';
import { resolvePublicExposedModels } from '../db/oauth-state-helpers.js';
import type { FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { requireAuth } from './auth.js';

export interface ReferralRoutesDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  oauthRepo?: OAuthReferralRepository;
}

export interface PublicPricingRoutesDeps {
  db: FlashDatabase;
  repo: FlashRepository;
}

/**
 * Authoritative Phase 2A commercial pricing & plans catalog synchronized with
 * `phase2a-pricing-and-plans.json`.
 */
export const PHASE2A_PRICING_CATALOG = {
  schemaVersion: '1.0.0',
  currencyAndUnits: {
    displayUnit: 'credits',
    displayUnitLabel: '积分',
    creditsPerCny: 100,
    microCnyPerCny: 1_000_000,
    microCnyPerCredit: 10_000,
    conversionSummary: '100 积分 = ¥1（1 元人民币 = 1,000,000 微元；1 积分 = 10,000 微元）',
    anchorPill: '100 积分 = ¥1 · 无隐藏倍率',
  },
  paygTopup: {
    walletName: '永久按量钱包',
    creditValidity: 'permanent',
    validityNote:
      '按量充值积分永久有效，永不过期，可随时用于所有按量模型及月卡耗尽后的无缝回退扣费。',
    tiers: [
      {
        id: 'topup_newcomer_9_9',
        name: '新人体验包',
        badge: '新人首单限购',
        amountCny: 9.9,
        amountMicroCny: 9_900_000,
        baseCredits: 990,
        bonusRate: 0,
        bonusCredits: 0,
        bonusMicroCny: 0,
        totalCredits: 990,
        totalMicroCny: 9_900_000,
        limitPerUser: 1,
        supportedProviders: ['epay'],
        eligibleForReferral: true,
        referralBaseCredits: 990,
        highlightNote: '仅限首次在线充值购买 1 次，低门槛跑通全量验真模型与 Coding Agent。',
      },
      {
        id: 'topup_19_9',
        name: '轻量尝鲜包',
        badge: '尝鲜',
        amountCny: 19.9,
        amountMicroCny: 19_900_000,
        baseCredits: 1990,
        bonusRate: 0,
        bonusCredits: 0,
        bonusMicroCny: 0,
        totalCredits: 1990,
        totalMicroCny: 19_900_000,
        limitPerUser: null,
        supportedProviders: ['epay'],
        eligibleForReferral: true,
        referralBaseCredits: 1990,
        highlightNote: '适合日常轻量对话或作为月卡回退兜底小额备金。',
      },
      {
        id: 'topup_50',
        name: '标准按量包',
        badge: null,
        amountCny: 50,
        amountMicroCny: 50_000_000,
        baseCredits: 5000,
        bonusRate: 0,
        bonusCredits: 0,
        bonusMicroCny: 0,
        totalCredits: 5000,
        totalMicroCny: 50_000_000,
        limitPerUser: null,
        supportedProviders: ['epay', 'stripe'],
        eligibleForReferral: true,
        referralBaseCredits: 5000,
        highlightNote: '支持支付宝、微信与 Stripe 国际卡结算。',
      },
      {
        id: 'topup_100',
        name: '常用主力包',
        badge: '常用',
        amountCny: 100,
        amountMicroCny: 100_000_000,
        baseCredits: 10_000,
        bonusRate: 0,
        bonusCredits: 0,
        bonusMicroCny: 0,
        totalCredits: 10_000,
        totalMicroCny: 100_000_000,
        limitPerUser: null,
        supportedProviders: ['epay', 'stripe'],
        eligibleForReferral: true,
        referralBaseCredits: 10_000,
        highlightNote: '兼顾长期个人对话与高并发自动化脚本预算。',
      },
      {
        id: 'topup_500',
        name: '进阶预存包',
        badge: '赠 5%',
        amountCny: 500,
        amountMicroCny: 500_000_000,
        baseCredits: 50_000,
        bonusRate: 0.05,
        bonusCredits: 2500,
        bonusMicroCny: 25_000_000,
        totalCredits: 52_500,
        totalMicroCny: 525_000_000,
        limitPerUser: null,
        supportedProviders: ['epay', 'stripe'],
        eligibleForReferral: true,
        referralBaseCredits: 50_000,
        highlightNote:
          '实付 50,000 积分加赠 2,500 积分（5%）；邀请返佣仅以实付 50,000 积分为基数，赠金部分不返佣。',
      },
    ],
    paymentChannels: [
      {
        provider: 'epay',
        displayName: '易支付（支付宝 / 微信）',
        methods: ['alipay', 'wxpay'],
        minAmountCny: 9.9,
      },
      {
        provider: 'stripe',
        displayName: 'Stripe 国际卡 / Apple Pay',
        methods: ['card', 'apple_pay'],
        minAmountCny: 50,
      },
      {
        provider: 'card_key',
        displayName: '站内卡密兑换',
        methods: ['card_key'],
        minAmountCny: 0,
        eligibleForReferral: false,
      },
    ],
  },
  offPeakZone: {
    enabled: true,
    name: '夜间谷时 5 折专区',
    timezone: 'Asia/Shanghai',
    windowStart: '00:30',
    windowEnd: '08:30',
    discountMultiplier: 0.5,
    badgeLabel: '谷时 5 折',
    eligibleBillingTracks: [
      '按量永久钱包直接扣费',
      'Coding 月卡耗尽后自动回退按量余额期间的请求',
    ],
    nonStackingRule:
      'Coding 月卡自身套餐额度内已享受周期杠杆定价，不与谷时 5 折二次叠乘；超出月卡限额自动回退按量余额时可正常享受谷时 5 折。',
    eligibleModelRule:
      '适用于站点内标记「谷时 5 折」的自部署集群及指定高性价比渠道，按请求发起时的北京时间判定，在 00:30:00 至 08:29:59 期间自动按 0.5× 费率结算。',
  },
  codingMonthlyPlans: {
    billingCycleDays: 30,
    exhaustionPolicies: [
      {
        id: 'fallback_to_wallet',
        label: '耗尽自动回退按量余额（推荐 · 不断流）',
        description:
          '当 5 小时滑动窗、日上限或月封顶任一触达阈值时，自动无缝切换扣除账户按量永久钱包余额，彻底避免 Claude Code / Codex 写到一半被 429 打断。若按量余额也为 0 再返回余额不足提示。',
      },
      {
        id: 'hard_stop',
        label: '触顶硬熔断（绝不动用钱包余额）',
        description:
          '严格锁死预算。当 5 小时滑动窗、日上限或月封顶触顶时立即返回 429 及下次窗口释放时间，绝不扣除您的按量钱包余额。可在工作台随时一键切换。',
      },
    ],
    poolRoutingRules: {
      primaryPool: {
        id: 'economy_pool',
        label: '经济池优先（Tier 1）',
        description:
          '月卡额度内请求优先调度至高缓存自部署集群与合规高性价比池，叠加 HRW 前缀缓存亲和，最大化保留 50× 缓存效率与月卡算力续航。',
      },
      fallbackPool: {
        id: 'official_pool',
        label: '官方高速池自动回退（Tier 2）',
        description:
          '当经济池全部处于冷却/拥挤状态，或月卡耗尽回退按量余额后，可按路由策略无缝回退官方高速池。',
      },
    },
    plans: [
      {
        id: 'plan_coding_lite',
        name: 'Coding Lite 月卡',
        badge: '入门轻量',
        priceCny: 59,
        priceCredits: 5900,
        priceMicroCny: 59_000_000,
        durationDays: 30,
        quotas: {
          window5hCredits: 300,
          window5hMicroCny: 3_000_000,
          dailyCredits: 600,
          dailyMicroCny: 6_000_000,
          monthlyCapCredits: 9_000,
          monthlyCapMicroCny: 90_000_000,
        },
        valueLeverage: '约 1.53× 面值杠杆（¥59 享最高 ¥90 等值算力池额度，约官方 6.5 折）',
        guardrails: { maxConcurrency: 3, rpmLimit: 30 },
        targetUsers: '日常 Cursor / Cherry Studio 轻中度开发、学生与夜间兼职编码。',
      },
      {
        id: 'plan_coding_pro',
        name: 'Coding Pro 月卡',
        badge: '主力推荐',
        priceCny: 149,
        priceCredits: 14_900,
        priceMicroCny: 149_000_000,
        durationDays: 30,
        quotas: {
          window5hCredits: 850,
          window5hMicroCny: 8_500_000,
          dailyCredits: 1700,
          dailyMicroCny: 17_000_000,
          monthlyCapCredits: 24_000,
          monthlyCapMicroCny: 240_000_000,
        },
        valueLeverage: '约 1.61× 面值杠杆（¥149 享最高 ¥240 等值算力池额度，约官方 6.2 折）',
        guardrails: { maxConcurrency: 6, rpmLimit: 60 },
        targetUsers: '全职工程师主力使用 Claude Code / Codex CLI / OpenCode 连续多轮改仓。',
      },
      {
        id: 'plan_coding_max',
        name: 'Coding Max 月卡',
        badge: '重度旗舰',
        priceCny: 299,
        priceCredits: 29_900,
        priceMicroCny: 299_000_000,
        durationDays: 30,
        quotas: {
          window5hCredits: 1800,
          window5hMicroCny: 18_000_000,
          dailyCredits: 3600,
          dailyMicroCny: 36_000_000,
          monthlyCapCredits: 51_000,
          monthlyCapMicroCny: 510_000_000,
        },
        valueLeverage: '约 1.71× 面值杠杆（¥299 享最高 ¥510 等值算力池额度，约官方 5.8 折）',
        guardrails: { maxConcurrency: 10, rpmLimit: 120 },
        targetUsers: '重度 Multi-Agent 并发、大型重构任务与高频自动化研发。',
      },
    ],
  },
  codingSavingsEstimator: {
    referenceBenchmarkModel: {
      modelId: 'claude-sonnet-4',
      displayLabel: '旗舰编码主力基准（以 Sonnet 级 $3/$15 per 1M tokens 按 7.2 汇率折算参考）',
      inputCreditsPer1M: 2160,
      outputCreditsPer1M: 10_800,
      cacheReadMultiplier: 0.1,
      deepKvCacheReadMultiplier: 0.02,
      cacheWriteMultiplier: 1.25,
      stickySessionAmortizedWriteRatio: 0.05,
      bpeShieldAdditionalNote:
        '另外，本地纯 JS BPE 校验平均可阻断约 3%–8% 的上游虚报 Token 水分，不计入基础价差但真实保住钱包。',
    },
    presets: [
      {
        id: 'preset_light_daily',
        label: '轻量日常',
        client: 'Cursor / Cherry Studio',
        subtitle: 'Cherry Studio / Cursor 辅助问答与单文件修改',
        inputs: {
          dailyTurns: 30,
          activeDaysPerMonth: 22,
          avgInputTokens: 6000,
          avgOutputTokens: 600,
          cacheHitRate: 0.6,
          offPeakShare: 0.1,
          cacheReadMultiplier: 0.1,
        },
      },
      {
        id: 'preset_heavy_claude_code',
        label: '重度 Claude Code',
        client: 'Claude Code',
        subtitle: '全天候终端改仓库、跑测试、多轮 Tool Use 连续会话',
        inputs: {
          dailyTurns: 150,
          activeDaysPerMonth: 24,
          avgInputTokens: 35_000,
          avgOutputTokens: 1200,
          cacheHitRate: 0.85,
          offPeakShare: 0.15,
          cacheReadMultiplier: 0.1,
        },
      },
      {
        id: 'preset_small_team_hf',
        label: '小团队高频',
        client: 'Codex CLI / OpenCode',
        subtitle: '3–5 人高频并发 Agent 编码、代码审查与夜间批处理',
        inputs: {
          dailyTurns: 500,
          activeDaysPerMonth: 26,
          avgInputTokens: 28_000,
          avgOutputTokens: 1000,
          cacheHitRate: 0.82,
          offPeakShare: 0.25,
          cacheReadMultiplier: 0.02,
        },
      },
    ],
  },
  referralProgram: {
    commissionRate: 0.08,
    commissionRateBps: 800,
    commissionRateLabel: '8% 实付积分返佣',
    epayFreezeDays: 7,
    stripeFreezeDaysMin: 14,
    stripeFreezeDaysMax: 30,
    stripeFreezeDaysDefault: 21,
    withdrawable: false,
    excludedSources: [
      '卡密兑换',
      '充赠赠金（如充 ¥500 赠的 2,500 积分）',
      'OAuth 注册体验金 / 活动空投',
      '后台人工调账补发',
    ],
    summary:
      '仅针对支付宝/微信（T+7 解冻）与 Stripe（T+14~30 解冻，仅限站内消费不可提现）实付订单按 8% 返佣；退款或拒付自动原子冲正。',
  },
  oauthAntiAbuseGrants: {
    linuxdo: LINUXDO_GRANT_TIERS,
    github: GITHUB_GRANT_TIERS,
    google: GOOGLE_GRANT_POLICY,
  },
};

const bindReferralSchema = z.object({
  referralCode: z.string().trim().min(4, '请输入有效的邀请码').max(48),
});

export function createMeReferralsRoutes(deps: ReferralRoutesDeps): Hono {
  const router = new Hono();
  const oauthRepo = deps.oauthRepo ?? new OAuthReferralRepository(deps.db);
  router.use('*', requireAuth());

  router.get('/', (c) => {
    const user = c.get('user')!;
    const summary = oauthRepo.getUserReferralDashboard(user.id);
    return c.json({
      ...summary,
      invitePath: `/app/overview?ref=${encodeURIComponent(summary.referralCode)}`,
    });
  });

  router.post('/bind', async (c) => {
    const user = c.get('user')!;
    const body = await c.req.json().catch(() => null);
    const parsed = bindReferralSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '邀请码格式无效',
        },
        400,
      );
    }

    try {
      const bound = oauthRepo.bindReferrer({
        refereeUserId: user.id,
        referralCode: parsed.data.referralCode,
      });
      return c.json({ ok: true, referral: bound });
    } catch (err) {
      if (err instanceof ReferralValidationError) {
        return c.json({ error: 'invalid_referral', message: err.message }, 400);
      }
      if (err instanceof ReferralConflictError) {
        return c.json({ error: 'referral_conflict', message: err.message }, 409);
      }
      throw err;
    }
  });

  return router;
}

export function createOperatorReferralsRoutes(deps: ReferralRoutesDeps): Hono {
  const router = new Hono();
  const oauthRepo = deps.oauthRepo ?? new OAuthReferralRepository(deps.db);

  router.get('/rewards', (c) => {
    const limitRaw = Number(c.req.query('limit') ?? 50);
    const items = oauthRepo.listRecentRewards(
      Number.isFinite(limitRaw) ? limitRaw : 50,
    );
    return c.json({ items });
  });

  router.post('/settle-due', (c) => {
    const res = settleDueReferralRewards(deps.db, deps.repo);
    return c.json({ ok: true, ...res });
  });

  return router;
}

function sanitizeLivePricingRules(
  rules: ModelPricingRule[],
  saleCreditsPerCny = 100,
): Array<{
  pattern: string;
  label: string;
  inputPerMCny: number;
  cacheReadPerMCny: number;
  cacheWritePerMCny: number;
  outputPerMCny: number;
  perRequestCny: number | null;
  inputPerMCredits: number;
  cacheReadPerMCredits: number;
  cacheWritePerMCredits: number;
  outputPerMCredits: number;
  perRequestCredits: number | null;
  offPeakDiscount: boolean;
}> {
  const list = rules.length > 0 ? rules : DEFAULT_MODEL_PRICING;
  return list.map((r) => {
    const cacheWriteCny = r.cacheWritePerM ?? r.inputPerM;
    const perReqCny =
      typeof r.perRequestCny === 'number' && Number.isFinite(r.perRequestCny)
        ? r.perRequestCny
        : null;
    return {
      pattern: r.pattern,
      label: r.label,
      inputPerMCny: r.inputPerM,
      cacheReadPerMCny: r.cacheReadPerM,
      cacheWritePerMCny: cacheWriteCny,
      outputPerMCny: r.outputPerM,
      perRequestCny: perReqCny,
      inputPerMCredits: creditsMicroToCredits(
        quoteSellingCreditsMicro(r.inputPerM, saleCreditsPerCny).creditsMicro,
      ),
      cacheReadPerMCredits: creditsMicroToCredits(
        quoteSellingCreditsMicro(r.cacheReadPerM, saleCreditsPerCny)
          .creditsMicro,
      ),
      cacheWritePerMCredits: creditsMicroToCredits(
        quoteSellingCreditsMicro(cacheWriteCny, saleCreditsPerCny).creditsMicro,
      ),
      outputPerMCredits: creditsMicroToCredits(
        quoteSellingCreditsMicro(r.outputPerM, saleCreditsPerCny).creditsMicro,
      ),
      perRequestCredits:
        perReqCny !== null
          ? creditsMicroToCredits(
              quoteSellingCreditsMicro(perReqCny, saleCreditsPerCny)
                .creditsMicro,
            )
          : null,
      offPeakDiscount: Boolean(r.offPeakDiscount),
    };
  });
}

export function createPublicPricingRoutes(deps: PublicPricingRoutesDeps): Hono {
  const router = new Hono();

  router.get('/pricing', (c) => {
    const settings = deps.db.getSystemSettings();
    const exposedModels = resolvePublicExposedModels(deps.db, deps.repo);
    const creditCfg = settings.credits;
    const rechargeRate = creditCfg.rechargeCreditsPerCny;
    const saleRate = creditCfg.saleCreditsPerCny;
    const unitLabel = creditCfg.unitName || '积分';

    const liveModelPricing = sanitizeLivePricingRules(
      settings.modelPricing,
      saleRate,
    );
    const referenceModelPricing = sanitizeLivePricingRules(
      MAINSTREAM_RELAY_PRICING_PRESETS.slice(0, 14),
      saleRate,
    );

    const dynamicTiers = getTopupPackRepository(deps.db).listPacks({
      includeDisabled: false,
      rechargeCreditsPerCny: rechargeRate,
      roundingMode: creditCfg.roundingMode,
    });
    const subRepo = getSubscriptionRepository(deps.db);
    subRepo.invalidateCache();
    const dbPlans = subRepo.listPlans({ includeDisabled: false }).map((plan) => ({
      id: plan.code,
      version: plan.version,
      resourceTier: plan.resourceTier,
      defaultFallbackPolicy: plan.defaultFallbackPolicy,
      name: plan.name,
      badge: plan.badge,
      priceCny: plan.priceCny,
      priceCredits: plan.priceCredits,
      priceMicroCny: plan.priceMicroCny,
      durationDays: plan.durationDays,
      billingUnit: plan.billingUnit,
      quotas: {
        window5hEnabled: plan.window5hEnabled,
        dailyLimitEnabled: plan.dailyLimitEnabled,
        monthlyLimitEnabled: plan.monthlyLimitEnabled,
        window5hCredits: plan.window5hCredits,
        window5hMicroCny: plan.window5hMicroCny,
        dailyCredits: plan.dailyLimitCredits,
        dailyMicroCny: plan.dailyLimitMicroCny,
        monthlyCapCredits: plan.monthlyLimitCredits,
        monthlyCapMicroCny: plan.monthlyLimitMicroCny,
      },
      valueLeverage: plan.valueLeverage,
      guardrails: {
        maxConcurrency: plan.maxConcurrency,
        rpmLimit: plan.rpmLimit,
      },
      targetUsers: plan.targetUsers,
    }));

    c.header('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    return c.json({
      ...PHASE2A_PRICING_CATALOG,
      currencyAndUnits: {
        ...PHASE2A_PRICING_CATALOG.currencyAndUnits,
        displayUnitLabel: unitLabel,
        creditsPerCny: rechargeRate,
        rechargeCreditsPerCny: rechargeRate,
        saleCreditsPerCny: saleRate,
        upstreamUsdToCnyRate: creditCfg.upstreamUsdToCnyRate,
        rateVersion: creditCfg.rateVersion,
        roundingMode: creditCfg.roundingMode,
        creditScale: CREDIT_SCALE,
        microCnyPerCredit: Math.round(
          (1_000_000 * CREDIT_SCALE) / creditsPerCnyToMicro(rechargeRate),
        ),
        conversionSummary: `当前充值比例：${rechargeRate} ${unitLabel} = ¥1（售价基准 ${saleRate} ${unitLabel}/¥1，1 ${unitLabel} = ${CREDIT_SCALE.toLocaleString()} 整数微积分）`,
        anchorPill: `${rechargeRate} ${unitLabel} = ¥1 · 充值与售价独立记账`,
      },
      paygTopup: {
        ...PHASE2A_PRICING_CATALOG.paygTopup,
        tiers: dynamicTiers,
      },
      codingMonthlyPlans: {
        ...PHASE2A_PRICING_CATALOG.codingMonthlyPlans,
        plans: dbPlans,
      },
      credits: creditCfg,
      liveModelPricing,
      referenceModelPricing,
      exposedModels,
      generatedAt: Date.now(),
    });
  });

  return router;
}
