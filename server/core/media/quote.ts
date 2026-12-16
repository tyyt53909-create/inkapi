import {
  cnyMicroToCreditsMicroWithTail,
  creditsPerCnyToMicro,
  normalizeCreditRoundingMode,
  type CreditRoundingMode,
} from '../credits/units.js';
import {
  authorizeMediaCaller,
  matchEligibleMediaProfiles,
  type ChannelMediaProfile,
  type EligibleMediaProfileMatch,
  type MediaCallerAuthContext,
} from './capabilities.js';
import {
  MAX_SAFE_MEDIA_CREDITS_MICRO,
  MAX_SAFE_MEDIA_MICRO_CNY,
  MEDIA_CONTRACT_VERSION,
  MEDIA_SNAPSHOT_VERSION,
  createMediaError,
  type MediaContractError,
  type MediaObservedUsage,
  type MediaPricingRule,
  type MediaProfileSnapshot,
  type MediaQuoteBreakdown,
  type MediaResolvedSpec,
  type MediaSpecRateEntry,
  type NormalizedMediaRequest,
} from './contracts.js';

const MICRO_SCALE = 1_000_000n;
const MAX_SAFE_MICRO_CNY_BIG = BigInt(MAX_SAFE_MEDIA_MICRO_CNY);
const MAX_SAFE_CREDITS_MICRO_BIG = BigInt(MAX_SAFE_MEDIA_CREDITS_MICRO);

export interface MediaQuotePricingContext {
  saleCreditsPerCny: number;
  roundingMode: CreditRoundingMode;
  operatorMaxCreditsMicro?: number | null;
  availableCreditsMicro?: number | null;
  enableNativeAsync?: boolean;
  requireVerified?: boolean;
  now?: number;
}

export interface QuotedMediaCandidate {
  match: EligibleMediaProfileMatch;
  quote: MediaQuoteBreakdown;
  snapshot: MediaProfileSnapshot;
}

export interface RejectedQuotedCandidate {
  profileId: string;
  channelId: string;
  error: MediaContractError;
}

export type MediaQuotePlanResult =
  | {
      ok: true;
      primary: QuotedMediaCandidate;
      backups: QuotedMediaCandidate[];
      excludedBackups: RejectedQuotedCandidate[];
      rejectedCandidates: RejectedQuotedCandidate[];
      reservedCreditsMicro: number;
      authorizedMaxCreditsMicro: number;
    }
  | {
      ok: false;
      error: MediaContractError;
      rejectedCandidates: RejectedQuotedCandidate[];
    };

export interface MediaSnapshotSettlementResult {
  ok: true;
  deliveredUnits: number;
  deliveredDurationSec: number | null;
  rawSettledCreditsMicro: number;
  userChargedCreditsMicro: number;
  releasedCreditsMicro: number;
  overAuthDeltaCreditsMicro: number;
  purchaseCostMicroCny: number | null;
  saleMicroCny: number | null;
  exactNumerator: string;
  remainderUnits: number;
  tailDiffSubUnits: number;
  roundingMode: CreditRoundingMode;
  tailAccount: 'platform_rounding';
}

function divBigIntRounded(
  numerator: bigint,
  denominator: bigint,
  mode: CreditRoundingMode,
): { quotient: bigint; remainder: bigint; tailDiff: bigint } {
  if (denominator <= 0n) {
    throw new RangeError('Denominator must be positive');
  }
  if (numerator === 0n) {
    return { quotient: 0n, remainder: 0n, tailDiff: 0n };
  }
  const q = numerator / denominator;
  const rem = numerator % denominator;
  let rounded = q;
  if (rem > 0n) {
    if (mode === 'ceil') {
      rounded = q + 1n;
    } else if (mode === 'half_up' && rem * 2n >= denominator) {
      rounded = q + 1n;
    }
  }
  return {
    quotient: rounded,
    remainder: rem,
    tailDiff: rounded * denominator - numerator,
  };
}

function assertNonNegativeSafeInt(
  value: unknown,
  label: string,
): { ok: true; value: bigint } | { ok: false; error: MediaContractError } {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return {
      ok: false,
      error: createMediaError(
        'media_unpriced',
        `Invalid non-negative integer pricing value for "${label}".`,
      ),
    };
  }
  return { ok: true, value: BigInt(value) };
}

function assertPositiveSafeInt(
  value: unknown,
  label: string,
): { ok: true; value: bigint } | { ok: false; error: MediaContractError } {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return {
      ok: false,
      error: createMediaError(
        'media_unpriced',
        `Invalid positive integer pricing value for "${label}".`,
      ),
    };
  }
  return { ok: true, value: BigInt(value) };
}

