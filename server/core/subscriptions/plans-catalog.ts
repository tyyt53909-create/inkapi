import fs from 'node:fs';
import {
  DAY_MS,
  OFF_PEAK_END_MIN,
  OFF_PEAK_START_MIN,
  getBeijingDayStartMs,
  getBeijingHHMM,
  getBeijingMinutesOfDay,
} from '../time.js';

export const CREDITS_PER_CNY = 100;
export const MICRO_CNY_PER_CNY = 1_000_000;
export const MICRO_CNY_PER_CREDIT = 10_000;

export interface PaygTopupTier {
  id: string;
  name: string;
  badge: string | null;
  amountCny: number;
  amountMicroCny: number;
  baseCredits: number;
  bonusRate: number;
  bonusBps: number; // basis points (500 = 5%) for exact integer arithmetic
  bonusCredits: number;
  bonusMicroCny: number;
  totalCredits: number;
  totalMicroCny: number;
  limitPerUser: number | null;
  supportedProviders: readonly ('epay' | 'stripe')[];
  eligibleForReferral: boolean;
  referralBaseCredits: number;
  highlightNote: string;
}

export interface TopupBonusCalculation {
  amountMicroCny: number;
  amountCny: number;
  baseCredits: number;
  bonusRate: number;
  bonusMicroCny: number;
  bonusCredits: number;
  totalMicroCny: number;
  totalCredits: number;
  referralBaseMicroCny: number;
  referralBaseCredits: number;
  matchedTierId: string | null;
  badge: string | null;
}

export interface OffPeakZoneConfig {
  enabled: boolean;
  name: string;
  timezone: 'Asia/Shanghai';
  windowStart: '00:30';
  windowEnd: '08:30';
  discountMultiplier: number;
  badgeLabel: string;
  eligibleBillingTracks: readonly string[];
  nonStackingRule: string;
  eligibleModelRule: string;
}

export interface OffPeakWindowStatus {
  enabled: boolean;
  isOffPeak: boolean;
  discountMultiplier: number;
  badgeLabel: string;
  timezone: 'Asia/Shanghai';
  windowStart: '00:30';
  windowEnd: '08:30';
  beijingTimeLabel: string;
  remainingOffPeakMinutes: number;
  minutesUntilNextOffPeak: number;
  currentOffPeakEndMs: number | null;
  nextOffPeakStartMs: number;
  nonStackingRule: string;
}

export interface CodingPlanCatalogItem {
  code: string;
  name: string;
  badge: string;
  priceMicroCny: number;
  durationDays: number;
  window5hMicroCny: number;
  dailyLimitMicroCny: number;
  monthlyLimitMicroCny: number;
  preferChannelGroup: string;
  fallbackChannelGroup: string;
  allowedModels: readonly string[];
  valueLeverage: string;
  maxConcurrency: number;
  rpmLimit: number;
  eligibleForReferral: boolean;
  referralBaseCredits: number;
  targetUsers: string;
  sortOrder: number;
  enabled: boolean;
}

export interface Phase2aPricingCatalog {
  schemaVersion: string;
  creditsPerCny: number;
  microCnyPerCny: number;
  microCnyPerCredit: number;
  conversionSummary: string;
  walletValidityNote: string;
  topupTiers: readonly PaygTopupTier[];
  offPeakZone: OffPeakZoneConfig;
  plans: readonly CodingPlanCatalogItem[];
}

export function microCnyToCny(microCny: number): number {
  if (!Number.isFinite(microCny)) return 0;
  const rounded = Math.round(microCny);
  return rounded === 0 ? 0 : rounded / MICRO_CNY_PER_CNY;
}

export function microCnyToCredits(microCny: number): number {
  if (!Number.isFinite(microCny)) return 0;
  const rounded = Math.round(microCny);
  return rounded === 0 ? 0 : rounded / MICRO_CNY_PER_CREDIT;
}

export function creditsToMicroCny(credits: number): number {
  if (!Number.isFinite(credits)) return 0;
  const micro = Math.round(credits * MICRO_CNY_PER_CREDIT);
  return Object.is(micro, -0) ? 0 : micro;
}

export function cnyToMicroCny(cny: number): number {
  if (!Number.isFinite(cny)) return 0;
  const micro = Math.round(cny * MICRO_CNY_PER_CNY);
  return Object.is(micro, -0) ? 0 : micro;
}

