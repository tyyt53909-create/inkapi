export type BillingAccountType =
  | 'wallet'
  | 'org_wallet'
  | 'api_key'
  | 'merchant'
  | 'platform';

export type BillingEntryKind =
  | 'usage_charge'
  | 'merchant_earning'
  | 'platform_commission'
  | 'platform_adjust';

export interface BillingChainHopInput {
  merchantId: string;
  ownerWalletId: string | null;
  multiplier: number;
  commissionRate: number | null;
}

export interface BillingChainInput {
  baseCny: number;
  hops: readonly BillingChainHopInput[];
  keyMultiplier: number;
  defaultCommissionRate: number;
}

export interface BillingChainHopResult {
  merchantId: string;
  grossCny: number;
  costCny: number;
  merchantEarningCny: number;
  platformCommissionCny: number;
}

export interface BillingLedgerEntry {
  accountType: BillingAccountType;
  accountId: string;
  kind: BillingEntryKind;
  amountCny: number;
  merchantId: string | null;
  hop: number;
}

export interface BillingChainResult {
  userChargeCny: number;
  hops: BillingChainHopResult[];
  platformAdjustCny: number;
  entries: BillingLedgerEntry[];
}

export interface BillingPayer {
  accountType: 'wallet' | 'org_wallet' | 'api_key';
  accountId: string;
}

export const MIN_MULTIPLIER = 0.01;
export const MAX_MULTIPLIER = 100;
export const MAX_COMPOUND_CHAIN_MULTIPLIER = 1000;
export const PLATFORM_ACCOUNT_ID = 'platform';

const MICRO_SCALE = 1_000_000;
// Cap at 1e15 micro-CNY (1e9 CNY) so (micro / 1e6) * 1e6 round-trips without 1-ULP float64 drift.
export const MAX_SAFE_MICRO_CNY = 1_000_000_000_000_000;