function findMatchingSpecRate(
  rule: MediaPricingRule,
  spec: {
    size: string | null;
    quality: string | null;
    resolution: string | null;
    withAudio: boolean | null;
  },
  isVideo: boolean,
): MediaSpecRateEntry | null {
  const normSize = spec.size?.trim().toLowerCase() ?? null;
  const normQuality = spec.quality?.trim().toLowerCase() ?? null;
  const normRes = spec.resolution?.trim().toLowerCase() ?? null;

  let wildcardFallback: MediaSpecRateEntry | null = null;
  for (const entry of rule.specRates) {
    if (isVideo) {
      const eRes = entry.resolution?.trim().toLowerCase();
      const resMatches = eRes === '*' || (normRes !== null && eRes === normRes);
      if (!resMatches) continue;
      if (
        entry.withAudio !== undefined &&
        spec.withAudio !== null &&
        entry.withAudio !== spec.withAudio
      ) {
        continue;
      }
      if (eRes !== '*' && entry.withAudio === spec.withAudio) {
        return entry;
      }
      if (eRes !== '*' && entry.withAudio === undefined) {
        wildcardFallback = wildcardFallback ?? entry;
        continue;
      }
      if (eRes === '*') {
        wildcardFallback = wildcardFallback ?? entry;
      }
    } else {
      const eSize = entry.size?.trim().toLowerCase();
      const eQual = entry.quality?.trim().toLowerCase();
      const sizeExact = normSize !== null && eSize === normSize;
      const qualExact = normQuality !== null && eQual === normQuality;
      const sizeMatch = sizeExact || eSize === '*';
      const qualMatch = qualExact || eQual === '*';
      if (!sizeMatch || !qualMatch) continue;
      if (sizeExact && qualExact) return entry;
      wildcardFallback = wildcardFallback ?? entry;
    }
  }
  return wildcardFallback;
}

interface NativeAmountResult {
  nativeAmount: bigint;
  exactNumerator: bigint;
  denominator: bigint;
}

function computeNativeAmountForSpec(params: {
  rule: MediaPricingRule;
  isVideo: boolean;
  isEdit: boolean;
  spec: {
    size: string | null;
    quality: string | null;
    resolution: string | null;
    withAudio: boolean | null;
  };
  units: number;
  durationSec: number;
  inputTokens: number;
  outputTokens: number;
  roundingMode: CreditRoundingMode;
}):
  | { ok: true; amount: NativeAmountResult }
  | { ok: false; error: MediaContractError } {
  const { rule, isVideo, isEdit, spec, units, durationSec, roundingMode } =
    params;
  const safeUnits = BigInt(Math.max(0, Math.trunc(units)));
  const safeInput = BigInt(Math.max(0, Math.trunc(params.inputTokens)));
  const safeOutput = BigInt(Math.max(0, Math.trunc(params.outputTokens)));

  if (rule.meteringMode === 'token') {
    // If the profile declares specRates on a token model, still reject unpriced specs (e.g. 4K)
    if (rule.specRates.length > 0 && !findMatchingSpecRate(rule, spec, isVideo)) {
      return {
        ok: false,
        error: createMediaError(
          'media_unpriced',
          `No pricing entry matches requested specification (${spec.size ?? spec.resolution ?? 'unknown'} / ${spec.quality ?? 'default'}).`,
        ),
      };
    }
    if (!rule.tokenRates) {
      return {
        ok: false,
        error: createMediaError(
          'media_unpriced',
          'Token-metered media pricing rule is missing tokenRates.',
        ),
      };
    }
    const inRate = assertNonNegativeSafeInt(
      rule.tokenRates.inputPerMillionAmount,
      'tokenRates.inputPerMillionAmount',
    );
    if (!inRate.ok) return inRate;
    const outRate = assertNonNegativeSafeInt(
      rule.tokenRates.outputPerMillionAmount,
      'tokenRates.outputPerMillionAmount',
    );
    if (!outRate.ok) return outRate;
    const maxOutCheck = assertPositiveSafeInt(
      rule.tokenRates.maxOutputTokensPerUnit,
      'tokenRates.maxOutputTokensPerUnit',
    );
    if (!maxOutCheck.ok) return maxOutCheck;

    const num = safeInput * inRate.value + safeOutput * outRate.value;
    const div = divBigIntRounded(num, MICRO_SCALE, roundingMode);
    return {
      ok: true,
      amount: {
        nativeAmount: div.quotient,
        exactNumerator: num,
        denominator: MICRO_SCALE,
      },
    };
  }

  const entry = findMatchingSpecRate(rule, spec, isVideo);
  if (!entry) {
    return {
      ok: false,
      error: createMediaError(
        'media_unpriced',
        `Requested specification (${isVideo ? `${spec.resolution ?? ''}/audio=${String(spec.withAudio)}` : `${spec.size ?? ''}/${spec.quality ?? ''}`}) is not priced.`,
      ),
    };
  }

  const unitAmt = assertNonNegativeSafeInt(entry.unitAmount, 'entry.unitAmount');
  if (!unitAmt.ok) return unitAmt;
  const baseReqAmt = assertNonNegativeSafeInt(
    entry.baseRequestAmount ?? 0,
    'entry.baseRequestAmount',
  );
  if (!baseReqAmt.ok) return baseReqAmt;
  const audioAmt = assertNonNegativeSafeInt(
    entry.audioAddonAmount ?? 0,
    'entry.audioAddonAmount',
  );
  if (!audioAmt.ok) return audioAmt;
  const editAmt = assertNonNegativeSafeInt(
    entry.editAddonAmount ?? 0,
    'entry.editAddonAmount',
  );
  if (!editAmt.ok) return editAmt;

  if (rule.meteringMode === 'per_image') {
    const total = safeUnits * (unitAmt.value + (isEdit ? editAmt.value : 0n));
    return {
      ok: true,
      amount: {
        nativeAmount: total,
        exactNumerator: total * MICRO_SCALE,
        denominator: MICRO_SCALE,
      },
    };
  }

  if (rule.meteringMode === 'per_request') {
    const total =
      safeUnits === 0n ? 0n : unitAmt.value + (isEdit ? editAmt.value : 0n);
    return {
      ok: true,
      amount: {
        nativeAmount: total,
        exactNumerator: total * MICRO_SCALE,
        denominator: MICRO_SCALE,
      },
    };
  }

  if (rule.meteringMode === 'per_second') {
    if (safeUnits === 0n || durationSec <= 0) {
      return {
        ok: true,
        amount: { nativeAmount: 0n, exactNumerator: 0n, denominator: MICRO_SCALE },
      };
    }
    const minSec = Math.max(1, Math.trunc(rule.minBillableSec ?? 1));
    const billableSec = BigInt(Math.max(minSec, Math.trunc(durationSec)));
    const total =
      billableSec * unitAmt.value + (spec.withAudio ? audioAmt.value : 0n);
    return {
      ok: true,
      amount: {
        nativeAmount: total,
        exactNumerator: total * MICRO_SCALE,
        denominator: MICRO_SCALE,
      },
    };
  }

  // combo: explicit sum of flat request base + unit/second component + optional audio/edit + optional token component
  if (safeUnits === 0n) {
    return {
      ok: true,
      amount: { nativeAmount: 0n, exactNumerator: 0n, denominator: MICRO_SCALE },
    };
  }
  let baseTotal = baseReqAmt.value;
  if (isVideo) {
    const minSec = Math.max(1, Math.trunc(rule.minBillableSec ?? 1));
    const billableSec = BigInt(Math.max(minSec, Math.trunc(durationSec)));
    baseTotal +=
      billableSec * unitAmt.value + (spec.withAudio ? audioAmt.value : 0n);
  } else {
    baseTotal += safeUnits * (unitAmt.value + (isEdit ? editAmt.value : 0n));
  }

  let tokenNum = 0n;
  if (rule.tokenRates) {
    const inRate = assertNonNegativeSafeInt(
      rule.tokenRates.inputPerMillionAmount,
      'tokenRates.inputPerMillionAmount',
    );
    if (!inRate.ok) return inRate;
    const outRate = assertNonNegativeSafeInt(
      rule.tokenRates.outputPerMillionAmount,
      'tokenRates.outputPerMillionAmount',
    );
    if (!outRate.ok) return outRate;
    tokenNum = safeInput * inRate.value + safeOutput * outRate.value;
  }

  const combinedNum = baseTotal * MICRO_SCALE + tokenNum;
  const div = divBigIntRounded(combinedNum, MICRO_SCALE, roundingMode);
  return {
    ok: true,
    amount: {
      nativeAmount: div.quotient,
      exactNumerator: combinedNum,
      denominator: MICRO_SCALE,
    },
  };
}

