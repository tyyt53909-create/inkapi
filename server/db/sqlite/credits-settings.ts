import {
  DEFAULT_RECHARGE_CREDITS_PER_CNY,
  DEFAULT_SALE_CREDITS_PER_CNY,
  DEFAULT_UPSTREAM_USD_TO_CNY_RATE,
  normalizeCreditRoundingMode,
  sanitizePositiveRate,
  type CreditRoundingMode,
} from '../../core/credits/units.js';

export type { CreditRoundingMode };

export interface CreditsSettings {
  unitName: string;
  /** Legacy alias kept in sync with rechargeCreditsPerCny for backward compatibility. */
  perCny: number;
  /** Top-up conversion rate: how many credits per ¥1 cash recharge. */
  rechargeCreditsPerCny: number;
  /** Independent selling conversion factor: credits per ¥1 base reference price. */
  saleCreditsPerCny: number;
  /** Independent upstream purchase FX reference (CNY per 1 USD). */
  upstreamUsdToCnyRate: number;
  /** Monotonically increasing rate version locked onto orders/redeem codes/referrals. */
  rateVersion: number;
  /** Rounding policy for credit conversion; fractional remainder belongs to platform_rounding. */
  roundingMode: CreditRoundingMode;
}

export const DEFAULT_CREDITS_SETTINGS: CreditsSettings = {
  unitName: '积分',
  perCny: DEFAULT_RECHARGE_CREDITS_PER_CNY,
  rechargeCreditsPerCny: DEFAULT_RECHARGE_CREDITS_PER_CNY,
  saleCreditsPerCny: DEFAULT_SALE_CREDITS_PER_CNY,
  upstreamUsdToCnyRate: DEFAULT_UPSTREAM_USD_TO_CNY_RATE,
  rateVersion: 1,
  roundingMode: 'half_up',
};

export function normalizeCreditsSettings(
  rawCredits: Partial<CreditsSettings> | undefined,
  fallbackUsdToCnyRate: number,
): CreditsSettings {
  const resolvedRechargePerCny = sanitizePositiveRate(
    rawCredits?.rechargeCreditsPerCny ?? rawCredits?.perCny,
    DEFAULT_CREDITS_SETTINGS.rechargeCreditsPerCny,
  );
  const resolvedSalePerCny = sanitizePositiveRate(
    rawCredits?.saleCreditsPerCny,
    DEFAULT_CREDITS_SETTINGS.saleCreditsPerCny,
  );
  const resolvedUpstreamUsd = sanitizePositiveRate(
    rawCredits?.upstreamUsdToCnyRate ?? fallbackUsdToCnyRate,
    DEFAULT_CREDITS_SETTINGS.upstreamUsdToCnyRate,
    1,
    50,
  );
  return {
    unitName:
      typeof rawCredits?.unitName === 'string' &&
      rawCredits.unitName.trim().length > 0
        ? rawCredits.unitName.trim().slice(0, 20)
        : DEFAULT_CREDITS_SETTINGS.unitName,
    perCny: resolvedRechargePerCny,
    rechargeCreditsPerCny: resolvedRechargePerCny,
    saleCreditsPerCny: resolvedSalePerCny,
    upstreamUsdToCnyRate: resolvedUpstreamUsd,
    rateVersion:
      typeof rawCredits?.rateVersion === 'number' &&
      Number.isInteger(rawCredits.rateVersion) &&
      rawCredits.rateVersion >= 1
        ? rawCredits.rateVersion
        : DEFAULT_CREDITS_SETTINGS.rateVersion,
    roundingMode: normalizeCreditRoundingMode(rawCredits?.roundingMode),
  };
}
