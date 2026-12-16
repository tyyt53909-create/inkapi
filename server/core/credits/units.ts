export const CREDIT_SCALE = 10_000; // 1 credit = 10,000 credit-micros (4 decimal places)
export const MICRO_CNY_PER_CNY_INT = 1_000_000;
export const DEFAULT_RECHARGE_CREDITS_PER_CNY = 100;
export const DEFAULT_SALE_CREDITS_PER_CNY = 100;
export const DEFAULT_UPSTREAM_USD_TO_CNY_RATE = 7.2;

export type CreditRoundingMode = 'half_up' | 'floor' | 'ceil';

export interface CreditConversionResult {
  creditsMicro: number;
  credits: number;
  /** Exact numerator before dividing by 1,000,000 (micro-CNY scale). */
  exactNumerator: string;
  /** Remainder in [0, 999_999] after flooring; positive tail belongs to platform_rounding. */
  remainderUnits: number;
  /** Signed rounding adjustment in sub-units (rounded*1e6 - exactNumerator): positive means user got rounded up (platform absorbs), negative means platform keeps fractional tail. */
  tailDiffSubUnits: number;
  roundingMode: CreditRoundingMode;
  tailAccount: 'platform_rounding';
}

export function normalizeCreditRoundingMode(
  raw: unknown,
): CreditRoundingMode {
  if (raw === 'floor' || raw === 'ceil' || raw === 'half_up') {
    return raw;
  }
  return 'half_up';
}

export function sanitizePositiveRate(
  raw: unknown,
  fallback: number,
  min = 0.01,
  max = 1_000_000,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(raw * CREDIT_SCALE) / CREDIT_SCALE));
}

/**
 * Converts a human-readable credits-per-CNY rate (e.g. 100 or 200) to exact
 * integer credit-micros per 1 CNY (e.g. 100 -> 1_000_000, 200 -> 2_000_000).
 */
export function creditsPerCnyToMicro(creditsPerCny: number): number {
  const safe = sanitizePositiveRate(
    creditsPerCny,
    DEFAULT_RECHARGE_CREDITS_PER_CNY,
  );
  return Math.max(1, Math.round(safe * CREDIT_SCALE));
}

export function creditsPerCnyMicroToRate(creditsPerCnyMicro: number): number {
  if (!Number.isFinite(creditsPerCnyMicro) || creditsPerCnyMicro <= 0) {
    return DEFAULT_RECHARGE_CREDITS_PER_CNY;
  }
  return Math.round(creditsPerCnyMicro) / CREDIT_SCALE;
}

export function creditsToCreditsMicro(credits: number): number {
  if (!Number.isFinite(credits)) return 0;
  const v = Math.round(credits * CREDIT_SCALE);
  return Object.is(v, -0) ? 0 : v;
}

export function creditsMicroToCredits(creditsMicro: number): number {
  if (!Number.isFinite(creditsMicro)) return 0;
  const rounded = Math.round(creditsMicro);
  return rounded === 0 ? 0 : rounded / CREDIT_SCALE;
}

/**
 * Exact BigInt conversion from integer micro-CNY to fixed-precision integer
 * credit-micros using a locked `creditsPerCnyMicro` rate and explicit rounding
 * policy. Remainder/tail ownership is explicitly recorded for auditability.
 */