export function roundMicroCny(val: number): number {
  const rounded = Math.round(val * MICRO_SCALE) / MICRO_SCALE;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

function toMicro(val: number): number {
  return normalizeZero(Math.round(val * MICRO_SCALE));
}

function isWithinSafeMicroRange(micro: number): boolean {
  return Number.isSafeInteger(micro) && Math.abs(micro) <= MAX_SAFE_MICRO_CNY;
}

function fromMicro(micro: number): number {
  return micro === 0 ? 0 : micro / MICRO_SCALE;
}

function clampRate(rate: number): number {
  if (rate <= 0) return 0;
  if (rate >= 1) return 1;
  return rate;
}

function assertFiniteNumber(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid ${label}: must be a finite number`);
  }
}

export function computeBillingChain(input: BillingChainInput): BillingChainResult {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid billing chain input');
  }

  assertFiniteNumber(input.baseCny, 'baseCny');
  if (input.baseCny < 0) {
    throw new Error('Invalid baseCny: must be non-negative');
  }

  assertFiniteNumber(input.keyMultiplier, 'keyMultiplier');
  if (
    input.keyMultiplier > 0 &&
    (input.keyMultiplier < MIN_MULTIPLIER || input.keyMultiplier > MAX_MULTIPLIER)
  ) {
    throw new Error(
      `Invalid keyMultiplier: positive value must be within [${MIN_MULTIPLIER}, ${MAX_MULTIPLIER}]`,
    );
  }

  assertFiniteNumber(input.defaultCommissionRate, 'defaultCommissionRate');

  if (!Array.isArray(input.hops) || input.hops.length === 0) {
    throw new Error('Invalid hops: must be a non-empty array');
  }

  const hopCount = input.hops.length;
  for (let i = 0; i < hopCount; i++) {
    const hop = input.hops[i];
    if (!hop || typeof hop !== 'object') {
      throw new Error(`Invalid hop at index ${i}`);
    }
    if (typeof hop.merchantId !== 'string' || hop.merchantId.trim().length === 0) {
      throw new Error(`Invalid merchantId at hop ${i}: must be a non-empty string`);
    }
    if (
      hop.ownerWalletId !== null &&
      hop.ownerWalletId !== undefined &&
      typeof hop.ownerWalletId !== 'string'
    ) {
      throw new Error(`Invalid ownerWalletId at hop ${i}: must be a string or null`);
    }
    assertFiniteNumber(hop.multiplier, `hops[${i}].multiplier`);
    if (hop.multiplier < MIN_MULTIPLIER || hop.multiplier > MAX_MULTIPLIER) {
      throw new Error(
        `Invalid hops[${i}].multiplier: must be within [${MIN_MULTIPLIER}, ${MAX_MULTIPLIER}]`,
      );
    }
    if (hop.commissionRate !== null && hop.commissionRate !== undefined) {
      assertFiniteNumber(hop.commissionRate, `hops[${i}].commissionRate`);
    }
  }

  // Compound gross prices upstream -> downstream (hops[last] -> hops[0])
  const rawGross = new Array<number>(hopCount);
  const grossMicro = new Array<number>(hopCount);
  for (let i = hopCount - 1; i >= 0; i--) {
    const upstream = i === hopCount - 1 ? input.baseCny : rawGross[i + 1];
    const gross = upstream * input.hops[i].multiplier;
    const micro = toMicro(gross);
    if (!Number.isFinite(gross) || !isWithinSafeMicroRange(micro)) {
      throw new Error(`Billing chain overflow at hop ${i}`);
    }
    rawGross[i] = gross;
    grossMicro[i] = micro;
  }

  const rawUserCharge =
    input.keyMultiplier <= 0 ? 0 : rawGross[0] * input.keyMultiplier;
  const userChargeMicro = toMicro(rawUserCharge);
  if (!Number.isFinite(rawUserCharge) || !isWithinSafeMicroRange(userChargeMicro)) {
    throw new Error('Billing chain overflow computing userCharge');
  }

  const hopResults = new Array<BillingChainHopResult>(hopCount);
  const entries: BillingLedgerEntry[] = [
    {
      accountType: 'wallet',
      accountId: '',
      kind: 'usage_charge',
      amountCny: fromMicro(-userChargeMicro),
      merchantId: null,
      hop: 0,
    },
  ];

  let distributedMicro = 0;

  for (let i = 0; i < hopCount; i++) {
    const hop = input.hops[i];
    const costMicro = i === hopCount - 1 ? 0 : grossMicro[i + 1];
    const marginMicro = grossMicro[i] - costMicro;
    const rate = clampRate(hop.commissionRate ?? input.defaultCommissionRate);

    const merchantEarningMicro = normalizeZero(Math.round(marginMicro * (1 - rate)));
    const platformCommissionMicro = marginMicro - merchantEarningMicro;

    distributedMicro += merchantEarningMicro + platformCommissionMicro;

    const hopResult: BillingChainHopResult = {
      merchantId: hop.merchantId,
      grossCny: fromMicro(grossMicro[i]),
      costCny: fromMicro(costMicro),
      merchantEarningCny: fromMicro(merchantEarningMicro),
      platformCommissionCny: fromMicro(platformCommissionMicro),
    };
    hopResults[i] = hopResult;

    if (merchantEarningMicro !== 0) {
      const hasOwnerWallet =
        typeof hop.ownerWalletId === 'string' && hop.ownerWalletId.trim().length > 0;
      entries.push({
        accountType: hasOwnerWallet ? 'wallet' : 'merchant',
        accountId: hasOwnerWallet ? hop.ownerWalletId! : hop.merchantId,
        kind: 'merchant_earning',
        amountCny: hopResult.merchantEarningCny,
        merchantId: hop.merchantId,
        hop: i,
      });
    }

    if (platformCommissionMicro !== 0) {
      entries.push({
        accountType: 'platform',
        accountId: PLATFORM_ACCOUNT_ID,
        kind: 'platform_commission',
        amountCny: hopResult.platformCommissionCny,
        merchantId: hop.merchantId,
        hop: i,
      });
    }
  }

  // Derive platformAdjust by subtraction in integer micro-CNY so:
  // userCharge === sum(merchantEarning) + sum(platformCommission) + platformAdjust
  // and sum(entries) === 0 hold identically at 6-decimal precision.
  const platformAdjustMicro = userChargeMicro - distributedMicro;
  const platformAdjustCny = fromMicro(platformAdjustMicro);

  if (platformAdjustMicro !== 0) {
    entries.push({
      accountType: 'platform',
      accountId: PLATFORM_ACCOUNT_ID,
      kind: 'platform_adjust',
      amountCny: platformAdjustCny,
      merchantId: null,
      hop: 0,
    });
  }

  return {
    userChargeCny: fromMicro(userChargeMicro),
    hops: hopResults,
    platformAdjustCny,
    entries,
  };
}

export function withPayer(
  result: BillingChainResult,
  payer: BillingPayer,
): BillingChainResult {
  if (
    !result ||
    typeof result !== 'object' ||
    !Array.isArray(result.hops) ||
    !Array.isArray(result.entries)
  ) {
    throw new Error('Invalid billing chain result');
  }
  if (!payer || typeof payer !== 'object') {
    throw new Error('Invalid payer');
  }
  if (
    payer.accountType !== 'wallet' &&
    payer.accountType !== 'org_wallet' &&
    payer.accountType !== 'api_key'
  ) {
    throw new Error(
      "Invalid payer accountType: must be 'wallet', 'org_wallet', or 'api_key'",
    );
  }
  if (typeof payer.accountId !== 'string' || payer.accountId.trim().length === 0) {
    throw new Error('Invalid payer accountId: must be a non-empty string');
  }

  let foundUsageCharge = false;
  const entries = result.entries.map((entry) => {
    if (entry.kind === 'usage_charge') {
      foundUsageCharge = true;
      return {
        ...entry,
        accountType: payer.accountType,
        accountId: payer.accountId,
      };
    }
    return { ...entry };
  });

  if (!foundUsageCharge) {
    throw new Error('Invalid billing chain result: missing usage_charge entry');
  }

  return {
    ...result,
    hops: result.hops.map((hop) => ({ ...hop })),
    entries,
  };
}