export const DEFAULT_PAYG_TOPUP_TIERS: readonly PaygTopupTier[] = [
  {
    id: 'topup_newcomer_9_9',
    name: '新人体验包',
    badge: '新人首单限购',
    amountCny: 9.9,
    amountMicroCny: 9_900_000,
    baseCredits: 990,
    bonusRate: 0,
    bonusBps: 0,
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
    bonusBps: 0,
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
    bonusBps: 0,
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
    baseCredits: 10000,
    bonusRate: 0,
    bonusBps: 0,
    bonusCredits: 0,
    bonusMicroCny: 0,
    totalCredits: 10000,
    totalMicroCny: 100_000_000,
    limitPerUser: null,
    supportedProviders: ['epay', 'stripe'],
    eligibleForReferral: true,
    referralBaseCredits: 10000,
    highlightNote: '兼顾长期个人对话与高并发自动化脚本预算。',
  },
  {
    id: 'topup_500',
    name: '进阶预存包',
    badge: '赠 5%',
    amountCny: 500,
    amountMicroCny: 500_000_000,
    baseCredits: 50000,
    bonusRate: 0.05,
    bonusBps: 500,
    bonusCredits: 2500,
    bonusMicroCny: 25_000_000,
    totalCredits: 52500,
    totalMicroCny: 525_000_000,
    limitPerUser: null,
    supportedProviders: ['epay', 'stripe'],
    eligibleForReferral: true,
    referralBaseCredits: 50000,
    highlightNote:
      '实付 50,000 积分加赠 2,500 积分（5%）；邀请返佣仅以实付 50,000 积分为基数，赠金部分不返佣。',
  },
];

export const OFF_PEAK_ZONE_CONFIG: OffPeakZoneConfig = {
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
};

export const DEFAULT_CODING_MONTHLY_PLANS: readonly CodingPlanCatalogItem[] = [
  {
    code: 'plan_coding_lite',
    name: 'Coding Lite 月卡',
    badge: '入门轻量',
    priceMicroCny: 59_000_000,
    durationDays: 30,
    window5hMicroCny: 3_000_000,
    dailyLimitMicroCny: 6_000_000,
    monthlyLimitMicroCny: 90_000_000,
    preferChannelGroup: 'economy_pool',
    fallbackChannelGroup: 'official_pool',
    allowedModels: [],
    valueLeverage: '约 1.53× 面值杠杆（¥59 享最高 ¥90 等值算力池额度，约官方 6.5 折）',
    maxConcurrency: 3,
    rpmLimit: 30,
    eligibleForReferral: true,
    referralBaseCredits: 5900,
    targetUsers: '日常 Cursor / Cherry Studio 轻中度开发、学生与夜间兼职编码。',
    sortOrder: 10,
    enabled: true,
  },
  {
    code: 'plan_coding_pro',
    name: 'Coding Pro 月卡',
    badge: '主力推荐',
    priceMicroCny: 149_000_000,
    durationDays: 30,
    window5hMicroCny: 8_500_000,
    dailyLimitMicroCny: 17_000_000,
    monthlyLimitMicroCny: 240_000_000,
    preferChannelGroup: 'economy_pool',
    fallbackChannelGroup: 'official_pool',
    allowedModels: [],
    valueLeverage: '约 1.61× 面值杠杆（¥149 享最高 ¥240 等值算力池额度，约官方 6.2 折）',
    maxConcurrency: 6,
    rpmLimit: 60,
    eligibleForReferral: true,
    referralBaseCredits: 14900,
    targetUsers: '全职工程师主力使用 Claude Code / Codex CLI / OpenCode 连续多轮改仓。',
    sortOrder: 20,
    enabled: true,
  },
  {
    code: 'plan_coding_max',
    name: 'Coding Max 月卡',
    badge: '重度旗舰',
    priceMicroCny: 299_000_000,
    durationDays: 30,
    window5hMicroCny: 18_000_000,
    dailyLimitMicroCny: 36_000_000,
    monthlyLimitMicroCny: 510_000_000,
    preferChannelGroup: 'economy_pool',
    fallbackChannelGroup: 'official_pool',
    allowedModels: [],
    valueLeverage: '约 1.71× 面值杠杆（¥299 享最高 ¥510 等值算力池额度，约官方 5.8 折）',
    maxConcurrency: 10,
    rpmLimit: 120,
    eligibleForReferral: true,
    referralBaseCredits: 29900,
    targetUsers: '重度 Multi-Agent 并发、大型重构任务与高频自动化研发。',
    sortOrder: 30,
    enabled: true,
  },
];

export const DEFAULT_PHASE2A_PRICING_CATALOG: Phase2aPricingCatalog = {
  schemaVersion: '1.0.0',
  creditsPerCny: CREDITS_PER_CNY,
  microCnyPerCny: MICRO_CNY_PER_CNY,
  microCnyPerCredit: MICRO_CNY_PER_CREDIT,
  conversionSummary: '100 积分 = ¥1（1 元人民币 = 1,000,000 微元；1 积分 = 10,000 微元）',
  walletValidityNote:
    '按量充值积分永久有效，永不过期，可随时用于所有按量模型及月卡耗尽后的无缝回退扣费。',
  topupTiers: DEFAULT_PAYG_TOPUP_TIERS,
  offPeakZone: OFF_PEAK_ZONE_CONFIG,
  plans: DEFAULT_CODING_MONTHLY_PLANS,
};

