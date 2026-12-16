import { describe, expect, it } from 'vitest';
import {
  MAX_SAFE_MICRO_CNY,
  computeBillingChain,
  roundMicroCny,
  withPayer,
  type BillingChainHopInput,
  type BillingChainResult,
} from '../server/core/billing-chain.js';
import { computeSampleCost } from '../server/core/pricing.js';

function toMicro(val: number): number {
  return Math.round(val * 1_000_000);
}

function assertBillingInvariants(res: BillingChainResult): void {
  expect(roundMicroCny(res.userChargeCny)).toBe(res.userChargeCny);
  expect(Object.is(res.userChargeCny, -0)).toBe(false);
  expect(roundMicroCny(res.platformAdjustCny)).toBe(res.platformAdjustCny);
  expect(Object.is(res.platformAdjustCny, -0)).toBe(false);

  let sumHopDistributedMicro = 0;
  for (let i = 0; i < res.hops.length; i++) {
    const h = res.hops[i];
    expect(roundMicroCny(h.grossCny)).toBe(h.grossCny);
    expect(roundMicroCny(h.costCny)).toBe(h.costCny);
    expect(roundMicroCny(h.merchantEarningCny)).toBe(h.merchantEarningCny);
    expect(roundMicroCny(h.platformCommissionCny)).toBe(h.platformCommissionCny);

    const expectedCostMicro =
      i === res.hops.length - 1 ? 0 : toMicro(res.hops[i + 1].grossCny);
    expect(toMicro(h.costCny)).toBe(expectedCostMicro);
    expect(toMicro(h.merchantEarningCny) + toMicro(h.platformCommissionCny)).toBe(
      toMicro(h.grossCny) - toMicro(h.costCny),
    );
    sumHopDistributedMicro +=
      toMicro(h.merchantEarningCny) + toMicro(h.platformCommissionCny);
  }

  expect(sumHopDistributedMicro + toMicro(res.platformAdjustCny)).toBe(
    toMicro(res.userChargeCny),
  );
  expect(toMicro(res.platformAdjustCny)).toBe(
    toMicro(res.userChargeCny) - toMicro(res.hops[0].grossCny),
  );

  const entriesMicroSum = res.entries.reduce(
    (acc, entry) => acc + toMicro(entry.amountCny),
    0,
  );
  expect(entriesMicroSum).toBe(0);
  expect(
    roundMicroCny(res.entries.reduce((acc, entry) => acc + entry.amountCny, 0)),
  ).toBe(0);

  for (const entry of res.entries) {
    expect(roundMicroCny(entry.amountCny)).toBe(entry.amountCny);
    expect(Object.is(entry.amountCny, -0)).toBe(false);
    if (entry.kind !== 'usage_charge') {
      expect(entry.amountCny).not.toBe(0);
    }
  }
  expect(res.entries.filter((e) => e.kind === 'usage_charge')).toHaveLength(1);
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('v0.8.0 billing-chain (N-hop three-party split)', () => {
  it('1 hop with default rate 0: merchant gets everything and matches base * multiplier * keyMultiplier', () => {
    const baseCny = 1.234567;
    const multiplier = 1.25;
    const keyMultiplier = 1;

    const result = computeBillingChain({
      baseCny,
      hops: [
        {
          merchantId: 'mch_platform',
          ownerWalletId: 'mem_admin',
          multiplier,
          commissionRate: null,
        },
      ],
      keyMultiplier,
      defaultCommissionRate: 0,
    });

    const expectedCharge = roundMicroCny(baseCny * multiplier * keyMultiplier);
    expect(result.userChargeCny).toBe(expectedCharge);
    expect(result.platformAdjustCny).toBe(0);
    expect(result.hops).toEqual([
      {
        merchantId: 'mch_platform',
        grossCny: expectedCharge,
        costCny: 0,
        merchantEarningCny: expectedCharge,
        platformCommissionCny: 0,
      },
    ]);

    expect(result.entries).toEqual([
      {
        accountType: 'wallet',
        accountId: '',
        kind: 'usage_charge',
        amountCny: -expectedCharge,
        merchantId: null,
        hop: 0,
      },
      {
        accountType: 'wallet',
        accountId: 'mem_admin',
        kind: 'merchant_earning',
        amountCny: expectedCharge,
        merchantId: 'mch_platform',
        hop: 0,
      },
    ]);

    const entriesMicroSum = result.entries.reduce(
      (sum, entry) => sum + toMicro(entry.amountCny),
      0,
    );
    expect(entriesMicroSum).toBe(0);
  });

  it('1 hop with multiplier 1 and computeSampleCost matches v0.7.2 cost_cny down to 1 micro-CNY', () => {
    const sample = computeSampleCost({
      createdAt: Date.UTC(2026, 11, 5, 6, 0, 0), // 14:00 Beijing (peak)
      inputTokens: 12_345,
      cacheReadTokens: 2_345,
      outputTokens: 3_456,
      tier: 2,
      requestModel: 'deepseek-flash',
    });
    const baseCny = sample.estimatedPaygCostCny + sample.monthlySavedCny;
    const keyMultiplier = 1.35;

    const result = computeBillingChain({
      baseCny,
      hops: [
        {
          merchantId: 'mch_platform',
          ownerWalletId: 'mem_admin',
          multiplier: 1,
          commissionRate: null,
        },
      ],
      keyMultiplier,
      defaultCommissionRate: 0,
    });

    expect(result.userChargeCny).toBe(roundMicroCny(baseCny * keyMultiplier));
    expect(result.hops[0].merchantEarningCny).toBe(roundMicroCny(baseCny));
    expect(result.hops[0].platformCommissionCny).toBe(0);
    expect(toMicro(result.userChargeCny)).toBe(
      toMicro(result.hops[0].merchantEarningCny) + toMicro(result.platformAdjustCny),
    );
  });

  it('1 hop with commission rate 0.1 splits earning and platform commission cleanly', () => {
    const result = computeBillingChain({
      baseCny: 10,
      hops: [
        {
          merchantId: 'mch_alpha',
          ownerWalletId: 'mem_alpha',
          multiplier: 1.2,
          commissionRate: 0.1,
        },
      ],
      keyMultiplier: 1,
      defaultCommissionRate: 0.25, // overridden by hop.commissionRate
    });

    expect(result.userChargeCny).toBe(12);
    expect(result.platformAdjustCny).toBe(0);
    expect(result.hops).toEqual([
      {
        merchantId: 'mch_alpha',
        grossCny: 12,
        costCny: 0,
        merchantEarningCny: 10.8,
        platformCommissionCny: 1.2,
      },
    ]);

    expect(result.entries).toEqual([
      {
        accountType: 'wallet',
        accountId: '',
        kind: 'usage_charge',
        amountCny: -12,
        merchantId: null,
        hop: 0,
      },
      {
        accountType: 'wallet',
        accountId: 'mem_alpha',
        kind: 'merchant_earning',
        amountCny: 10.8,
        merchantId: 'mch_alpha',
        hop: 0,
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_commission',
        amountCny: 1.2,
        merchantId: 'mch_alpha',
        hop: 0,
      },
    ]);
  });

  it('falls back to merchant account when ownerWalletId is null, empty, or whitespace', () => {
    for (const ownerWalletId of [null, '', '   ']) {
      const result = computeBillingChain({
        baseCny: 5,
        hops: [
          {
            merchantId: 'mch_no_wallet',
            ownerWalletId,
            multiplier: 1,
            commissionRate: null,
          },
        ],
        keyMultiplier: 1,
        defaultCommissionRate: 0.1,
      });

      const earningEntry = result.entries.find((e) => e.kind === 'merchant_earning');
      expect(earningEntry).toEqual({
        accountType: 'merchant',
        accountId: 'mch_no_wallet',
        kind: 'merchant_earning',
        amountCny: 4.5,
        merchantId: 'mch_no_wallet',
        hop: 0,
      });
      assertBillingInvariants(result);
    }
  });

  it('keyMultiplier 0.8 (operator discount): merchant keeps full share, platformAdjust is negative (D11)', () => {
    const result = computeBillingChain({
      baseCny: 10,
      hops: [
        {
          merchantId: 'mch_a',
          ownerWalletId: 'mem_a',
          multiplier: 1,
          commissionRate: 0.1,
        },
      ],
      keyMultiplier: 0.8,
      defaultCommissionRate: 0,
    });

    expect(result.userChargeCny).toBe(8);
    expect(result.hops[0].grossCny).toBe(10);
    expect(result.hops[0].merchantEarningCny).toBe(9);
    expect(result.hops[0].platformCommissionCny).toBe(1);
    expect(result.platformAdjustCny).toBe(-2);

    expect(result.entries).toEqual([
      {
        accountType: 'wallet',
        accountId: '',
        kind: 'usage_charge',
        amountCny: -8,
        merchantId: null,
        hop: 0,
      },
      {
        accountType: 'wallet',
        accountId: 'mem_a',
        kind: 'merchant_earning',
        amountCny: 9,
        merchantId: 'mch_a',
        hop: 0,
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_commission',
        amountCny: 1,
        merchantId: 'mch_a',
        hop: 0,
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_adjust',
        amountCny: -2,
        merchantId: null,
        hop: 0,
      },
    ]);

    expect(result.entries.reduce((s, e) => s + toMicro(e.amountCny), 0)).toBe(0);
  });

  it('keyMultiplier 1.5 (operator markup): platformAdjust is positive', () => {
    const result = computeBillingChain({
      baseCny: 10,
      hops: [
        {
          merchantId: 'mch_a',
          ownerWalletId: 'mem_a',
          multiplier: 1,
          commissionRate: 0.1,
        },
      ],
      keyMultiplier: 1.5,
      defaultCommissionRate: 0,
    });

    expect(result.userChargeCny).toBe(15);
    expect(result.hops[0].merchantEarningCny).toBe(9);
    expect(result.hops[0].platformCommissionCny).toBe(1);
    expect(result.platformAdjustCny).toBe(5);

    const adjustEntry = result.entries.find((e) => e.kind === 'platform_adjust');
    expect(adjustEntry).toEqual({
      accountType: 'platform',
      accountId: 'platform',
      kind: 'platform_adjust',
      amountCny: 5,
      merchantId: null,
      hop: 0,
    });
    expect(result.entries.reduce((s, e) => s + toMicro(e.amountCny), 0)).toBe(0);
  });

  it('keyMultiplier <= 0 makes request free for user while platform absorbs full gross_0', () => {
    for (const keyMultiplier of [0, -0.5]) {
      const result = computeBillingChain({
        baseCny: 10,
        hops: [
          {
            merchantId: 'mch_a',
            ownerWalletId: 'mem_a',
            multiplier: 1.2,
            commissionRate: 0.1,
          },
        ],
        keyMultiplier,
        defaultCommissionRate: 0,
      });

      expect(result.userChargeCny).toBe(0);
      expect(result.hops[0].grossCny).toBe(12);
      expect(result.hops[0].merchantEarningCny).toBe(10.8);
      expect(result.hops[0].platformCommissionCny).toBe(1.2);
      expect(result.platformAdjustCny).toBe(-12);

      const chargeEntry = result.entries.find((e) => e.kind === 'usage_charge');
      expect(chargeEntry).toBeDefined();
      expect(chargeEntry!.amountCny).toBe(0);
      expect(Object.is(chargeEntry!.amountCny, -0)).toBe(false);
      expect(result.entries.reduce((s, e) => s + toMicro(e.amountCny), 0)).toBe(0);
    }
  });

  it('3-hop resale chain with different multipliers, commission rates, and wallet fallbacks', () => {
    // hops[2] (origin): 10 * 1.5 = 15, cost 0, margin 15, rate 0.20 -> earn 12, comm 3
    // hops[1] (reseller A): 15 * 1.2 = 18, cost 15, margin 3, rate null (default 0.10) -> earn 2.7, comm 0.3
    // hops[0] (reseller B -> user): 18 * 1.25 = 22.5, cost 18, margin 4.5, rate 0.05 -> earn 4.275, comm 0.225
    // userCharge (keyMultiplier 0.9): 22.5 * 0.9 = 20.25 -> platformAdjust = -2.25
    const result = computeBillingChain({
      baseCny: 10,
      hops: [
        {
          merchantId: 'mch_retailer',
          ownerWalletId: 'mem_retailer',
          multiplier: 1.25,
          commissionRate: 0.05,
        },
        {
          merchantId: 'mch_reseller',
          ownerWalletId: null,
          multiplier: 1.2,
          commissionRate: null,
        },
        {
          merchantId: 'mch_origin',
          ownerWalletId: 'mem_origin',
          multiplier: 1.5,
          commissionRate: 0.2,
        },
      ],
      keyMultiplier: 0.9,
      defaultCommissionRate: 0.1,
    });

    expect(result.userChargeCny).toBe(20.25);
    expect(result.platformAdjustCny).toBe(-2.25);
    expect(result.hops).toEqual([
      {
        merchantId: 'mch_retailer',
        grossCny: 22.5,
        costCny: 18,
        merchantEarningCny: 4.275,
        platformCommissionCny: 0.225,
      },
      {
        merchantId: 'mch_reseller',
        grossCny: 18,
        costCny: 15,
        merchantEarningCny: 2.7,
        platformCommissionCny: 0.3,
      },
      {
        merchantId: 'mch_origin',
        grossCny: 15,
        costCny: 0,
        merchantEarningCny: 12,
        platformCommissionCny: 3,
      },
    ]);

    expect(result.entries).toEqual([
      {
        accountType: 'wallet',
        accountId: '',
        kind: 'usage_charge',
        amountCny: -20.25,
        merchantId: null,
        hop: 0,
      },
      {
        accountType: 'wallet',
        accountId: 'mem_retailer',
        kind: 'merchant_earning',
        amountCny: 4.275,
        merchantId: 'mch_retailer',
        hop: 0,
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_commission',
        amountCny: 0.225,
        merchantId: 'mch_retailer',
        hop: 0,
      },
      {
        accountType: 'merchant',
        accountId: 'mch_reseller',
        kind: 'merchant_earning',
        amountCny: 2.7,
        merchantId: 'mch_reseller',
        hop: 1,
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_commission',
        amountCny: 0.3,
        merchantId: 'mch_reseller',
        hop: 1,
      },
      {
        accountType: 'wallet',
        accountId: 'mem_origin',
        kind: 'merchant_earning',
        amountCny: 12,
        merchantId: 'mch_origin',
        hop: 2,
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_commission',
        amountCny: 3,
        merchantId: 'mch_origin',
        hop: 2,
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_adjust',
        amountCny: -2.25,
        merchantId: null,
        hop: 0,
      },
    ]);

    expect(result.entries.reduce((s, e) => s + toMicro(e.amountCny), 0)).toBe(0);
  });

  it('withPayer populates usage_charge account without mutating original result', () => {
    const raw = computeBillingChain({
      baseCny: 4,
      hops: [
        {
          merchantId: 'mch_1',
          ownerWalletId: 'mem_owner',
          multiplier: 1,
          commissionRate: 0.25,
        },
      ],
      keyMultiplier: 1,
      defaultCommissionRate: 0,
    });

    const withWalletPayer = withPayer(raw, {
      accountType: 'wallet',
      accountId: 'mem_buyer',
    });
    const withKeyPayer = withPayer(raw, {
      accountType: 'api_key',
      accountId: 'key_standalone',
    });

    // Original remains placeholder
    expect(raw.entries[0].accountType).toBe('wallet');
    expect(raw.entries[0].accountId).toBe('');

    expect(withWalletPayer.entries[0]).toEqual({
      accountType: 'wallet',
      accountId: 'mem_buyer',
      kind: 'usage_charge',
      amountCny: -4,
      merchantId: null,
      hop: 0,
    });
    expect(withKeyPayer.entries[0]).toEqual({
      accountType: 'api_key',
      accountId: 'key_standalone',
      kind: 'usage_charge',
      amountCny: -4,
      merchantId: null,
      hop: 0,
    });
    expect(withKeyPayer.entries.slice(1)).toEqual(raw.entries.slice(1));

    // Mutating returned object (entries or hops) does not mutate original result
    withWalletPayer.entries[0].accountId = 'mutated_account';
    withWalletPayer.entries[1].amountCny = 999;
    withWalletPayer.hops[0].grossCny = 999;
    expect(raw.entries[0].accountId).toBe('');
    expect(raw.entries[1].amountCny).toBe(3);
    expect(raw.hops[0].grossCny).toBe(4);
  });

  it('handles baseCny = 0 and commissionRate clamping to [0, 1]', () => {
    const zeroResult = computeBillingChain({
      baseCny: 0,
      hops: [
        {
          merchantId: 'mch_1',
          ownerWalletId: 'mem_1',
          multiplier: 2,
          commissionRate: 0.3,
        },
      ],
      keyMultiplier: 1.5,
      defaultCommissionRate: 0.1,
    });
    expect(zeroResult.userChargeCny).toBe(0);
    expect(zeroResult.platformAdjustCny).toBe(0);
    expect(zeroResult.entries).toEqual([
      {
        accountType: 'wallet',
        accountId: '',
        kind: 'usage_charge',
        amountCny: 0,
        merchantId: null,
        hop: 0,
      },
    ]);
    expect(Object.is(zeroResult.entries[0].amountCny, -0)).toBe(false);

    // Rate > 1 clamped to 1 (platform takes 100%, zero merchant_earning entry skipped)
    const fullCommission = computeBillingChain({
      baseCny: 10,
      hops: [
        {
          merchantId: 'mch_1',
          ownerWalletId: 'mem_1',
          multiplier: 1,
          commissionRate: 1.8,
        },
      ],
      keyMultiplier: 1,
      defaultCommissionRate: 0,
    });
    expect(fullCommission.hops[0].merchantEarningCny).toBe(0);
    expect(fullCommission.hops[0].platformCommissionCny).toBe(10);
    expect(fullCommission.entries.map((e) => e.kind)).toEqual([
      'usage_charge',
      'platform_commission',
    ]);

    // Rate < 0 clamped to 0 (merchant takes 100%, zero platform_commission entry skipped)
    const zeroCommission = computeBillingChain({
      baseCny: 10,
      hops: [
        {
          merchantId: 'mch_1',
          ownerWalletId: 'mem_1',
          multiplier: 1,
          commissionRate: null,
        },
      ],
      keyMultiplier: 1,
      defaultCommissionRate: -0.5,
    });
    expect(zeroCommission.hops[0].merchantEarningCny).toBe(10);
    expect(zeroCommission.hops[0].platformCommissionCny).toBe(0);
    expect(zeroCommission.entries.map((e) => e.kind)).toEqual([
      'usage_charge',
      'merchant_earning',
    ]);
  });

  it('rounding stress: exact zero-sum and accounting identities across 2,000 random chains', () => {
    const rand = createPrng(20261205);

    for (let trial = 0; trial < 2_000; trial++) {
      const hopCount = 1 + Math.floor(rand() * 5); // 1..5 hops
      // Mix tiny micro-CNY values, normal token prices, and larger requests
      const scaleRoll = rand();
      const baseCny =
        scaleRoll < 0.25
          ? rand() * 0.0001 // micro amounts near 6-decimal boundary
          : scaleRoll < 0.75
            ? rand() * 10
            : rand() * 500;

      const hops: BillingChainHopInput[] = [];
      for (let i = 0; i < hopCount; i++) {
        // Keep compounded product realistic while exercising multipliers <1, =1, >1
        const multRoll = rand();
        const multiplier =
          multRoll < 0.15
            ? 0.01 + rand() * 0.99
            : multRoll < 0.35
              ? 1
              : 1 + rand() * 3;
        const rateRoll = rand();
        const commissionRate =
          rateRoll < 0.25
            ? null
            : rateRoll < 0.35
              ? 0
              : rateRoll < 0.45
                ? 1
                : rateRoll < 0.5
                  ? -0.2 + rand() * 1.4 // exercises clamping
                  : rand();

        hops.push({
          merchantId: `mch_${i}`,
          ownerWalletId: rand() < 0.7 ? `mem_${i}` : null,
          multiplier,
          commissionRate,
        });
      }

      const keyRoll = rand();
      const keyMultiplier =
        keyRoll < 0.08
          ? 0
          : keyRoll < 0.12
            ? -rand()
            : keyRoll < 0.45
              ? 1
              : keyRoll < 0.75
                ? 0.01 + rand() * 0.99
                : 1 + rand() * 5;

      const defaultCommissionRate = rand() < 0.2 ? 0 : rand();

      const res = computeBillingChain({
        baseCny,
        hops,
        keyMultiplier,
        defaultCommissionRate,
      });

      // Every scalar is exact at 6 decimals and never -0
      expect(roundMicroCny(res.userChargeCny)).toBe(res.userChargeCny);
      expect(Object.is(res.userChargeCny, -0)).toBe(false);
      expect(roundMicroCny(res.platformAdjustCny)).toBe(res.platformAdjustCny);
      expect(Object.is(res.platformAdjustCny, -0)).toBe(false);

      let sumHopDistributedMicro = 0;
      for (let i = 0; i < hopCount; i++) {
        const h = res.hops[i];
        expect(roundMicroCny(h.grossCny)).toBe(h.grossCny);
        expect(roundMicroCny(h.costCny)).toBe(h.costCny);
        expect(roundMicroCny(h.merchantEarningCny)).toBe(h.merchantEarningCny);
        expect(roundMicroCny(h.platformCommissionCny)).toBe(h.platformCommissionCny);

        const expectedCostMicro =
          i === hopCount - 1 ? 0 : toMicro(res.hops[i + 1].grossCny);
        expect(toMicro(h.costCny)).toBe(expectedCostMicro);
        expect(toMicro(h.merchantEarningCny) + toMicro(h.platformCommissionCny)).toBe(
          toMicro(h.grossCny) - toMicro(h.costCny),
        );
        sumHopDistributedMicro +=
          toMicro(h.merchantEarningCny) + toMicro(h.platformCommissionCny);
      }

      // Exact identity: userCharge == sum(merchantEarning) + sum(platformCommission) + platformAdjust
      expect(sumHopDistributedMicro + toMicro(res.platformAdjustCny)).toBe(
        toMicro(res.userChargeCny),
      );

      // When keyMultiplier === 1, no rounding leakage into platformAdjust
      if (keyMultiplier === 1) {
        expect(res.platformAdjustCny).toBe(0);
      }

      // Exact zero-sum across all ledger entries at 6-decimal micro-CNY precision
      const entriesMicroSum = res.entries.reduce(
        (acc, entry) => acc + toMicro(entry.amountCny),
        0,
      );
      expect(entriesMicroSum).toBe(0);
      expect(
        roundMicroCny(res.entries.reduce((acc, entry) => acc + entry.amountCny, 0)),
      ).toBe(0);

      // Zero-amount entries skipped except usage_charge
      for (const entry of res.entries) {
        expect(roundMicroCny(entry.amountCny)).toBe(entry.amountCny);
        expect(Object.is(entry.amountCny, -0)).toBe(false);
        if (entry.kind !== 'usage_charge') {
          expect(entry.amountCny).not.toBe(0);
        }
      }
      expect(res.entries.filter((e) => e.kind === 'usage_charge')).toHaveLength(1);
    }
  });

  it('throws on invalid inputs', () => {
    const validHop: BillingChainHopInput = {
      merchantId: 'mch_1',
      ownerWalletId: 'mem_1',
      multiplier: 1,
      commissionRate: null,
    };

    // Empty hops
    expect(() =>
      computeBillingChain({
        baseCny: 1,
        hops: [],
        keyMultiplier: 1,
        defaultCommissionRate: 0,
      }),
    ).toThrow(/hops/i);

    // Negative or non-finite baseCny
    for (const badBase of [-0.000001, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        computeBillingChain({
          baseCny: badBase,
          hops: [validHop],
          keyMultiplier: 1,
          defaultCommissionRate: 0,
        }),
      ).toThrow(/baseCny/i);
    }

    // Hop multiplier outside [0.01, 100] or non-finite
    for (const badMult of [0, -1, 0.0099, 100.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        computeBillingChain({
          baseCny: 1,
          hops: [{ ...validHop, multiplier: badMult }],
          keyMultiplier: 1,
          defaultCommissionRate: 0,
        }),
      ).toThrow(/multiplier/i);
    }

    // Positive keyMultiplier outside [0.01, 100] or non-finite
    for (const badKeyMult of [0.009, 100.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        computeBillingChain({
          baseCny: 1,
          hops: [validHop],
          keyMultiplier: badKeyMult,
          defaultCommissionRate: 0,
        }),
      ).toThrow(/keyMultiplier/i);
    }

    // Non-finite commission rates
    for (const badRate of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        computeBillingChain({
          baseCny: 1,
          hops: [{ ...validHop, commissionRate: badRate }],
          keyMultiplier: 1,
          defaultCommissionRate: 0,
        }),
      ).toThrow(/commissionRate/i);

      expect(() =>
        computeBillingChain({
          baseCny: 1,
          hops: [validHop],
          keyMultiplier: 1,
          defaultCommissionRate: badRate,
        }),
      ).toThrow(/defaultCommissionRate/i);
    }

    // Empty merchantId
    expect(() =>
      computeBillingChain({
        baseCny: 1,
        hops: [{ ...validHop, merchantId: '   ' }],
        keyMultiplier: 1,
        defaultCommissionRate: 0,
      }),
    ).toThrow(/merchantId/i);

    // Boundary multipliers 0.01 and 100 are accepted
    expect(() =>
      computeBillingChain({
        baseCny: 1,
        hops: [{ ...validHop, multiplier: 0.01 }],
        keyMultiplier: 0.01,
        defaultCommissionRate: 0,
      }),
    ).not.toThrow();
    expect(() =>
      computeBillingChain({
        baseCny: 1,
        hops: [{ ...validHop, multiplier: 100 }],
        keyMultiplier: 100,
        defaultCommissionRate: 0,
      }),
    ).not.toThrow();

    // Overflow beyond safe micro-CNY integer range (including >1e9 CNY ULP-drift zone)
    for (const overflowInput of [
      {
        baseCny: 1e12,
        hops: [
          { ...validHop, multiplier: 100 },
          { ...validHop, merchantId: 'mch_2', multiplier: 100 },
        ],
        keyMultiplier: 1,
      },
      {
        baseCny: 9_007_199_254.731, // formerly passed Number.isSafeInteger but broke zero-sum via ULP drift
        hops: [{ ...validHop, multiplier: 1, commissionRate: 0.5 }],
        keyMultiplier: 1,
      },
      {
        baseCny: 4_500_000_000.000001,
        hops: [{ ...validHop, multiplier: 1 }],
        keyMultiplier: 1,
      },
      {
        baseCny: 1_000_000_000,
        hops: [{ ...validHop, multiplier: 1 }],
        keyMultiplier: 1.01,
      },
    ]) {
      expect(() =>
        computeBillingChain({
          ...overflowInput,
          defaultCommissionRate: 0,
        }),
      ).toThrow(/overflow/i);
    }

    // Invalid ownerWalletId type
    expect(() =>
      computeBillingChain({
        baseCny: 1,
        hops: [{ ...validHop, ownerWalletId: 123 as unknown as string }],
        keyMultiplier: 1,
        defaultCommissionRate: 0,
      }),
    ).toThrow(/ownerWalletId/i);

    // Invalid withPayer inputs
    const sampleRaw = computeBillingChain({
      baseCny: 1,
      hops: [validHop],
      keyMultiplier: 1,
      defaultCommissionRate: 0,
    });
    expect(() =>
      withPayer(sampleRaw, { accountType: 'wallet', accountId: '' }),
    ).toThrow(/accountId/i);
    expect(() =>
      withPayer(sampleRaw, { accountType: 'wallet', accountId: '   ' }),
    ).toThrow(/accountId/i);
    expect(() =>
      withPayer(sampleRaw, {
        accountType: 'platform' as unknown as 'wallet',
        accountId: 'platform',
      }),
    ).toThrow(/accountType/i);
    expect(() =>
      withPayer({ ...sampleRaw, entries: [] }, { accountType: 'wallet', accountId: 'mem_1' }),
    ).toThrow(/usage_charge/i);
  });

  it('preserves exact 6-decimal zero-sum under tiny bases, float drift, negative hop margins, and large bases', () => {
    // Tiny bases (1e-7 rounds to 0 unless amplified by downstream multipliers)
    const tinyZero = computeBillingChain({
      baseCny: 1e-7,
      hops: [{ merchantId: 'm1', ownerWalletId: 'w1', multiplier: 1, commissionRate: 0.1 }],
      keyMultiplier: 1,
      defaultCommissionRate: 0,
    });
    expect(tinyZero.userChargeCny).toBe(0);
    expect(tinyZero.entries).toHaveLength(1);
    assertBillingInvariants(tinyZero);

    const tinyAmplified = computeBillingChain({
      baseCny: 1e-7,
      hops: [{ merchantId: 'm1', ownerWalletId: 'w1', multiplier: 100, commissionRate: 0.5 }],
      keyMultiplier: 0.5,
      defaultCommissionRate: 0,
    });
    expect(tinyAmplified.hops[0].grossCny).toBe(0.00001);
    expect(tinyAmplified.userChargeCny).toBe(0.000005);
    expect(tinyAmplified.platformAdjustCny).toBe(-0.000005);
    assertBillingInvariants(tinyAmplified);

    const tinyHalfMicro = computeBillingChain({
      baseCny: 5e-7,
      hops: [{ merchantId: 'm1', ownerWalletId: 'w1', multiplier: 1, commissionRate: 0.5 }],
      keyMultiplier: 0.8,
      defaultCommissionRate: 0,
    });
    expect(tinyHalfMicro.hops[0].grossCny).toBe(0.000001);
    expect(tinyHalfMicro.userChargeCny).toBe(0);
    assertBillingInvariants(tinyHalfMicro);

    // Classic IEEE-754 float drift & repeating thirds across 3 hops
    const floatDrift = computeBillingChain({
      baseCny: 0.1 + 0.2,
      hops: [
        { merchantId: 'm0', ownerWalletId: 'w0', multiplier: 1 + 1 / 3, commissionRate: 1 / 7 },
        { merchantId: 'm1', ownerWalletId: null, multiplier: 1.000001, commissionRate: null },
        { merchantId: 'm2', ownerWalletId: 'w2', multiplier: 1.123456, commissionRate: 0.333333 },
      ],
      keyMultiplier: 0.9999,
      defaultCommissionRate: 1 / 6,
    });
    assertBillingInvariants(floatDrift);

    // Asymmetric multi-hop compounding direction check:
    // hop1 (upstream): 10 * 2 = 20, margin 20 -> earn 20 (rate 0)
    // hop0 (reseller): 20 * 1.5 = 30, cost 20, margin 10 -> earn 5, comm 5 (rate 0.5)
    const asymmetric = computeBillingChain({
      baseCny: 10,
      hops: [
        { merchantId: 'm_down', ownerWalletId: 'w_down', multiplier: 1.5, commissionRate: 0.5 },
        { merchantId: 'm_up', ownerWalletId: 'w_up', multiplier: 2, commissionRate: 0 },
      ],
      keyMultiplier: 1,
      defaultCommissionRate: 0,
    });
    expect(asymmetric.hops.map((h) => h.grossCny)).toEqual([30, 20]);
    expect(asymmetric.hops.map((h) => h.merchantEarningCny)).toEqual([5, 20]);
    expect(asymmetric.hops.map((h) => h.platformCommissionCny)).toEqual([5, 0]);
    assertBillingInvariants(asymmetric);

    // Intermediate hop multiplier < 1 (reseller sells below upstream gross -> negative margin)
    const negativeMargin = computeBillingChain({
      baseCny: 10,
      hops: [
        { merchantId: 'm_down', ownerWalletId: 'w_down', multiplier: 0.8, commissionRate: 0.1 },
        { merchantId: 'm_up', ownerWalletId: 'w_up', multiplier: 1, commissionRate: 0.2 },
      ],
      keyMultiplier: 1,
      defaultCommissionRate: 0,
    });
    expect(negativeMargin.hops[0].grossCny).toBe(8);
    expect(negativeMargin.hops[0].costCny).toBe(10);
    expect(negativeMargin.hops[0].merchantEarningCny).toBe(-1.8);
    expect(negativeMargin.hops[0].platformCommissionCny).toBe(-0.2);
    expect(negativeMargin.platformAdjustCny).toBe(0);
    assertBillingInvariants(negativeMargin);

    // Large bases up to MAX_SAFE_MICRO_CNY (1e9 CNY) preserve exact 6-decimal roundtrip & zero-sum
    for (const largeBase of [
      999_999.999999,
      100_000_000.123456,
      MAX_SAFE_MICRO_CNY / 1_000_000,
    ]) {
      const largeRes = computeBillingChain({
        baseCny: largeBase,
        hops: [
          { merchantId: 'm0', ownerWalletId: 'w0', multiplier: 1, commissionRate: 0.5 },
          { merchantId: 'm1', ownerWalletId: 'w1', multiplier: 1, commissionRate: 0.333333 },
        ],
        keyMultiplier: 0.85,
        defaultCommissionRate: 0,
      });
      assertBillingInvariants(largeRes);
    }
  });
});