function convertNativeToCredits(params: {
  rule: MediaPricingRule;
  nativeAmount: NativeAmountResult;
  saleCreditsPerCnyMicro: number;
  roundingMode: CreditRoundingMode;
}):
  | {
      ok: true;
      purchaseCostMicroCny: number | null;
      saleMicroCny: number | null;
      creditsMicro: number;
      exactNumerator: string;
      remainderUnits: number;
      tailDiffSubUnits: number;
    }
  | { ok: false; error: MediaContractError } {
  const { rule, nativeAmount, saleCreditsPerCnyMicro, roundingMode } = params;
  const rateCheck = assertPositiveSafeInt(
    saleCreditsPerCnyMicro,
    'saleCreditsPerCnyMicro',
  );
  if (!rateCheck.ok) return rateCheck;

  // 1. Independent selling price (mutually exclusive with saleMultiplier)
  if (rule.priceSource === 'independent_sale') {
    if (!rule.independentUnit) {
      return {
        ok: false,
        error: createMediaError(
          'media_unpriced',
          'independent_sale rule must specify independentUnit.',
        ),
      };
    }
    if (
      rule.saleMultiplierMicro !== undefined &&
      rule.saleMultiplierMicro !== 1_000_000
    ) {
      return {
        ok: false,
        error: createMediaError(
          'media_unpriced',
          'independent_sale rule must not combine with a non-1x saleMultiplierMicro (mutually exclusive).',
        ),
      };
    }

    if (rule.independentUnit === 'credits_micro') {
      const div = divBigIntRounded(
        nativeAmount.exactNumerator,
        nativeAmount.denominator,
        roundingMode,
      );
      if (div.quotient > MAX_SAFE_CREDITS_MICRO_BIG) {
        return {
          ok: false,
          error: createMediaError(
            'media_amount_overflow',
            `Quoted credits_micro (${div.quotient.toString()}) exceeds safe limit.`,
          ),
        };
      }
      return {
        ok: true,
        purchaseCostMicroCny: null,
        saleMicroCny: null,
        creditsMicro: Number(div.quotient),
        exactNumerator: nativeAmount.exactNumerator.toString(),
        remainderUnits: Number(div.remainder),
        tailDiffSubUnits: Number(div.tailDiff),
      };
    }

    // independentUnit === 'sale_micro_cny'
    const saleMicroBig = nativeAmount.nativeAmount;
    if (saleMicroBig > MAX_SAFE_MICRO_CNY_BIG) {
      return {
        ok: false,
        error: createMediaError(
          'media_amount_overflow',
          `Quoted sale micro-CNY (${saleMicroBig.toString()}) exceeds safe limit.`,
        ),
      };
    }
    const maxCreditsCheck = (saleMicroBig * rateCheck.value) / MICRO_SCALE + 1n;
    if (maxCreditsCheck > MAX_SAFE_CREDITS_MICRO_BIG) {
      return {
        ok: false,
        error: createMediaError(
          'media_amount_overflow',
          'Converted credit-micros exceeds safe limit.',
        ),
      };
    }
    const conv = cnyMicroToCreditsMicroWithTail(
      Number(saleMicroBig),
      saleCreditsPerCnyMicro,
      roundingMode,
    );
    return {
      ok: true,
      purchaseCostMicroCny: null,
      saleMicroCny: Number(saleMicroBig),
      creditsMicro: conv.creditsMicro,
      exactNumerator: conv.exactNumerator,
      remainderUnits: conv.remainderUnits,
      tailDiffSubUnits: conv.tailDiffSubUnits,
    };
  }

  // 2. Legacy perRequestCny (sale_micro_cny directly)
  if (rule.priceSource === 'legacy_per_request') {
    const saleMicroBig = nativeAmount.nativeAmount;
    if (saleMicroBig > MAX_SAFE_MICRO_CNY_BIG) {
      return {
        ok: false,
        error: createMediaError(
          'media_amount_overflow',
          `Legacy per-request micro-CNY (${saleMicroBig.toString()}) exceeds safe limit.`,
        ),
      };
    }
    const maxCreditsCheck = (saleMicroBig * rateCheck.value) / MICRO_SCALE + 1n;
    if (maxCreditsCheck > MAX_SAFE_CREDITS_MICRO_BIG) {
      return {
        ok: false,
        error: createMediaError(
          'media_amount_overflow',
          'Converted credit-micros exceeds safe limit.',
        ),
      };
    }
    const conv = cnyMicroToCreditsMicroWithTail(
      Number(saleMicroBig),
      saleCreditsPerCnyMicro,
      roundingMode,
    );
    return {
      ok: true,
      purchaseCostMicroCny: null,
      saleMicroCny: Number(saleMicroBig),
      creditsMicro: conv.creditsMicro,
      exactNumerator: conv.exactNumerator,
      remainderUnits: conv.remainderUnits,
      tailDiffSubUnits: conv.tailDiffSubUnits,
    };
  }

  // 3. Cost-plus-multiplier: purchaseCurrency -> micro-CNY -> apply saleMultiplier ONCE -> creditsMicro
  const fxCheck = assertPositiveSafeInt(
    rule.purchaseFxMicroCnyPerUnit ??
      (rule.purchaseCurrency === 'CNY' ? 1_000_000 : undefined),
    'purchaseFxMicroCnyPerUnit',
  );
  if (!fxCheck.ok) return fxCheck;

  const multCheck = assertPositiveSafeInt(
    rule.saleMultiplierMicro ?? 1_000_000,
    'saleMultiplierMicro',
  );
  if (!multCheck.ok) return multCheck;

  // Compute exact purchase cost in micro-CNY (avoid intermediate float loss)
  const purchaseExactNum = nativeAmount.exactNumerator * fxCheck.value;
  const purchaseDen = nativeAmount.denominator * MICRO_SCALE;
  const purchaseDiv = divBigIntRounded(
    purchaseExactNum,
    purchaseDen,
    roundingMode === 'ceil' ? 'ceil' : roundingMode,
  );
  if (purchaseDiv.quotient > MAX_SAFE_MICRO_CNY_BIG) {
    return {
      ok: false,
      error: createMediaError(
        'media_amount_overflow',
        `Purchase cost micro-CNY (${purchaseDiv.quotient.toString()}) exceeds safe limit.`,
      ),
    };
  }

  // Compute sale micro-CNY directly from exact numerator * fx * mult to prevent compound rounding drift
  const saleExactNum = purchaseExactNum * multCheck.value;
  const saleDen = purchaseDen * MICRO_SCALE;
  const saleDiv = divBigIntRounded(saleExactNum, saleDen, roundingMode);
  if (saleDiv.quotient > MAX_SAFE_MICRO_CNY_BIG) {
    return {
      ok: false,
      error: createMediaError(
        'media_amount_overflow',
        `Sale micro-CNY (${saleDiv.quotient.toString()}) exceeds safe limit.`,
      ),
    };
  }

  const maxCreditsCheck = (saleDiv.quotient * rateCheck.value) / MICRO_SCALE + 1n;
  if (maxCreditsCheck > MAX_SAFE_CREDITS_MICRO_BIG) {
    return {
      ok: false,
      error: createMediaError(
        'media_amount_overflow',
        'Converted credit-micros exceeds safe limit.',
      ),
    };
  }

  const conv = cnyMicroToCreditsMicroWithTail(
    Number(saleDiv.quotient),
    saleCreditsPerCnyMicro,
    roundingMode,
  );
  return {
    ok: true,
    purchaseCostMicroCny: Number(purchaseDiv.quotient),
    saleMicroCny: Number(saleDiv.quotient),
    creditsMicro: conv.creditsMicro,
    exactNumerator: conv.exactNumerator,
    remainderUnits: conv.remainderUnits,
    tailDiffSubUnits: conv.tailDiffSubUnits,
  };
}