/**
 * Computes tiered top-up bonus in exact integer micro-CNY (zero floating-point drift).
 * Bonus credits are excluded from referral commission base (`referralBaseMicroCny === amountMicroCny`).
 */
export function calculateTopupBonus(
  amountMicroCny: number,
  options?: {
    tierId?: string;
    tiers?: readonly PaygTopupTier[];
  },
): TopupBonusCalculation {
  const tiers = options?.tiers ?? DEFAULT_PAYG_TOPUP_TIERS;
  const safeAmountMicro =
    Number.isFinite(amountMicroCny) && amountMicroCny > 0
      ? Math.round(amountMicroCny)
      : 0;

  if (safeAmountMicro <= 0) {
    return {
      amountMicroCny: 0,
      amountCny: 0,
      baseCredits: 0,
      bonusRate: 0,
      bonusMicroCny: 0,
      bonusCredits: 0,
      totalMicroCny: 0,
      totalCredits: 0,
      referralBaseMicroCny: 0,
      referralBaseCredits: 0,
      matchedTierId: null,
      badge: null,
    };
  }

  let matchedTier: PaygTopupTier | undefined;
  if (options?.tierId) {
    matchedTier = tiers.find((t) => t.id === options.tierId);
  }
  if (!matchedTier) {
    matchedTier = tiers.find((t) => t.amountMicroCny === safeAmountMicro);
  }

  // Determine applicable tiered bonus rate (highest qualifying threshold <= amount)
  let applicableTierWithBonus: PaygTopupTier | undefined;
  if (matchedTier && matchedTier.amountMicroCny === safeAmountMicro) {
    applicableTierWithBonus = matchedTier;
  } else {
    for (const tier of tiers) {
      if (tier.bonusBps > 0 && safeAmountMicro >= tier.amountMicroCny) {
        if (
          !applicableTierWithBonus ||
          tier.amountMicroCny > applicableTierWithBonus.amountMicroCny
        ) {
          applicableTierWithBonus = tier;
        }
      }
    }
  }

  const bonusBps = applicableTierWithBonus?.bonusBps ?? 0;
  const bonusMicroCny =
    matchedTier && matchedTier.amountMicroCny === safeAmountMicro
      ? matchedTier.bonusMicroCny
      : Math.floor((safeAmountMicro * bonusBps) / 10_000);
  const totalMicroCny = safeAmountMicro + bonusMicroCny;

  return {
    amountMicroCny: safeAmountMicro,
    amountCny: microCnyToCny(safeAmountMicro),
    baseCredits: microCnyToCredits(safeAmountMicro),
    bonusRate: bonusBps / 10_000,
    bonusMicroCny,
    bonusCredits: microCnyToCredits(bonusMicroCny),
    totalMicroCny,
    totalCredits: microCnyToCredits(totalMicroCny),
    referralBaseMicroCny: safeAmountMicro,
    referralBaseCredits: microCnyToCredits(safeAmountMicro),
    matchedTierId: matchedTier?.id ?? null,
    badge:
      matchedTier?.badge ??
      (bonusBps > 0 ? `赠 ${bonusBps / 100}%` : null),
  };
}

/**
 * Returns live Beijing (UTC+8) 00:30–08:30 off-peak 50% discount window status,
 * including remaining off-peak minutes and exact UTC epoch ms for next off-peak start.
 */
export function getOffPeakWindowStatus(nowMs = Date.now()): OffPeakWindowStatus {
  const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  const dayStartMs = getBeijingDayStartMs(safeNow);
  const todayOffPeakStartMs = dayStartMs + OFF_PEAK_START_MIN * 60_000;
  const todayOffPeakEndMs = dayStartMs + OFF_PEAK_END_MIN * 60_000;
  const tomorrowOffPeakStartMs = todayOffPeakStartMs + DAY_MS;

  const mins = getBeijingMinutesOfDay(safeNow);
  const isOffPeak =
    OFF_PEAK_ZONE_CONFIG.enabled &&
    mins >= OFF_PEAK_START_MIN &&
    mins < OFF_PEAK_END_MIN;

  const remainingOffPeakMinutes = isOffPeak
    ? Math.max(1, Math.ceil((todayOffPeakEndMs - safeNow) / 60_000))
    : 0;

  let nextOffPeakStartMs: number;
  if (isOffPeak) {
    nextOffPeakStartMs = tomorrowOffPeakStartMs;
  } else if (safeNow < todayOffPeakStartMs) {
    nextOffPeakStartMs = todayOffPeakStartMs;
  } else {
    nextOffPeakStartMs = tomorrowOffPeakStartMs;
  }

  const minutesUntilNextOffPeak = isOffPeak
    ? 0
    : Math.max(1, Math.ceil((nextOffPeakStartMs - safeNow) / 60_000));

  return {
    enabled: OFF_PEAK_ZONE_CONFIG.enabled,
    isOffPeak,
    discountMultiplier: isOffPeak ? OFF_PEAK_ZONE_CONFIG.discountMultiplier : 1,
    badgeLabel: OFF_PEAK_ZONE_CONFIG.badgeLabel,
    timezone: OFF_PEAK_ZONE_CONFIG.timezone,
    windowStart: OFF_PEAK_ZONE_CONFIG.windowStart,
    windowEnd: OFF_PEAK_ZONE_CONFIG.windowEnd,
    beijingTimeLabel: getBeijingHHMM(safeNow),
    remainingOffPeakMinutes,
    minutesUntilNextOffPeak,
    currentOffPeakEndMs: isOffPeak ? todayOffPeakEndMs : null,
    nextOffPeakStartMs,
    nonStackingRule: OFF_PEAK_ZONE_CONFIG.nonStackingRule,
  };
}

