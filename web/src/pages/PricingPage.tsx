import {
  Activity,
  ArrowRight,
  Calculator,
  CheckCircle2,
  Coins,
  Gift,
  Layers,
  MoonStar,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  oauthReferralApi,
  type CodingMonthlyPlan,
  type EstimatorPreset,
  type LiveModelPricingRow,
  type PublicPricingResponse,
} from '../api/oauth-referral-api';
import { LanguageToggleButton } from '../components/LanguageToggleButton';
import { ThemeToggleButton } from '../components/ThemeToggleButton';
import { UiStyleToggleButton } from '../components/UiStyleToggleButton';
import { useI18n } from '../i18n';
import { navigateToPath } from '../utils/router';
import '../styles/phase2a-pricing.css';

const CLIENT_OPTIONS = [
  'Claude Code',
  'Codex CLI',
  'Cursor',
  'Cherry Studio',
  'OpenCode',
] as const;

const FALLBACK_PRICING: PublicPricingResponse = {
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
        highlightNote: '实付 50,000 积分加赠 2,500 积分（5%）；赠金部分不计返佣。',
      },
    ],
    paymentChannels: [
      { provider: 'epay', displayName: '易支付（支付宝 / 微信）', methods: ['alipay', 'wxpay'], minAmountCny: 9.9 },
      { provider: 'stripe', displayName: 'Stripe 国际卡 / Apple Pay', methods: ['card', 'apple_pay'], minAmountCny: 50 },
      { provider: 'card_key', displayName: '站内卡密兑换', methods: ['card_key'], minAmountCny: 0, eligibleForReferral: false },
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
      '适用于站点内标记「谷时 5 折」的自部署集群及指定高性价比渠道，按北京时间 00:30–08:30 自动按 0.5× 费率结算。',
  },
  codingMonthlyPlans: {
    billingCycleDays: 30,
    exhaustionPolicies: [
      {
        id: 'fallback_to_wallet',
        label: '耗尽自动回退按量余额（推荐 · 不断流）',
        description:
          '当 5 小时滑动窗、日上限或月封顶任一触达阈值时，自动无缝切换扣除账户按量永久钱包余额，避免长对话中途 429 打断。',
      },
      {
        id: 'hard_stop',
        label: '触顶硬熔断（绝不动用钱包余额）',
        description:
          '严格锁死预算。当 5 小时滑动窗、日上限或月封顶触顶时立即返回 429 与释放时间，绝不扣除按量钱包余额。',
      },
    ],
    poolRoutingRules: {
      primaryPool: {
        id: 'economy_pool',
        label: '经济池优先（Tier 1）',
        description: '月卡额度内优先调度高缓存自部署集群与合规高性价比池，叠用 HRW 前缀亲和。',
      },
      fallbackPool: {
        id: 'official_pool',
        label: '官方高速池自动回退（Tier 2）',
        description: '经济池冷却或月卡回退按量余额后自动切换官方高速池。',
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
    linuxdo: [],
    github: [],
    google: { defaultGrantCredits: 0, tierLabel: '', reason: '' },
  },
  credits: { unitName: '积分', perCny: 100 },
  liveModelPricing: [
    {
      pattern: '*flash*',
      label: 'DeepSeek Flash',
      inputPerMCny: 1.0,
      cacheReadPerMCny: 0.02,
      cacheWritePerMCny: 1.0,
      outputPerMCny: 4.0,
      perRequestCny: null,
      offPeakDiscount: true,
    },
    {
      pattern: '*reasoner*',
      label: 'DeepSeek Reasoner / R1',
      inputPerMCny: 4.0,
      cacheReadPerMCny: 1.0,
      cacheWritePerMCny: 4.0,
      outputPerMCny: 16.0,
      perRequestCny: null,
      offPeakDiscount: true,
    },
  ],
  referenceModelPricing: [],
  exposedModels: [],
  generatedAt: 0,
};

export interface SavingsEstimate {
  monthlyTokensM: number;
  directUncachedCny: number;
  flashPaygCny: number;
  bestCostCny: number;
  savingsCny: number;
  savingsPercent: number;
  recommendedLabel: string;
  recommendedDetail: string;
}

export function computeCodingSavingsEstimate(
  inputs: {
    dailyTurns: number;
    activeDaysPerMonth: number;
    avgInputTokens: number;
    avgOutputTokens: number;
    cacheHitRate: number;
    offPeakShare: number;
    cacheReadMultiplier: number;
  },
  benchmark: PublicPricingResponse['codingSavingsEstimator']['referenceBenchmarkModel'],
  plans: CodingMonthlyPlan[],
): SavingsEstimate {
  const monthlyTurns = Math.max(1, inputs.dailyTurns) * Math.max(1, inputs.activeDaysPerMonth);
  const monthlyInputM = (monthlyTurns * inputs.avgInputTokens) / 1_000_000;
  const monthlyOutputM = (monthlyTurns * inputs.avgOutputTokens) / 1_000_000;
  const monthlyTokensM = monthlyInputM + monthlyOutputM;

  const directUncachedCredits =
    monthlyInputM * benchmark.inputCreditsPer1M +
    monthlyOutputM * benchmark.outputCreditsPer1M;

  const effectiveInputMult =
    inputs.cacheHitRate * inputs.cacheReadMultiplier +
    (1 - inputs.cacheHitRate) *
      (1 +
        benchmark.stickySessionAmortizedWriteRatio *
          (benchmark.cacheWriteMultiplier - 1));

  const flashPaygCredits =
    (monthlyInputM * benchmark.inputCreditsPer1M * effectiveInputMult +
      monthlyOutputM * benchmark.outputCreditsPer1M) *
    (1 - inputs.offPeakShare * 0.5);

  const directUncachedCny = directUncachedCredits / 100;
  const flashPaygCny = flashPaygCredits / 100;

  let bestCostCny = flashPaygCny;
  let recommendedLabel = '永久按量钱包（100 积分 = ¥1）';
  let recommendedDetail = `开 HRW 粘性缓存后按量月耗约 ¥${flashPaygCny.toFixed(2)}，低于入门月卡阈值，按量更灵活。`;

  for (const plan of plans) {
    const capCny = plan.quotas.monthlyCapCredits / 100;
    const overflowCny = Math.max(0, flashPaygCny - capCny);
    const combinedCny = plan.priceCny + overflowCny;
    if (combinedCny < bestCostCny) {
      bestCostCny = combinedCny;
      recommendedLabel =
        overflowCny > 0
          ? `${plan.name}（¥${plan.priceCny}）+ ¥${overflowCny.toFixed(2)} 回退按量`
          : `${plan.name}（¥${plan.priceCny} 全覆盖）`;
      recommendedDetail =
        overflowCny > 0
          ? `月卡 ¥${plan.priceCny} 含最高 ¥${capCny.toFixed(0)} 算力池额度，超出部分无缝回退按量余额 ¥${overflowCny.toFixed(2)} 不断流。`
          : `月卡含最高 ¥${capCny.toFixed(0)} 算力池额度，完整覆盖当前月耗（¥${flashPaygCny.toFixed(2)}）。`;
    }
  }

  const savingsCny = Math.max(0, directUncachedCny - bestCostCny);
  const savingsPercent =
    directUncachedCny > 0 ? (savingsCny / directUncachedCny) * 100 : 0;

  return {
    monthlyTokensM,
    directUncachedCny,
    flashPaygCny,
    bestCostCny,
    savingsCny,
    savingsPercent,
    recommendedLabel,
    recommendedDetail,
  };
}

export function PricingPage(props: {
  initialPricing?: PublicPricingResponse | null;
}) {
  const { isEn, t } = useI18n();
  const [pricing, setPricing] = useState<PublicPricingResponse>(
    props.initialPricing ?? FALLBACK_PRICING,
  );
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    'preset_heavy_claude_code',
  );
  const [clientName, setClientName] = useState<string>('Claude Code');
  const [dailyTurns, setDailyTurns] = useState<number>(150);
  const [activeDays, setActiveDays] = useState<number>(24);
  const [avgInputTokens, setAvgInputTokens] = useState<number>(35_000);
  const [avgOutputTokens, setAvgOutputTokens] = useState<number>(1200);
  const [cacheHitRate, setCacheHitRate] = useState<number>(0.85);
  const [offPeakShare, setOffPeakShare] = useState<number>(0.15);
  const [cacheReadMultiplier, setCacheReadMultiplier] = useState<number>(0.1);

  useEffect(() => {
    if (props.initialPricing) return;
    let cancelled = false;
    oauthReferralApi
      .getPublicPricing()
      .then((res) => {
        if (!cancelled) setPricing(res);
      })
      .catch(() => {
        // Keep built-in fallback catalog
      });
    return () => {
      cancelled = true;
    };
  }, [props.initialPricing]);

  const applyPreset = (preset: EstimatorPreset) => {
    setSelectedPresetId(preset.id);
    setClientName(preset.client);
    setDailyTurns(preset.inputs.dailyTurns);
    setActiveDays(preset.inputs.activeDaysPerMonth);
    setAvgInputTokens(preset.inputs.avgInputTokens);
    setAvgOutputTokens(preset.inputs.avgOutputTokens);
    setCacheHitRate(preset.inputs.cacheHitRate);
    setOffPeakShare(preset.inputs.offPeakShare);
    setCacheReadMultiplier(preset.inputs.cacheReadMultiplier);
  };

  const estimate = useMemo(
    () =>
      computeCodingSavingsEstimate(
        {
          dailyTurns,
          activeDaysPerMonth: activeDays,
          avgInputTokens,
          avgOutputTokens,
          cacheHitRate,
          offPeakShare,
          cacheReadMultiplier,
        },
        pricing.codingSavingsEstimator.referenceBenchmarkModel,
        pricing.codingMonthlyPlans.plans,
      ),
    [
      dailyTurns,
      activeDays,
      avgInputTokens,
      avgOutputTokens,
      cacheHitRate,
      offPeakShare,
      cacheReadMultiplier,
      pricing,
    ],
  );

  const displayedPricingRows: LiveModelPricingRow[] =
    pricing.liveModelPricing.length > 0
      ? pricing.liveModelPricing
      : FALLBACK_PRICING.liveModelPricing;

  const creditUnitLabel = isEn ? t('common.creditsUnit') : pricing.credits.unitName || '积分';
  const saleCreditsPerCny =
    pricing.currencyAndUnits.saleCreditsPerCny ??
    pricing.credits.saleCreditsPerCny ??
    100;

  const translatePresetLabel = (preset: EstimatorPreset): string => {
    if (!isEn) return preset.label;
    if (preset.id === 'preset_light_daily') return 'Light Daily';
    if (preset.id === 'preset_heavy_claude_code') return 'Heavy Claude Code';
    if (preset.id === 'preset_small_team_hf') return 'Small Team High-Freq';
    return preset.label;
  };

  const translatePlanMeta = (plan: CodingMonthlyPlan) => {
    if (!isEn) {
      return {
        name: plan.name,
        badge: plan.badge,
        leverage: plan.valueLeverage,
        target: plan.targetUsers,
      };
    }
    if (plan.id === 'plan_coding_lite') {
      return {
        name: 'Coding Lite Plan',
        badge: 'Starter',
        leverage: `~2.03× pool leverage (¥${plan.priceCny} for up to ¥${(plan.quotas.monthlyCapCredits / 100).toFixed(0)} pool value)`,
        target: 'Light-to-moderate Cursor / Cherry Studio sessions, students, and evening side projects.',
      };
    }
    if (plan.id === 'plan_coding_pro') {
      return {
        name: 'Coding Pro Plan',
        badge: t('pricing.planMetrics.recommended'),
        leverage: `~2.15× pool leverage (¥${plan.priceCny} for up to ¥${(plan.quotas.monthlyCapCredits / 100).toFixed(0)} pool value)`,
        target: 'Full-time engineers running Claude Code, Codex CLI, or OpenCode in multi-turn sessions.',
      };
    }
    if (plan.id === 'plan_coding_max') {
      return {
        name: 'Coding Max Plan',
        badge: 'Flagship',
        leverage: `~2.34× pool leverage (¥${plan.priceCny} for up to ¥${(plan.quotas.monthlyCapCredits / 100).toFixed(0)} pool value)`,
        target: 'Heavy multi-agent concurrency, large codebase refactors, and high-frequency automation.',
      };
    }
    return {
      name: plan.name,
      badge: plan.badge,
      leverage: plan.valueLeverage,
      target: plan.targetUsers,
    };
  };

  const translateTierMeta = (tier: PublicPricingResponse['paygTopup']['tiers'][number]) => {
    if (!isEn) {
      return { name: tier.name, badge: tier.badge, note: tier.highlightNote };
    }
    const map: Record<string, { name: string; badge: string | null; note: string }> = {
      topup_newcomer_9_9: {
        name: 'Starter Trial Pack',
        badge: 'First Top-Up Only',
        note: 'One-time newcomer pack to test verified models and Coding Agents at minimal cost.',
      },
      topup_19_9: {
        name: 'Light PAYG Pack',
        badge: 'Light',
        note: 'Great for daily chats or a small fallback cushion behind a Coding Plan.',
      },
      topup_50: {
        name: 'Standard PAYG Pack',
        badge: null,
        note: 'Supports Alipay, WeChat Pay, and Stripe international cards.',
      },
      topup_100: {
        name: 'Popular PAYG Pack',
        badge: 'Popular',
        note: 'Balances long-term personal workflows and automated coding scripts.',
      },
      topup_500: {
        name: 'Pro Reserve Pack',
        badge: '+5% Bonus',
        note: '50,000 paid Credits + 2,500 bonus Credits (5%); bonus excluded from referral commissions.',
      },
    };
    return map[tier.id] ?? { name: tier.name, badge: tier.badge, note: tier.highlightNote };
  };

  return (
    <div className="p2a-pricing-shell">
      <div className="p2a-pricing-container">
        <header className="p2a-topbar">
          <div className="p2a-topbar-brand">
            <span className="brand-mark">
              <Zap size={16} strokeWidth={2} />
            </span>
            <div>
              <div className="brand-title">Flash Studio</div>
              <div className="brand-sub">{t('pricing.eyebrow')}</div>
            </div>
          </div>

          <div className="p2a-topbar-actions">
            <LanguageToggleButton size="compact" />
            <UiStyleToggleButton variant="pill" />
            <ThemeToggleButton variant="pill" />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => navigateToPath('/status')}
            >
              <Activity size={13} strokeWidth={1.8} />
              {t('pricing.viewStatus')}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => navigateToPath('/app/overview')}
            >
              {t('pricing.backToConsole')}
              <ArrowRight size={13} strokeWidth={1.8} />
            </button>
          </div>
        </header>

        <section className="p2a-hero">
          <div className="p2a-hero-top">
            <div>
              <div className="p2a-eyebrow">
                {isEn ? t('pricing.eyebrow') : 'FLASH STUDIO · PUBLIC PRICING LEDGER'}
              </div>
              <h1 className="p2a-hero-title">
                {isEn ? t('pricing.heroTitle') : '每一笔 Token 都经得起复式核验'}
              </h1>
              <p className="p2a-hero-sub">
                {isEn
                  ? t('pricing.heroSubtitle')
                  : `${pricing.currencyAndUnits.conversionSummary}。支持永久按量与 Lite / Pro / Max Coding 周期双轨月卡，结合 HRW 前缀粘性缓存、本地 BPE 防虚报与北京时间 00:30–08:30 谷时 5 折。`}
              </p>
            </div>
            <span className="p2a-anchor-pill">
              <Coins size={14} strokeWidth={2} />
              {isEn ? t('pricing.anchorPill') : pricing.currencyAndUnits.anchorPill}
            </span>
          </div>

          <div className="p2a-hero-strip">
            <div>
              <div className="p2a-hero-stat-label">
                {isEn ? 'Ledger Precision' : '账本精度'}
              </div>
              <div className="p2a-hero-stat-value">
                {isEn ? 'Micro-CNY (10⁻⁶) Zero-Sum' : '6 位微元整数复式账本'}
              </div>
            </div>
            <div>
              <div className="p2a-hero-stat-label">
                {isEn ? 'Off-Peak Window' : '夜间谷时专区'}
              </div>
              <div className="p2a-hero-stat-value">
                {pricing.offPeakZone.windowStart}–{pricing.offPeakZone.windowEnd} ·{' '}
                {isEn ? '50% Off' : '5 折'}
              </div>
            </div>
            <div>
              <div className="p2a-hero-stat-label">
                {isEn ? 'Coding Plans From' : 'Coding 月卡起价'}
              </div>
              <div className="p2a-hero-stat-value">¥59 / ¥149 / ¥299</div>
            </div>
            <div>
              <div className="p2a-hero-stat-label">
                {isEn ? 'Referral Commission' : '邀请返佣机制'}
              </div>
              <div className="p2a-hero-stat-value">
                {isEn ? '8% Paid Credits · Isolated Ledger' : '实付 8% · 独立返佣表'}
              </div>
            </div>
          </div>
        </section>

        {/* Coding Agent Interactive Savings Estimator */}
        <section className="p2a-sheet" aria-labelledby="p2a-estimator-heading">
          <div className="p2a-section-head">
            <div>
              <h2 id="p2a-estimator-heading" className="p2a-section-title">
                {t('pricing.estimator.title')}
              </h2>
              <p className="p2a-section-sub">
                {isEn
                  ? t('pricing.estimator.subtitle')
                  : '免登录实时测算：选择客户端、日均对话轮次与缓存命中率，对比官方无粘性直连与站内按量 / 月卡方案。'}
              </p>
            </div>
            <span className="pill pill-accent pill-xs">
              <Calculator size={12} strokeWidth={2} />
              {isEn ? `Live Estimate · ${clientName}` : `实时估算 · ${clientName}`}
            </span>
          </div>

          <div className="p2a-estimator-presets">
            {pricing.codingSavingsEstimator.presets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`p2a-preset-btn ${
                  selectedPresetId === preset.id ? 'is-active' : ''
                }`}
                onClick={() => applyPreset(preset)}
              >
                <Sparkles size={12} strokeWidth={1.9} />
                <span>{translatePresetLabel(preset)}</span>
              </button>
            ))}
          </div>

          <div className="p2a-estimator-layout">
            <div className="p2a-estimator-controls">
              <div className="form-field">
                <label className="form-label" htmlFor="p2a-est-client">
                  {t('pricing.estimator.clientLabel')}
                </label>
                <select
                  id="p2a-est-client"
                  className="select"
                  value={clientName}
                  onChange={(e) => setClientName(e.target.value)}
                >
                  {CLIENT_OPTIONS.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="p2a-slider-row">
                <div className="p2a-slider-head">
                  <label htmlFor="p2a-est-turns">
                    {t('pricing.estimator.turnsLabel')}
                  </label>
                  <span className="p2a-slider-val">
                    {isEn ? `${dailyTurns} turns / day` : `${dailyTurns} 轮 / 天`}
                  </span>
                </div>
                <input
                  id="p2a-est-turns"
                  className="p2a-range"
                  type="range"
                  min={10}
                  max={600}
                  step={10}
                  value={dailyTurns}
                  onChange={(e) => setDailyTurns(Number(e.target.value))}
                />
              </div>

              <div className="p2a-slider-row">
                <div className="p2a-slider-head">
                  <label htmlFor="p2a-est-days">
                    {isEn ? 'Active Coding Days / Month' : '每月活跃编码天数'}
                  </label>
                  <span className="p2a-slider-val">
                    {isEn ? `${activeDays} days / mo` : `${activeDays} 天 / 月`}
                  </span>
                </div>
                <input
                  id="p2a-est-days"
                  className="p2a-range"
                  type="range"
                  min={5}
                  max={30}
                  step={1}
                  value={activeDays}
                  onChange={(e) => setActiveDays(Number(e.target.value))}
                />
              </div>

              <div className="p2a-slider-row">
                <div className="p2a-slider-head">
                  <label htmlFor="p2a-est-cache">
                    {isEn ? 'Prefix Cache Hit Rate' : 'Prompt Cache 命中率'}
                  </label>
                  <span className="p2a-slider-val">
                    {Math.round(cacheHitRate * 100)}%
                  </span>
                </div>
                <input
                  id="p2a-est-cache"
                  className="p2a-range"
                  type="range"
                  min={0}
                  max={95}
                  step={5}
                  value={Math.round(cacheHitRate * 100)}
                  onChange={(e) => setCacheHitRate(Number(e.target.value) / 100)}
                />
              </div>

              <div className="p2a-slider-row">
                <div className="p2a-slider-head">
                  <label htmlFor="p2a-est-offpeak">
                    {isEn
                      ? 'Off-Peak Request Share (00:30–08:30 UTC+8)'
                      : '夜间谷时请求占比（00:30–08:30）'}
                  </label>
                  <span className="p2a-slider-val">
                    {Math.round(offPeakShare * 100)}%
                  </span>
                </div>
                <input
                  id="p2a-est-offpeak"
                  className="p2a-range"
                  type="range"
                  min={0}
                  max={60}
                  step={5}
                  value={Math.round(offPeakShare * 100)}
                  onChange={(e) => setOffPeakShare(Number(e.target.value) / 100)}
                />
              </div>

              <div className="p2a-slider-row">
                <div className="p2a-slider-head">
                  <span>{isEn ? 'Cache Read Discount Tier' : '缓存读折扣档位'}</span>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className={`p2a-preset-btn ${
                        cacheReadMultiplier === 0.1 ? 'is-active' : ''
                      }`}
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      onClick={() => setCacheReadMultiplier(0.1)}
                    >
                      {isEn ? '10× Standard Cache (0.1×)' : '10× 标准缓存 (0.1×)'}
                    </button>
                    <button
                      type="button"
                      className={`p2a-preset-btn ${
                        cacheReadMultiplier === 0.02 ? 'is-active' : ''
                      }`}
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      onClick={() => setCacheReadMultiplier(0.02)}
                    >
                      {isEn ? '50× Deep KV Cache (0.02×)' : '50× 深度 KV 缓存 (0.02×)'}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="p2a-estimator-result">
              <div>
                <div className="p2a-result-label">
                  {t('pricing.estimator.savedLabel')}
                </div>
                <div className="p2a-result-hero">
                  <span className="p2a-result-savings">
                    ¥{estimate.savingsCny.toFixed(2)}
                  </span>
                  <span className="p2a-result-pct">
                    {isEn
                      ? `Save ${estimate.savingsPercent.toFixed(1)}%`
                      : `省 ${estimate.savingsPercent.toFixed(1)}%`}
                  </span>
                </div>
              </div>

              <div className="p2a-result-rows">
                <div className="p2a-result-row">
                  <span>{isEn ? 'Monthly Token Throughput' : '月均总 Token 吞吐量'}</span>
                  <strong>{estimate.monthlyTokensM.toFixed(2)}M Tokens</strong>
                </div>
                <div className="p2a-result-row">
                  <span>{t('pricing.estimator.directCostLabel')}</span>
                  <strong>¥{estimate.directUncachedCny.toFixed(2)}</strong>
                </div>
                <div className="p2a-result-row">
                  <span>{t('pricing.estimator.flashCostLabel')}</span>
                  <strong>¥{estimate.flashPaygCny.toFixed(2)}</strong>
                </div>
                <div className="p2a-result-row">
                  <span>{isEn ? 'Recommended Monthly Spend' : '推荐方案预计月实付'}</span>
                  <strong>¥{estimate.bestCostCny.toFixed(2)}</strong>
                </div>
              </div>

              <div className="p2a-result-recommend">
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  {t('pricing.estimator.recommendedPlanLabel')}:{' '}
                  {isEn
                    ? estimate.bestCostCny < estimate.flashPaygCny
                      ? `Coding Plan + PAYG Fallback (¥${estimate.bestCostCny.toFixed(2)}/mo)`
                      : `Permanent PAYG Wallet (¥${estimate.flashPaygCny.toFixed(2)}/mo)`
                    : estimate.recommendedLabel}
                </div>
                <div style={{ color: 'var(--ink-muted)' }}>
                  {isEn ? t('pricing.estimator.cacheAssumption') : estimate.recommendedDetail}
                </div>
              </div>

              <p className="p2a-bpe-note">
                {isEn
                  ? 'In addition, our Local BPE Anti-Inflation Audit (Zero Prompt Storage) clamps 3%–8% of inflated upstream token reports on average.'
                  : pricing.codingSavingsEstimator.referenceBenchmarkModel.bpeShieldAdditionalNote}
              </p>
            </div>
          </div>
        </section>

        {/* Coding Monthly Plans */}
        <section className="p2a-sheet" aria-labelledby="p2a-plans-heading">
          <div className="p2a-section-head">
            <div>
              <h2 id="p2a-plans-heading" className="p2a-section-title">
                {t('pricing.tracks.codingTitle')}
              </h2>
              <p className="p2a-section-sub">
                {t('pricing.tracks.codingSubtitle')}
              </p>
            </div>
            <span className="pill pill-neutral pill-xs">
              <Layers size={12} strokeWidth={1.8} />
              {isEn ? 'Switch Cap Policy Anytime' : '支持随时切换耗尽策略'}
            </span>
          </div>

          <div className="p2a-plans-grid">
            {pricing.codingMonthlyPlans.plans.map((plan) => {
              const featured = plan.id === 'plan_coding_pro';
              const meta = translatePlanMeta(plan);
              return (
                <article
                  key={plan.id}
                  className={`p2a-plan-card ${featured ? 'is-featured' : ''}`}
                >
                  <div className="p2a-plan-head">
                    <h3 className="p2a-plan-name">{meta.name}</h3>
                    <span
                      className={`pill pill-xs ${
                        featured ? 'pill-accent' : 'pill-neutral'
                      }`}
                    >
                      {meta.badge}
                    </span>
                  </div>

                  <div className="p2a-plan-price-row">
                    <span className="p2a-plan-price">¥{plan.priceCny}</span>
                    <span className="p2a-plan-unit">
                      {isEn ? `/ ${plan.durationDays}d` : `/ ${plan.durationDays} 天`}
                      {plan.billingUnit !== 'cny'
                        ? ` (${plan.priceCredits.toLocaleString()} ${creditUnitLabel})`
                        : ''}
                    </span>
                  </div>

                  <div className="p2a-plan-leverage">{meta.leverage}</div>

                  <div className="p2a-quota-list">
                    {plan.quotas.window5hEnabled !== false && (
                      <div className="p2a-quota-row">
                        <span>{t('pricing.planMetrics.window5h')}</span>
                        <strong>
                          {plan.billingUnit === 'cny'
                            ? `¥${(plan.quotas.window5hMicroCny / 1_000_000).toLocaleString()}`
                            : `${plan.quotas.window5hCredits.toLocaleString()} ${creditUnitLabel}`}
                        </strong>
                      </div>
                    )}
                    {plan.quotas.dailyLimitEnabled !== false && (
                      <div className="p2a-quota-row">
                        <span>{t('pricing.planMetrics.dailyCap')}</span>
                        <strong>
                          {plan.billingUnit === 'cny'
                            ? `¥${(plan.quotas.dailyMicroCny / 1_000_000).toLocaleString()}`
                            : `${plan.quotas.dailyCredits.toLocaleString()} ${creditUnitLabel}`}
                        </strong>
                      </div>
                    )}
                    {plan.quotas.monthlyLimitEnabled !== false && (
                      <div className="p2a-quota-row">
                        <span>{t('pricing.planMetrics.monthlyCap')}</span>
                        <strong>
                          {plan.billingUnit === 'cny'
                            ? `¥${(plan.quotas.monthlyCapMicroCny / 1_000_000).toLocaleString()}`
                            : `${plan.quotas.monthlyCapCredits.toLocaleString()} ${creditUnitLabel}`}
                        </strong>
                      </div>
                    )}
                    <div className="p2a-quota-row">
                      <span>
                        {t('pricing.planMetrics.concurrency')} / {t('pricing.planMetrics.rpm')}
                      </span>
                      <strong>
                        {plan.guardrails.maxConcurrency} {isEn ? 'conc.' : '并发'} ·{' '}
                        {plan.guardrails.rpmLimit} RPM
                      </strong>
                    </div>
                  </div>

                  <p className="p2a-plan-target">{meta.target}</p>
                </article>
              );
            })}
          </div>

          <div className="p2a-policy-strip">
            <div className="p2a-policy-box">
              <div className="p2a-policy-title">
                {t('pricing.exhaustionPolicies.fallback_to_wallet.label')}
              </div>
              <p className="p2a-policy-desc">
                {t('pricing.exhaustionPolicies.fallback_to_wallet.description')}
              </p>
            </div>
            <div className="p2a-policy-box">
              <div className="p2a-policy-title">
                {t('pricing.exhaustionPolicies.hard_stop.label')}
              </div>
              <p className="p2a-policy-desc">
                {t('pricing.exhaustionPolicies.hard_stop.description')}
              </p>
            </div>
          </div>
        </section>

        {/* PAYG Topup Tiers & Off-Peak Zone */}
        <section className="p2a-sheet" aria-labelledby="p2a-payg-heading">
          <div className="p2a-section-head">
            <div>
              <h2 id="p2a-payg-heading" className="p2a-section-title">
                {t('pricing.tracks.paygTitle')}
              </h2>
              <p className="p2a-section-sub">
                {t('pricing.tracks.paygSubtitle')}
              </p>
            </div>
            <span className="pill pill-success pill-xs">
              <CheckCircle2 size={12} strokeWidth={2} />
              {t('pricing.tracks.permanentBadge')} · {t('common.creditsRateAnchor')}
            </span>
          </div>

          <div className="p2a-payg-grid">
            {pricing.paygTopup.tiers.map((tier) => {
              const tMeta = translateTierMeta(tier);
              return (
                <div
                  key={tier.id}
                  className={`p2a-tier-card ${
                    tier.bonusCredits > 0 ? 'has-bonus' : ''
                  }`}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                    }}
                  >
                    <span style={{ fontSize: 13, fontWeight: 600 }}>
                      {tMeta.name}
                    </span>
                    {tMeta.badge && (
                      <span
                        className={`pill pill-xs ${
                          tier.bonusCredits > 0 ? 'pill-accent' : 'pill-neutral'
                        }`}
                      >
                        {tMeta.badge}
                      </span>
                    )}
                  </div>
                  <div className="p2a-tier-price">¥{tier.amountCny}</div>
                  <div className="p2a-tier-credits">
                    {isEn
                      ? `${tier.totalCredits.toLocaleString()} Credits${tier.bonusCredits > 0 ? ` (+${tier.bonusCredits.toLocaleString()} bonus)` : ''}`
                      : `实得 ${tier.totalCredits.toLocaleString()} 积分${tier.bonusCredits > 0 ? `（含赠 ${tier.bonusCredits.toLocaleString()}）` : ''}`}
                  </div>
                  <p className="p2a-tier-note">{tMeta.note}</p>
                </div>
              );
            })}
          </div>

          <div className="p2a-offpeak-banner">
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <MoonStar
                size={18}
                strokeWidth={1.8}
                color="var(--accent)"
                style={{ flexShrink: 0, marginTop: 2 }}
              />
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--fg)' }}>
                  {t('pricing.offPeak.badge')} ({t('pricing.offPeak.window')})
                </div>
                <p
                  style={{
                    margin: '4px 0 0',
                    fontSize: 12.5,
                    lineHeight: 1.55,
                    color: 'var(--fg-2)',
                  }}
                >
                  {t('pricing.offPeak.rule')}
                </p>
              </div>
            </div>
            <span className="pill pill-accent pill-xs">
              {t('pricing.offPeak.badge')}
            </span>
          </div>
        </section>

        {/* Live Model Public Pricing Table */}
        <section className="p2a-sheet" aria-labelledby="p2a-models-heading">
          <div className="p2a-section-head">
            <div>
              <h2 id="p2a-models-heading" className="p2a-section-title">
                {t('pricing.modelTable.title')}
              </h2>
              <p className="p2a-section-sub">
                {t('pricing.modelTable.subtitle')}
              </p>
            </div>
            <span className="pill pill-neutral pill-xs">
              <ShieldCheck size={12} strokeWidth={1.8} />
              {isEn ? 'Zero Upstream Key Exposure' : '零上游渠道隐私泄露'}
            </span>
          </div>

          <div className="p2a-table-wrap">
            <table className="p2a-table">
              <thead>
                <tr>
                  <th>{t('pricing.modelTable.colModel')}</th>
                  <th>{t('pricing.modelTable.colInput')}</th>
                  <th>{t('pricing.modelTable.colCacheRead')}</th>
                  <th>{t('pricing.modelTable.colOutput')}</th>
                  <th>{t('pricing.modelTable.colOffPeak')}</th>
                </tr>
              </thead>
              <tbody>
                {displayedPricingRows.map((row) => (
                  <tr key={`${row.pattern}-${row.label}`}>
                    <td>
                      <div style={{ fontWeight: 600, color: 'var(--fg)' }}>
                        {row.label}
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        {row.pattern}
                      </div>
                    </td>
                    <td>
                      ¥{row.inputPerMCny.toFixed(2)} (
                      {Math.round(
                        row.inputPerMCredits ?? row.inputPerMCny * saleCreditsPerCny,
                      ).toLocaleString()}{' '}
                      {creditUnitLabel})
                    </td>
                    <td style={{ color: 'var(--success-text)', fontWeight: 500 }}>
                      ¥{row.cacheReadPerMCny.toFixed(2)} (
                      {Math.round(
                        row.cacheReadPerMCredits ??
                          row.cacheReadPerMCny * saleCreditsPerCny,
                      ).toLocaleString()}{' '}
                      {creditUnitLabel})
                    </td>
                    <td>
                      ¥{row.outputPerMCny.toFixed(2)} (
                      {Math.round(
                        row.outputPerMCredits ??
                          row.outputPerMCny * saleCreditsPerCny,
                      ).toLocaleString()}{' '}
                      {creditUnitLabel})
                    </td>
                    <td>
                      {row.offPeakDiscount ? (
                        <span className="pill pill-accent pill-xs">
                          {isEn ? '0.5× Eligible' : '支持 0.5×'}
                        </span>
                      ) : (
                        <span className="pill pill-neutral pill-xs">
                          {isEn ? 'Standard' : '按标准价'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Referral & Anti-Abuse Transparency */}
        <section className="p2a-sheet">
          <div className="p2a-section-head" style={{ marginBottom: 12 }}>
            <div>
              <h2 className="p2a-section-title">
                {isEn
                  ? 'Referral Program & OAuth Anti-Abuse Policy'
                  : '邀请返佣与第三方登录防刷政策'}
              </h2>
              <p className="p2a-section-sub">
                {isEn
                  ? '8% referral credit reward on paid Alipay/WeChat (T+7 unlock) and Stripe (T+14–30 unlock) orders. Automatically reversed on refunds or disputes.'
                  : pricing.referralProgram.summary}
              </p>
            </div>
            <span className="pill pill-neutral pill-xs">
              <Gift size={12} strokeWidth={1.8} />
              {isEn ? '8% Paid Credits Reward' : pricing.referralProgram.commissionRateLabel}
            </span>
          </div>
          <div className="p2a-policy-strip" style={{ marginTop: 0 }}>
            <div className="p2a-policy-box">
              <div className="p2a-policy-title">
                {isEn ? 'Isolated Referral Ledger & Clawback' : '返佣风控与隔离原则'}
              </div>
              <p className="p2a-policy-desc">
                {isEn
                  ? 'Recorded in a separate referral ledger excluded from merchant payouts. Redeem codes, top-up bonuses, and starter grants do not generate commissions.'
                  : '返佣流水记录于独立返佣账本，不计入商家结算；卡密兑换、充赠赠金与新人体验金均不触发返佣。主单发生退款或 Stripe 拒付时自动原子冲正。'}
              </p>
            </div>
            <div className="p2a-policy-box">
              <div className="p2a-policy-title">
                {isEn
                  ? t('oauth.securityPolicyBadge')
                  : 'OAuth 账号唯一锚点与体验金'}
              </div>
              <p className="p2a-policy-desc">
                {isEn
                  ? 'Supports GitHub, Google, and LinuxDO with OAuth 2.0 state + PKCE (S256). Accounts are never auto-merged by email; starter grants follow anti-abuse tenure tiers.'
                  : '支持 GitHub / Google / LinuxDO 登录，全程启用 state + PKCE (S256) 且严禁按邮箱自动合并老账号。LinuxDO 按 TL1–TL4、GitHub 按账号注册年限分级发放新人体验金。'}
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