function resolveEffectivePricingRule(
  profile: ChannelMediaProfile,
  resolvedSpec: MediaResolvedSpec,
): { ok: true; rule: MediaPricingRule } | { ok: false; error: MediaContractError } {
  if (profile.pricing.priceSource !== 'legacy_per_request') {
    return { ok: true, rule: profile.pricing };
  }
  const compat = profile.legacyPerRequestCompat;
  if (!compat || !compat.enabled) {
    return {
      ok: false,
      error: createMediaError(
        'media_unpriced',
        `Profile "${profile.id}" does not enable legacy perRequestCny compatibility.`,
      ),
    };
  }
  if (resolvedSpec.autoResolvedVia === 'bound_by_max') {
    return {
      ok: false,
      error: createMediaError(
        'auto_unbounded',
        'Legacy perRequestCny fallback cannot be used with unbounded auto specs.',
      ),
    };
  }
  const sizeLower = resolvedSpec.size?.trim().toLowerCase() ?? '';
  const qualLower = resolvedSpec.quality?.trim().toLowerCase() ?? '';
  const compatSizes = compat.compatibleSizes.map((s) => s.trim().toLowerCase());
  const compatQuals = compat.compatibleQualities.map((q) => q.trim().toLowerCase());
  if (!compatSizes.includes(sizeLower) || !compatQuals.includes(qualLower)) {
    return {
      ok: false,
      error: createMediaError(
        'media_unpriced',
        `Legacy perRequestCny on profile "${profile.id}" only applies to whitelisted fixed specs (${compatSizes.join(', ')} x ${compatQuals.join(', ')}), not "${sizeLower}/${qualLower}".`,
      ),
    };
  }
  if (
    !Number.isFinite(compat.perRequestCny) ||
    compat.perRequestCny <= 0 ||
    compat.perRequestCny > MAX_SAFE_MEDIA_MICRO_CNY / 1_000_000
  ) {
    return {
      ok: false,
      error: createMediaError(
        'media_unpriced',
        `Invalid legacy perRequestCny value on profile "${profile.id}".`,
      ),
    };
  }
  const perUnitMicroCny = Math.round(compat.perRequestCny * 1_000_000);
  return {
    ok: true,
    rule: {
      pricingVersion: profile.pricing.pricingVersion,
      priceSource: 'legacy_per_request',
      meteringMode: 'per_image',
      specRates: [
        {
          size: sizeLower,
          quality: qualLower,
          unitAmount: perUnitMicroCny,
        },
      ],
    },
  };
}