export function getCatalogPlanMetadata(
  code: string,
): CodingPlanCatalogItem | undefined {
  return DEFAULT_CODING_MONTHLY_PLANS.find((p) => p.code === code);
}

/**
 * Optional loader to read and parse an operational `phase2a-pricing-and-plans.json`
 * file from disk (falls back to built-in defaults if absent or malformed).
 */
export function loadPricingCatalogFromFile(
  filePath?: string,
): Phase2aPricingCatalog {
  if (!filePath) return DEFAULT_PHASE2A_PRICING_CATALOG;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const codingPlansObj = parsed.codingMonthlyPlans as
      | { plans?: Array<Record<string, unknown>> }
      | undefined;
    const rawPlans = Array.isArray(codingPlansObj?.plans)
      ? codingPlansObj!.plans
      : [];

    const plans: CodingPlanCatalogItem[] =
      rawPlans.length > 0
        ? rawPlans.map((p, idx) => {
            const quotas = (p.quotas ?? {}) as Record<string, unknown>;
            const guardrails = (p.guardrails ?? {}) as Record<string, unknown>;
            const code = String(p.id ?? `plan_${idx}`);
            const fallback = getCatalogPlanMetadata(code);
            return {
              code,
              name: String(p.name ?? fallback?.name ?? code),
              badge: String(p.badge ?? fallback?.badge ?? ''),
              priceMicroCny: Math.round(
                Number(p.priceMicroCny ?? fallback?.priceMicroCny ?? 0),
              ),
              durationDays: Math.max(
                1,
                Math.round(Number(p.durationDays ?? fallback?.durationDays ?? 30)),
              ),
              window5hMicroCny: Math.round(
                Number(quotas.window5hMicroCny ?? fallback?.window5hMicroCny ?? 0),
              ),
              dailyLimitMicroCny: Math.round(
                Number(quotas.dailyMicroCny ?? fallback?.dailyLimitMicroCny ?? 0),
              ),
              monthlyLimitMicroCny: Math.round(
                Number(
                  quotas.monthlyCapMicroCny ?? fallback?.monthlyLimitMicroCny ?? 0,
                ),
              ),
              preferChannelGroup: fallback?.preferChannelGroup ?? 'economy_pool',
              fallbackChannelGroup:
                fallback?.fallbackChannelGroup ?? 'official_pool',
              allowedModels: fallback?.allowedModels ?? [],
              valueLeverage: String(
                p.valueLeverage ?? fallback?.valueLeverage ?? '',
              ),
              maxConcurrency: Math.max(
                1,
                Math.round(
                  Number(guardrails.maxConcurrency ?? fallback?.maxConcurrency ?? 3),
                ),
              ),
              rpmLimit: Math.max(
                1,
                Math.round(Number(guardrails.rpmLimit ?? fallback?.rpmLimit ?? 30)),
              ),
              eligibleForReferral: Boolean(p.eligibleForReferral ?? true),
              referralBaseCredits: Math.round(
                Number(p.referralBaseCredits ?? fallback?.referralBaseCredits ?? 0),
              ),
              targetUsers: String(p.targetUsers ?? fallback?.targetUsers ?? ''),
              sortOrder: fallback?.sortOrder ?? (idx + 1) * 10,
              enabled: true,
            };
          })
        : [...DEFAULT_CODING_MONTHLY_PLANS];

    return {
      ...DEFAULT_PHASE2A_PRICING_CATALOG,
      schemaVersion: String(
        parsed.schemaVersion ?? DEFAULT_PHASE2A_PRICING_CATALOG.schemaVersion,
      ),
      plans,
    };
  } catch {
    return DEFAULT_PHASE2A_PRICING_CATALOG;
  }
}