export function cnyMicroToCreditsMicroWithTail(
  amountMicroCny: number,
  creditsPerCnyMicro: number,
  roundingMode: CreditRoundingMode = 'half_up',
): CreditConversionResult {
  const mode = normalizeCreditRoundingMode(roundingMode);
  const safeMicroCny =
    Number.isFinite(amountMicroCny) ? Math.trunc(amountMicroCny) : 0;
  const safeRateMicro =
    Number.isFinite(creditsPerCnyMicro) && creditsPerCnyMicro > 0
      ? Math.trunc(creditsPerCnyMicro)
      : creditsPerCnyToMicro(DEFAULT_RECHARGE_CREDITS_PER_CNY);

  if (safeMicroCny === 0) {
    return {
      creditsMicro: 0,
      credits: 0,
      exactNumerator: '0',
      remainderUnits: 0,
      tailDiffSubUnits: 0,
      roundingMode: mode,
      tailAccount: 'platform_rounding',
    };
  }

  const sign = safeMicroCny < 0 ? -1n : 1n;
  const absMicroCny = BigInt(Math.abs(safeMicroCny));
  const rate = BigInt(safeRateMicro);
  const den = BigInt(MICRO_CNY_PER_CNY_INT);
  const exactNum = absMicroCny * rate;
  const q = exactNum / den;
  const rem = exactNum % den;

  let absRounded = q;
  if (rem > 0n) {
    if (mode === 'ceil') {
      absRounded = q + 1n;
    } else if (mode === 'half_up' && rem * 2n >= den) {
      absRounded = q + 1n;
    }
  }

  const signedRounded = sign * absRounded;
  const creditsMicro = Number(signedRounded);
  const signedExactNum = sign * exactNum;
  const tailDiff = signedRounded * den - signedExactNum;

  return {
    creditsMicro: Object.is(creditsMicro, -0) ? 0 : creditsMicro,
    credits: creditsMicroToCredits(creditsMicro),
    exactNumerator: signedExactNum.toString(),
    remainderUnits: Number(rem),
    tailDiffSubUnits: Number(tailDiff),
    roundingMode: mode,
    tailAccount: 'platform_rounding',
  };
}

/**
 * Quotes selling price in integer credit-micros from a base CNY reference cost
 * using the INDEPENDENT `saleCreditsPerCny` factor (never the recharge rate).
 */
export function quoteSellingCreditsMicro(
  baseCostCny: number,
  saleCreditsPerCny: number = DEFAULT_SALE_CREDITS_PER_CNY,
  roundingMode: CreditRoundingMode = 'half_up',
): CreditConversionResult {
  const safeCny = Number.isFinite(baseCostCny) ? baseCostCny : 0;
  const microCny = Math.round(safeCny * MICRO_CNY_PER_CNY_INT);
  const saleRateMicro = creditsPerCnyToMicro(saleCreditsPerCny);
  return cnyMicroToCreditsMicroWithTail(microCny, saleRateMicro, roundingMode);
}

/**
 * Converts CNY micro-CNY to integer credit-micros at a given human rate.
 */
export function cnyMicroToCreditsMicro(
  amountMicroCny: number,
  creditsPerCny: number = DEFAULT_RECHARGE_CREDITS_PER_CNY,
  roundingMode: CreditRoundingMode = 'half_up',
): number {
  return cnyMicroToCreditsMicroWithTail(
    amountMicroCny,
    creditsPerCnyToMicro(creditsPerCny),
    roundingMode,
  ).creditsMicro;
}

/**
 * Proportional BigInt split of a locked credit amount (e.g. partial refund or
 * referral reward calculation) with explicit rounding.
 */
export function scaleCreditsMicroByRatio(
  totalCreditsMicro: number,
  numerator: number,
  denominator: number,
  roundingMode: CreditRoundingMode = 'half_up',
): number {
  if (
    !Number.isFinite(totalCreditsMicro) ||
    totalCreditsMicro === 0 ||
    !Number.isFinite(numerator) ||
    numerator <= 0 ||
    !Number.isFinite(denominator) ||
    denominator <= 0
  ) {
    return 0;
  }
  const num = BigInt(Math.trunc(totalCreditsMicro)) * BigInt(Math.trunc(numerator));
  const den = BigInt(Math.trunc(denominator));
  const q = num / den;
  const rem = num % den;
  if (rem === 0n) return Number(q);
  if (roundingMode === 'ceil') return Number(q + 1n);
  if (roundingMode === 'half_up' && rem * 2n >= den) return Number(q + 1n);
  return Number(q);
}