function quoteForConcreteSpec(params: {
  rule: MediaPricingRule;
  isVideo: boolean;
  isEdit: boolean;
  spec: {
    size: string | null;
    quality: string | null;
    resolution: string | null;
    withAudio: boolean | null;
  };
  units: number;
  durationSec: number;
  inputTokens: number;
  reserveOutputTokens: number;
  estimatedOutputTokens: number;
  saleCreditsPerCnyMicro: number;
  roundingMode: CreditRoundingMode;
}):
  | { ok: true; quote: MediaQuoteBreakdown }
  | { ok: false; error: MediaContractError } {
  const {
    rule,
    isVideo,
    isEdit,
    spec,
    units,
    durationSec,
    inputTokens,
    reserveOutputTokens,
    estimatedOutputTokens,
    saleCreditsPerCnyMicro,
    roundingMode,
  } = params;

  // 1. Reservation upper bound ALWAYS rounds up (`ceil`)
  const reserveNative = computeNativeAmountForSpec({
    rule,
    isVideo,
    isEdit,
    spec,
    units,
    durationSec,
    inputTokens,
    outputTokens: reserveOutputTokens,
    roundingMode: 'ceil',
  });
  if (!reserveNative.ok) return reserveNative;

  const reserveConverted = convertNativeToCredits({
    rule,
    nativeAmount: reserveNative.amount,
    saleCreditsPerCnyMicro,
    roundingMode: 'ceil',
  });
  if (!reserveConverted.ok) return reserveConverted;

  // 2. Estimated settlement under locked order roundingMode
  const settleNative = computeNativeAmountForSpec({
    rule,
    isVideo,
    isEdit,
    spec,
    units,
    durationSec,
    inputTokens,
    outputTokens: estimatedOutputTokens,
    roundingMode,
  });
  if (!settleNative.ok) return settleNative;

  const settleConverted = convertNativeToCredits({
    rule,
    nativeAmount: settleNative.amount,
    saleCreditsPerCnyMicro,
    roundingMode,
  });
  if (!settleConverted.ok) return settleConverted;

  // Guarantee reservation is never strictly below estimated settlement
  const reservedCreditsMicro = Math.max(
    reserveConverted.creditsMicro,
    settleConverted.creditsMicro,
  );

  return {
    ok: true,
    quote: {
      purchaseCostMicroCny: settleConverted.purchaseCostMicroCny,
      saleMicroCny: settleConverted.saleMicroCny,
      reservedCreditsMicro,
      estimatedSettledCreditsMicro: settleConverted.creditsMicro,
      exactNumerator: settleConverted.exactNumerator,
      remainderUnits: settleConverted.remainderUnits,
      tailDiffSubUnits: settleConverted.tailDiffSubUnits,
      roundingMode,
      tailAccount: 'platform_rounding',
    },
  };
}

/**
 * Computes a pure quote and immutable snapshot for a single eligible profile match.
 * Enforces strict unpriced-spec rejection and bounded `auto` expansion.
 */
export function quoteSingleEligibleProfile(params: {
  match: EligibleMediaProfileMatch;
  request: NormalizedMediaRequest;
  saleCreditsPerCny: number;
  roundingMode: CreditRoundingMode;
  now?: number;
}):
  | { ok: true; candidate: QuotedMediaCandidate }
  | { ok: false; error: MediaContractError } {
  const { match, request } = params;
  const { profile, resolvedSpec } = match;
  const roundingMode = normalizeCreditRoundingMode(params.roundingMode);
  const saleCreditsPerCnyMicro = creditsPerCnyToMicro(params.saleCreditsPerCny);
  const isVideo = request.operation === 'video_generate';
  const isEdit = request.operation === 'image_edit';

  const ruleRes = resolveEffectivePricingRule(profile, resolvedSpec);
  if (!ruleRes.ok) return ruleRes;
  const rule = ruleRes.rule;

  const maxOutPerUnit = rule.tokenRates?.maxOutputTokensPerUnit ?? 0;
  const reserveOutputTokens = request.n * maxOutPerUnit;
  const estimatedOutputTokens =
    request.estimatedOutputTokensPerUnit !== null
      ? Math.min(
          reserveOutputTokens || Number.MAX_SAFE_INTEGER,
          request.n * request.estimatedOutputTokensPerUnit,
        )
      : reserveOutputTokens;

  let finalQuote: MediaQuoteBreakdown;
  let effectiveResolvedSpec: MediaResolvedSpec = resolvedSpec;

  if (!isVideo && resolvedSpec.autoResolvedVia === 'bound_by_max') {
    const candidateSizes =
      resolvedSpec.size === 'auto'
        ? profile.allowedSizes.map((s) => s.trim().toLowerCase())
        : [resolvedSpec.size!];
    const candidateQualities =
      resolvedSpec.quality === 'auto'
        ? profile.allowedQualities.map((q) => q.trim().toLowerCase())
        : [resolvedSpec.quality!];

    let worstQuote: MediaQuoteBreakdown | null = null;
    let worstSize: string | null = null;
    let worstQuality: string | null = null;
    for (const sz of candidateSizes) {
      for (const qual of candidateQualities) {
        const qRes = quoteForConcreteSpec({
          rule,
          isVideo: false,
          isEdit,
          spec: { size: sz, quality: qual, resolution: null, withAudio: null },
          units: request.n,
          durationSec: 0,
          inputTokens: request.estimatedInputTokens,
          reserveOutputTokens,
          estimatedOutputTokens,
          saleCreditsPerCnyMicro,
          roundingMode,
        });
        if (!qRes.ok) {
          return {
            ok: false,
            error: createMediaError(
              'auto_unbounded',
              `Cannot bound "auto" on profile "${profile.id}": spec ${sz}/${qual} failed pricing (${qRes.error.message}).`,
            ),
          };
        }
        if (
          !worstQuote ||
          qRes.quote.reservedCreditsMicro > worstQuote.reservedCreditsMicro
        ) {
          worstQuote = qRes.quote;
          worstSize = sz;
          worstQuality = qual;
        }
      }
    }
    if (!worstQuote) {
      return {
        ok: false,
        error: createMediaError(
          'auto_unbounded',
          `Cannot bound "auto" on profile "${profile.id}": no allowed spec combinations.`,
        ),
      };
    }
    finalQuote = worstQuote;
    effectiveResolvedSpec = {
      ...resolvedSpec,
      boundedFallbackSize: worstSize,
      boundedFallbackQuality: worstQuality,
    };
  } else {
    const qRes = quoteForConcreteSpec({
      rule,
      isVideo,
      isEdit,
      spec: {
        size: resolvedSpec.size,
        quality: resolvedSpec.quality,
        resolution: resolvedSpec.resolution,
        withAudio: resolvedSpec.withAudio,
      },
      units: request.n,
      durationSec: resolvedSpec.durationSec ?? 0,
      inputTokens: request.estimatedInputTokens,
      reserveOutputTokens,
      estimatedOutputTokens,
      saleCreditsPerCnyMicro,
      roundingMode,
    });
    if (!qRes.ok) return qRes;
    finalQuote = qRes.quote;
  }

  const snapshot: MediaProfileSnapshot = {
    snapshotVersion: MEDIA_SNAPSHOT_VERSION,
    contractVersion: MEDIA_CONTRACT_VERSION,
    capturedAt: Math.trunc(params.now ?? Date.now()),
    channelId: profile.channelId,
    profileId: profile.id,
    profileVersion: profile.version,
    adapterId: profile.adapterId,
    operation: profile.operation,
    executionStrategy: match.executionStrategy,
    entryModel: profile.entryModel,
    upstreamModel: profile.upstreamModel,
    credentialGroup: profile.credentialGroup,
    partialDeliveryPolicy: profile.partialDeliveryPolicy,
    resolvedSpec: effectiveResolvedSpec,
    pricing: rule,
    saleCreditsPerCnyMicro,
    roundingMode,
    quote: finalQuote,
    authorizedMaxCreditsMicro: finalQuote.reservedCreditsMicro,
    maxResponseBytes: match.effectiveMaxResponseBytes,
  };

  return {
    ok: true,
    candidate: { match, quote: finalQuote, snapshot },
  };
}

/**
 * Pure end-to-end M1 quoting & failover authorization planner:
 * 1. Authorizes caller boundaries (single-merchant personal V1 scope, alias-resolved model, explicit video flag).
 * 2. Matches eligible channel media profiles.
 * 3. Quotes every eligible candidate with exact BigInt integer math.
 * 4. Enforces caller & operator ceilings (`max_credits_micro`).
 * 5. Enforces V1 No-Price-Increase Failover Guard: backups strictly costing
 *    more than the selected primary are excluded (`failover_price_increase_forbidden`).
 */
export function planMediaQuote(params: {
  request: NormalizedMediaRequest;
  caller: MediaCallerAuthContext;
  profiles: readonly ChannelMediaProfile[];
  pricingContext: MediaQuotePricingContext;
  enforceV1PersonalOnly?: boolean;
}): MediaQuotePlanResult {
  const auth = authorizeMediaCaller(params.caller, params.request, {
    enforceV1PersonalOnly: params.enforceV1PersonalOnly,
  });
  if (!auth.ok) {
    return { ok: false, error: auth.error, rejectedCandidates: [] };
  }

  const matchSummary = matchEligibleMediaProfiles(
    params.profiles,
    params.request,
    {
      enableNativeAsync: params.pricingContext.enableNativeAsync,
      requireVerified: params.pricingContext.requireVerified,
    },
  );
  const rejectedCandidates: RejectedQuotedCandidate[] = matchSummary.rejected.map(
    (r) => ({
      profileId: r.profileId,
      channelId: r.channelId,
      error: r.error,
    }),
  );

  if (matchSummary.eligible.length === 0) {
    return {
      ok: false,
      error:
        matchSummary.primaryError ??
        createMediaError(
          'no_eligible_channel',
          'No eligible media channel available.',
        ),
      rejectedCandidates,
    };
  }

  const quoted: QuotedMediaCandidate[] = [];
  let firstQuoteError: MediaContractError | null = null;
  for (const match of matchSummary.eligible) {
    const qRes = quoteSingleEligibleProfile({
      match,
      request: params.request,
      saleCreditsPerCny: params.pricingContext.saleCreditsPerCny,
      roundingMode: params.pricingContext.roundingMode,
      now: params.pricingContext.now,
    });
    if (qRes.ok) {
      quoted.push(qRes.candidate);
    } else {
      firstQuoteError = firstQuoteError ?? qRes.error;
      rejectedCandidates.push({
        profileId: match.profile.id,
        channelId: match.profile.channelId,
        error: qRes.error,
      });
    }
  }

  if (quoted.length === 0) {
    return {
      ok: false,
      error:
        firstQuoteError ??
        createMediaError('media_unpriced', 'No eligible candidate has valid pricing.'),
      rejectedCandidates,
    };
  }

  // Apply explicit authorization ceilings (caller max_credits_micro & operator ceiling)
  const ceilingValues: number[] = [];
  if (params.request.maxCreditsMicro !== null) {
    ceilingValues.push(params.request.maxCreditsMicro);
  }
  if (
    params.pricingContext.operatorMaxCreditsMicro !== undefined &&
    params.pricingContext.operatorMaxCreditsMicro !== null
  ) {
    ceilingValues.push(params.pricingContext.operatorMaxCreditsMicro);
  }
  const effectiveCeiling =
    ceilingValues.length > 0 ? Math.min(...ceilingValues) : null;

  const withinCeiling: QuotedMediaCandidate[] = [];
  let ceilingError: MediaContractError | null = null;

  for (const cand of quoted) {
    if (
      effectiveCeiling !== null &&
      cand.quote.reservedCreditsMicro > effectiveCeiling
    ) {
      const err = createMediaError(
        'max_credits_exceeded',
        `Quoted reservation (${cand.quote.reservedCreditsMicro}) exceeds authorized ceiling (${effectiveCeiling}).`,
        {
          reservedCreditsMicro: cand.quote.reservedCreditsMicro,
          authorizedCeilingCreditsMicro: effectiveCeiling,
        },
      );
      ceilingError = ceilingError ?? err;
      rejectedCandidates.push({
        profileId: cand.match.profile.id,
        channelId: cand.match.profile.channelId,
        error: err,
      });
      continue;
    }
    if (
      params.pricingContext.availableCreditsMicro !== undefined &&
      params.pricingContext.availableCreditsMicro !== null &&
      cand.quote.reservedCreditsMicro > params.pricingContext.availableCreditsMicro
    ) {
      const err = createMediaError(
        'max_credits_exceeded',
        `Quoted reservation (${cand.quote.reservedCreditsMicro}) exceeds available credits (${params.pricingContext.availableCreditsMicro}).`,
        {
          reservedCreditsMicro: cand.quote.reservedCreditsMicro,
          availableCreditsMicro: params.pricingContext.availableCreditsMicro,
        },
      );
      ceilingError = ceilingError ?? err;
      rejectedCandidates.push({
        profileId: cand.match.profile.id,
        channelId: cand.match.profile.channelId,
        error: err,
      });
      continue;
    }
    withinCeiling.push(cand);
  }

  if (withinCeiling.length === 0) {
    return {
      ok: false,
      error:
        ceilingError ??
        createMediaError(
          'max_credits_exceeded',
          'All quoted candidates exceed authorized credit limits.',
        ),
      rejectedCandidates,
    };
  }

  const primary = withinCeiling[0]!;
  const backups: QuotedMediaCandidate[] = [];
  const excludedBackups: RejectedQuotedCandidate[] = [];

  // V1 Failover Rule: backup candidates MUST NOT cost more than primary (no price-increasing failover)
  for (const backup of withinCeiling.slice(1)) {
    if (backup.quote.reservedCreditsMicro > primary.quote.reservedCreditsMicro) {
      excludedBackups.push({
        profileId: backup.match.profile.id,
        channelId: backup.match.profile.channelId,
        error: createMediaError(
          'failover_price_increase_forbidden',
          `Backup profile "${backup.match.profile.id}" (${backup.quote.reservedCreditsMicro}) exceeds primary reservation (${primary.quote.reservedCreditsMicro}); V1 forbids price-increasing failover.`,
          {
            primaryCreditsMicro: primary.quote.reservedCreditsMicro,
            backupCreditsMicro: backup.quote.reservedCreditsMicro,
          },
        ),
      });
      continue;
    }
    backups.push(backup);
  }

  return {
    ok: true,
    primary,
    backups,
    excludedBackups,
    rejectedCandidates,
    reservedCreditsMicro: primary.quote.reservedCreditsMicro,
    authorizedMaxCreditsMicro: primary.snapshot.authorizedMaxCreditsMicro,
  };
}

/**
 * Deterministically re-calculates settlement strictly from an immutable
 * `MediaProfileSnapshot` (completely immune to later live price edits).
 * Enforces:
 * - Delivered units capped at requested `n`
 * - Zero delivered units => 0 charge, full release
 * - Over-auth excess isolated in `overAuthDeltaCreditsMicro` (never breaches user authorization)
 * - Invariant: `reserved === userCharged + released`
 */
export function settleQuoteFromSnapshot(
  snapshot: MediaProfileSnapshot,
  observed: MediaObservedUsage,
):
  | MediaSnapshotSettlementResult
  | { ok: false; error: MediaContractError } {
  const isVideo = snapshot.operation === 'video_generate';
  const isEdit = snapshot.operation === 'image_edit';
  const requestedUnits = Math.max(1, Math.trunc(snapshot.resolvedSpec.n));
  const rawDeliveredUnits =
    observed.deliveredUnits !== undefined
      ? Math.max(0, Math.trunc(observed.deliveredUnits))
      : requestedUnits;
  const deliveredUnits = Math.min(requestedUnits, rawDeliveredUnits);

  const reserved = snapshot.quote.reservedCreditsMicro;

  if (
    deliveredUnits === 0 ||
    (snapshot.partialDeliveryPolicy === 'all_or_nothing' &&
      deliveredUnits < requestedUnits)
  ) {
    return {
      ok: true,
      deliveredUnits: 0,
      deliveredDurationSec: isVideo ? 0 : null,
      rawSettledCreditsMicro: 0,
      userChargedCreditsMicro: 0,
      releasedCreditsMicro: reserved,
      overAuthDeltaCreditsMicro: 0,
      purchaseCostMicroCny: 0,
      saleMicroCny: 0,
      exactNumerator: '0',
      remainderUnits: 0,
      tailDiffSubUnits: 0,
      roundingMode: snapshot.roundingMode,
      tailAccount: 'platform_rounding',
    };
  }

  const effectiveSize =
    observed.actualSize?.trim().toLowerCase() ??
    (snapshot.resolvedSpec.size === 'auto'
      ? (snapshot.resolvedSpec.boundedFallbackSize ?? null)
      : snapshot.resolvedSpec.size);
  const effectiveQuality =
    observed.actualQuality?.trim().toLowerCase() ??
    (snapshot.resolvedSpec.quality === 'auto'
      ? (snapshot.resolvedSpec.boundedFallbackQuality ?? null)
      : snapshot.resolvedSpec.quality);
  const effectiveResolution =
    observed.actualResolution?.trim().toLowerCase() ??
    snapshot.resolvedSpec.resolution;
  const effectiveWithAudio =
    observed.withAudio ?? snapshot.resolvedSpec.withAudio;
  const effectiveDurationSec = isVideo
    ? Math.max(
        0,
        Math.trunc(
          observed.deliveredDurationSec ??
            snapshot.resolvedSpec.durationSec ??
            0,
        ),
      )
    : 0;

  const nativeRes = computeNativeAmountForSpec({
    rule: snapshot.pricing,
    isVideo,
    isEdit,
    spec: {
      size: effectiveSize,
      quality: effectiveQuality,
      resolution: effectiveResolution,
      withAudio: effectiveWithAudio,
    },
    units: deliveredUnits,
    durationSec: effectiveDurationSec,
    inputTokens: observed.inputTokens ?? 0,
    outputTokens: observed.outputTokens ?? 0,
    roundingMode: snapshot.roundingMode,
  });
  if (!nativeRes.ok) return nativeRes;

  const converted = convertNativeToCredits({
    rule: snapshot.pricing,
    nativeAmount: nativeRes.amount,
    saleCreditsPerCnyMicro: snapshot.saleCreditsPerCnyMicro,
    roundingMode: snapshot.roundingMode,
  });
  if (!converted.ok) return converted;

  const rawSettled = converted.creditsMicro;
  const cap = Math.min(reserved, snapshot.authorizedMaxCreditsMicro);
  const userCharged = Math.min(rawSettled, cap);
  const released = Math.max(0, reserved - userCharged);
  const overAuthDelta = Math.max(0, rawSettled - cap);

  return {
    ok: true,
    deliveredUnits,
    deliveredDurationSec: isVideo ? effectiveDurationSec : null,
    rawSettledCreditsMicro: rawSettled,
    userChargedCreditsMicro: userCharged,
    releasedCreditsMicro: released,
    overAuthDeltaCreditsMicro: overAuthDelta,
    purchaseCostMicroCny: converted.purchaseCostMicroCny,
    saleMicroCny: converted.saleMicroCny,
    exactNumerator: converted.exactNumerator,
    remainderUnits: converted.remainderUnits,
    tailDiffSubUnits: converted.tailDiffSubUnits,
    roundingMode: snapshot.roundingMode,
    tailAccount: 'platform_rounding',
  };
}
