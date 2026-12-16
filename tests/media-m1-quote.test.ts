import { describe, expect, it } from 'vitest';
import {
  deserializeMediaProfileSnapshot,
  normalizeMediaRequestInput,
  serializeMediaProfileSnapshot,
} from '../server/core/media/contracts.js';
import {
  planMediaQuote,
  settleQuoteFromSnapshot,
} from '../server/core/media/quote.js';
import {
  makeNewApiSyncEditProfile,
  makeNewApiSyncGenerateProfile,
  makeNewApiVideoSampleProfile,
  makeSub2ApiAsyncGenerateProfile,
  makeSub2ApiSyncOnlyGenerateProfile,
} from './fixtures/media/pool-profiles.js';

describe('Media M1.3 — Pure Quoting, Multi-Pool Pricing, No-Price-Increase Failover & Snapshot Immutability', () => {
  it('produces different quotes for the same request across New-API and Sub2API pools and rejects unpriced 4K with zero outbound', () => {
    const newApi = makeNewApiSyncGenerateProfile();
    const sub2Sync = makeSub2ApiSyncOnlyGenerateProfile();

    // Same 1024x1024/standard request: New-API ($0.04 * 7.2 * 1.25 = ¥0.36 => 36 cr = 360_000) vs Sub2API (30 cr = 300_000)
    const reqStd = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'snow lighthouse',
      size: '1024x1024',
      quality: 'standard',
      n: 1,
    });
    expect(reqStd.ok).toBe(true);
    if (!reqStd.ok) return;

    const quoteNewApi = planMediaQuote({
      request: reqStd.request,
      caller: {},
      profiles: [newApi],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(quoteNewApi.ok).toBe(true);
    if (!quoteNewApi.ok) return;
    expect(quoteNewApi.reservedCreditsMicro).toBe(360_000);
    expect(quoteNewApi.primary.quote.purchaseCostMicroCny).toBe(288_000);
    expect(quoteNewApi.primary.quote.saleMicroCny).toBe(360_000);

    const quoteSub2 = planMediaQuote({
      request: reqStd.request,
      caller: {},
      profiles: [sub2Sync],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(quoteSub2.ok).toBe(true);
    if (!quoteSub2.ok) return;
    expect(quoteSub2.reservedCreditsMicro).toBe(300_000);

    // Second size (1536x1024) x second quality tier (high): $0.12 * 7.2 * 1.25 = ¥1.08 => 108 credits
    const reqHighWide = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'snow lighthouse wide hd',
      size: '1536x1024',
      quality: 'high',
      n: 1,
    });
    expect(reqHighWide.ok).toBe(true);
    if (!reqHighWide.ok) return;
    const quoteHighWide = planMediaQuote({
      request: reqHighWide.request,
      caller: {},
      profiles: [newApi],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(quoteHighWide.ok).toBe(true);
    if (quoteHighWide.ok) {
      expect(quoteHighWide.reservedCreditsMicro).toBe(1_080_000);
    }

    // Unpriced 4K tier (4096x4096 is in allowedSizes but missing from specRates) => media_unpriced (zero outbound)
    const req4k = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: '4k lighthouse',
      size: '4096x4096',
      quality: 'high',
    });
    expect(req4k.ok).toBe(true);
    if (!req4k.ok) return;
    const quote4k = planMediaQuote({
      request: req4k.request,
      caller: {},
      profiles: [newApi],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(quote4k.ok).toBe(false);
    if (!quote4k.ok) {
      expect(quote4k.error.code).toBe('media_unpriced');
      expect(quote4k.error.httpStatus).toBe(400);
    }
  });

  it('enforces V1 no-price-increase failover guard and caller/operator max_credits_micro ceilings', () => {
    // Sub2API (30 credits, tier 1) primary vs New-API (36 credits, tier 2) backup => backup MUST be excluded!
    const cheapPrimary = makeSub2ApiSyncOnlyGenerateProfile({ channelTier: 1 });
    const pricierBackup = makeNewApiSyncGenerateProfile({ channelTier: 2 });

    const req = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'test failover guard',
      size: '1024x1024',
      quality: 'standard',
    });
    expect(req.ok).toBe(true);
    if (!req.ok) return;

    const planNoIncrease = planMediaQuote({
      request: req.request,
      caller: {},
      profiles: [cheapPrimary, pricierBackup],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(planNoIncrease.ok).toBe(true);
    if (!planNoIncrease.ok) return;
    expect(planNoIncrease.primary.match.profile.id).toBe('prof_sub2_sync_only_gen');
    expect(planNoIncrease.backups).toHaveLength(0);
    expect(planNoIncrease.excludedBackups).toHaveLength(1);
    expect(planNoIncrease.excludedBackups[0]?.error.code).toBe(
      'failover_price_increase_forbidden',
    );

    // Reverse priority: pricier primary (36 cr) + cheaper backup (30 cr) => backup IS allowed (same-or-lower price)
    const planLowerAllowed = planMediaQuote({
      request: req.request,
      caller: {},
      profiles: [
        makeNewApiSyncGenerateProfile({ channelTier: 1 }),
        makeSub2ApiSyncOnlyGenerateProfile({ channelTier: 2 }),
      ],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(planLowerAllowed.ok).toBe(true);
    if (!planLowerAllowed.ok) return;
    expect(planLowerAllowed.primary.match.profile.id).toBe('prof_newapi_sync_gen');
    expect(planLowerAllowed.backups).toHaveLength(1);
    expect(planLowerAllowed.backups[0]?.match.profile.id).toBe(
      'prof_sub2_sync_only_gen',
    );

    // Caller max_credits_micro = 250_000 (25 credits) rejects both 30cr and 36cr candidates
    const cappedReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'too cheap ceiling',
      size: '1024x1024',
      quality: 'standard',
      max_credits_micro: '250000',
    });
    expect(cappedReq.ok).toBe(true);
    if (!cappedReq.ok) return;
    const cappedPlan = planMediaQuote({
      request: cappedReq.request,
      caller: {},
      profiles: [cheapPrimary, pricierBackup],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(cappedPlan.ok).toBe(false);
    if (!cappedPlan.ok) {
      expect(cappedPlan.error.code).toBe('max_credits_exceeded');
      expect(cappedPlan.error.httpStatus).toBe(403);
    }
  });

  it('handles auto specs (reject, pin_default, bound_by_max with priced vs unpriced matrix) and partial-delivery settlement', () => {
    const autoReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'async',
      model: 'studio-image',
      prompt: 'auto size test',
      size: 'auto',
      quality: 'auto',
      n: 1,
      idempotencyKey: 'auto-1',
    });
    expect(autoReq.ok).toBe(true);
    if (!autoReq.ok) return;

    // 1. autoSpecPolicy: 'reject' => auto_unbounded
    const rejectPlan = planMediaQuote({
      request: autoReq.request,
      caller: {},
      profiles: [makeNewApiSyncGenerateProfile({ autoSpecPolicy: 'reject' })],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(rejectPlan.ok).toBe(false);
    if (!rejectPlan.ok) {
      expect(rejectPlan.error.code).toBe('auto_unbounded');
    }

    // 2. autoSpecPolicy: 'bound_by_max' when an allowed spec (4096x4096) lacks pricing => auto_unbounded!
    const unboundedAutoPlan = planMediaQuote({
      request: autoReq.request,
      caller: {},
      profiles: [makeNewApiSyncGenerateProfile({ autoSpecPolicy: 'bound_by_max' })],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(unboundedAutoPlan.ok).toBe(false);
    if (!unboundedAutoPlan.ok) {
      expect(unboundedAutoPlan.error.code).toBe('auto_unbounded');
    }

    // 3. autoSpecPolicy: 'bound_by_max' with all allowed specs priced (max is 2048x2048/high = ¥1.00 = 100 credits)
    const boundedAutoPlan = planMediaQuote({
      request: autoReq.request,
      caller: {},
      profiles: [makeSub2ApiAsyncGenerateProfile()],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(boundedAutoPlan.ok).toBe(true);
    if (!boundedAutoPlan.ok) return;
    expect(boundedAutoPlan.reservedCreditsMicro).toBe(1_000_000); // 100 credits worst-case hold
    expect(boundedAutoPlan.primary.snapshot.resolvedSpec.boundedFallbackSize).toBe(
      '2048x2048',
    );

    // If upstream actually generates 1024x1024/standard (30 credits), settle 30 and release 70!
    const settledActual = settleQuoteFromSnapshot(
      boundedAutoPlan.primary.snapshot,
      { deliveredUnits: 1, actualSize: '1024x1024', actualQuality: 'standard' },
    );
    expect(settledActual.ok).toBe(true);
    if (settledActual.ok) {
      expect(settledActual.userChargedCreditsMicro).toBe(300_000);
      expect(settledActual.releasedCreditsMicro).toBe(700_000);
    }

    // If upstream omits actualSize/actualQuality, fallback to boundedFallbackSize/Quality (100 credits)
    const settledFallback = settleQuoteFromSnapshot(
      boundedAutoPlan.primary.snapshot,
      { deliveredUnits: 1 },
    );
    expect(settledFallback.ok).toBe(true);
    if (settledFallback.ok) {
      expect(settledFallback.userChargedCreditsMicro).toBe(1_000_000);
      expect(settledFallback.releasedCreditsMicro).toBe(0);
    }

    // 4. Design §6 partial delivery case: n=3 @ 30 credits => hold 90; deliver 2 => charge 60, release 30
    const batchReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'three images',
      size: '1024x1024',
      quality: 'standard',
      n: 3,
    });
    expect(batchReq.ok).toBe(true);
    if (!batchReq.ok) return;
    const batchPlan = planMediaQuote({
      request: batchReq.request,
      caller: {},
      profiles: [makeSub2ApiSyncOnlyGenerateProfile()],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(batchPlan.ok).toBe(true);
    if (!batchPlan.ok) return;
    expect(batchPlan.reservedCreditsMicro).toBe(900_000);

    const partialSettle = settleQuoteFromSnapshot(batchPlan.primary.snapshot, {
      deliveredUnits: 2,
    });
    expect(partialSettle.ok).toBe(true);
    if (partialSettle.ok) {
      expect(partialSettle.userChargedCreditsMicro).toBe(600_000);
      expect(partialSettle.releasedCreditsMicro).toBe(300_000);
    }

    // Delivered units > requested n is capped at n (never overcharge)
    const excessDelivered = settleQuoteFromSnapshot(batchPlan.primary.snapshot, {
      deliveredUnits: 5,
    });
    expect(excessDelivered.ok).toBe(true);
    if (excessDelivered.ok) {
      expect(excessDelivered.deliveredUnits).toBe(3);
      expect(excessDelivered.userChargedCreditsMicro).toBe(900_000);
    }
  });

  it('covers all 5 metering modes (per_image, per_request, token, per_second, combo), legacy perRequestCny whitelist, rounding & overflow', () => {
    // 1. Video per_second + audio addon (Design §6: 5s x 12 credits + 10 audio = 70 credits)
    const vidReq = normalizeMediaRequestInput({
      operation: 'video_generate',
      delivery: 'async',
      model: 'studio-video',
      prompt: 'snowfall over lighthouse',
      duration_sec: 5,
      resolution: '720p',
      with_audio: true,
      idempotencyKey: 'vid-quote-1',
    });
    expect(vidReq.ok).toBe(true);
    if (!vidReq.ok) return;
    const vidPlan = planMediaQuote({
      request: vidReq.request,
      caller: { allowVideo: true },
      profiles: [makeNewApiVideoSampleProfile()],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(vidPlan.ok).toBe(true);
    if (!vidPlan.ok) return;
    expect(vidPlan.reservedCreditsMicro).toBe(700_000); // 70 credits exact!

    // 2. Token-metered image model (reserves worst-case maxOutputTokensPerUnit, settles actual tokens, isolates over-auth)
    const tokenProfile = makeSub2ApiSyncOnlyGenerateProfile({
      id: 'prof_token_img',
      partialDeliveryPolicy: 'single_unit_only',
      pricing: {
        pricingVersion: 2,
        priceSource: 'independent_sale',
        meteringMode: 'token',
        independentUnit: 'sale_micro_cny',
        specRates: [{ size: '1024x1024', quality: 'standard', unitAmount: 0 }],
        tokenRates: {
          inputPerMillionAmount: 10_000_000, // ¥10 / 1M input tokens
          outputPerMillionAmount: 100_000_000, // ¥100 / 1M output tokens
          maxOutputTokensPerUnit: 2_000, // worst case 2,000 output tokens => ¥0.20
        },
      },
    });
    const tokenReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'token billed image',
      size: '1024x1024',
      quality: 'standard',
      n: 1,
      estimatedInputTokens: 1_000, // ¥0.01 => 10_000 micro-CNY
    });
    expect(tokenReq.ok).toBe(true);
    if (!tokenReq.ok) return;
    const tokenPlan = planMediaQuote({
      request: tokenReq.request,
      caller: {},
      profiles: [tokenProfile],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(tokenPlan.ok).toBe(true);
    if (!tokenPlan.ok) return;
    // ¥0.01 input + ¥0.20 max output = ¥0.21 => 21 credits (210_000)
    expect(tokenPlan.reservedCreditsMicro).toBe(210_000);

    // Actual output tokens = 1,000 => ¥0.11 => 11 credits, release 10 credits
    const tokenSettle = settleQuoteFromSnapshot(tokenPlan.primary.snapshot, {
      deliveredUnits: 1,
      inputTokens: 1_000,
      outputTokens: 1_000,
    });
    expect(tokenSettle.ok).toBe(true);
    if (tokenSettle.ok) {
      expect(tokenSettle.userChargedCreditsMicro).toBe(110_000);
      expect(tokenSettle.releasedCreditsMicro).toBe(100_000);
      expect(tokenSettle.overAuthDeltaCreditsMicro).toBe(0);
    }

    // Over-auth protection: if upstream reports 3,000 output tokens (¥0.31 > ¥0.21 cap), user pays cap (210_000), excess isolated (100_000)
    const tokenOverAuth = settleQuoteFromSnapshot(tokenPlan.primary.snapshot, {
      deliveredUnits: 1,
      inputTokens: 1_000,
      outputTokens: 3_000,
    });
    expect(tokenOverAuth.ok).toBe(true);
    if (tokenOverAuth.ok) {
      expect(tokenOverAuth.userChargedCreditsMicro).toBe(210_000);
      expect(tokenOverAuth.releasedCreditsMicro).toBe(0);
      expect(tokenOverAuth.overAuthDeltaCreditsMicro).toBe(100_000);
    }

    // Token model with single_unit_only rejects n=2 (partial_delivery_unsupported)
    const tokenMultiReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'two token images',
      size: '1024x1024',
      quality: 'standard',
      n: 2,
    });
    expect(tokenMultiReq.ok).toBe(true);
    if (tokenMultiReq.ok) {
      const multiTokenPlan = planMediaQuote({
        request: tokenMultiReq.request,
        caller: {},
        profiles: [tokenProfile],
        pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
      });
      expect(multiTokenPlan.ok).toBe(false);
      if (!multiTokenPlan.ok) {
        expect(multiTokenPlan.error.code).toBe('partial_delivery_unsupported');
      }
    }

    // 3. Combo metering (baseRequest + per_image + editAddon + inputTokens)
    const comboProfile = makeNewApiSyncEditProfile({
      id: 'prof_combo_edit',
      pricing: {
        pricingVersion: 1,
        priceSource: 'independent_sale',
        meteringMode: 'combo',
        independentUnit: 'credits_micro',
        specRates: [
          {
            size: '1024x1024',
            quality: 'standard',
            baseRequestAmount: 100_000, // 10 credits base
            unitAmount: 200_000, // 20 credits / image
            editAddonAmount: 50_000, // +5 credits / image for edit
          },
        ],
        tokenRates: {
          inputPerMillionAmount: 10_000_000, // 10 credits / 10k tokens -> 10_000_000 creditsMicro / 1M tokens
          outputPerMillionAmount: 0,
          maxOutputTokensPerUnit: 1,
        },
      },
    });
    const comboReq = normalizeMediaRequestInput({
      operation: 'image_edit',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'combo edit',
      size: '1024x1024',
      quality: 'standard',
      n: 2,
      estimatedInputTokens: 1_000, // +10_000 creditsMicro (1 credit)
      inputImages: [
        {
          index: 0,
          mimeType: 'image/png',
          bytes: 10_000,
          width: 1024,
          height: 1024,
          hasAlpha: false,
          animated: false,
        },
      ],
    });
    expect(comboReq.ok).toBe(true);
    if (comboReq.ok) {
      const comboPlan = planMediaQuote({
        request: comboReq.request,
        caller: {},
        profiles: [comboProfile],
        pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
      });
      expect(comboPlan.ok).toBe(true);
      if (comboPlan.ok) {
        // 100_000 base + 2*(200_000+50_000) + 10_000 tokens = 610_000
        expect(comboPlan.reservedCreditsMicro).toBe(610_000);
      }
    }

    // 4. Legacy perRequestCny ONLY applies to explicitly whitelisted fixed specs (1024x1024/standard)
    const legacyProfile = makeSub2ApiSyncOnlyGenerateProfile({
      id: 'prof_legacy_compat',
      pricing: {
        pricingVersion: 1,
        priceSource: 'legacy_per_request',
        meteringMode: 'per_image',
        specRates: [],
      },
      legacyPerRequestCompat: {
        enabled: true,
        compatibleSizes: ['1024x1024'],
        compatibleQualities: ['standard'],
        perRequestCny: 0.28,
      },
    });
    const legacyOkReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'legacy ok',
      size: '1024x1024',
      quality: 'standard',
    });
    const legacyBadReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'legacy high rejected',
      size: '1024x1024',
      quality: 'high',
    });
    expect(legacyOkReq.ok && legacyBadReq.ok).toBe(true);
    if (legacyOkReq.ok && legacyBadReq.ok) {
      const okPlan = planMediaQuote({
        request: legacyOkReq.request,
        caller: {},
        profiles: [legacyProfile],
        pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
      });
      expect(okPlan.ok).toBe(true);
      if (okPlan.ok) {
        expect(okPlan.reservedCreditsMicro).toBe(280_000); // ¥0.28 => 28 credits
      }
      const badPlan = planMediaQuote({
        request: legacyBadReq.request,
        caller: {},
        profiles: [legacyProfile],
        pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
      });
      expect(badPlan.ok).toBe(false);
      if (!badPlan.ok) {
        expect(badPlan.error.code).toBe('media_unpriced');
      }
    }

    // 5. Rounding modes: reservation ALWAYS uses ceil; settlement honors floor/half_up/ceil + tail auditability
    // ¥0.000001 * 133.3333 credits/CNY => fractional credit-micro!
    const fractionalProfile = makeSub2ApiSyncOnlyGenerateProfile({
      id: 'prof_fractional',
      pricing: {
        pricingVersion: 1,
        priceSource: 'independent_sale',
        meteringMode: 'per_image',
        independentUnit: 'sale_micro_cny',
        specRates: [{ size: '1024x1024', quality: 'standard', unitAmount: 333 }], // 0.000333 CNY
      },
    });
    if (legacyOkReq.ok) {
      const floorPlan = planMediaQuote({
        request: legacyOkReq.request,
        caller: {},
        profiles: [fractionalProfile],
        pricingContext: { saleCreditsPerCny: 133.3333, roundingMode: 'floor' },
      });
      expect(floorPlan.ok).toBe(true);
      if (floorPlan.ok) {
        // 333 * 1_333_333 / 1_000_000 = 443.999889 -> ceil = 444, floor = 443
        expect(floorPlan.primary.quote.reservedCreditsMicro).toBe(444);
        expect(floorPlan.primary.quote.estimatedSettledCreditsMicro).toBe(443);
        expect(floorPlan.primary.quote.tailAccount).toBe('platform_rounding');
        expect(floorPlan.primary.quote.remainderUnits).toBeGreaterThan(0);
      }
    }

    // 6. Overflow protection on absurd values
    const overflowProfile = makeNewApiSyncGenerateProfile({
      id: 'prof_overflow',
      pricing: {
        pricingVersion: 1,
        priceSource: 'cost_plus_multiplier',
        meteringMode: 'per_image',
        purchaseCurrency: 'USD',
        purchaseFxMicroCnyPerUnit: 7_200_000,
        saleMultiplierMicro: 2_000_000,
        specRates: [
          {
            size: '1024x1024',
            quality: 'standard',
            unitAmount: 500_000_000_000, // $500,000 per image => exceeds ¥1,000,000 micro-CNY cap
          },
        ],
      },
    });
    if (legacyOkReq.ok) {
      const ovPlan = planMediaQuote({
        request: legacyOkReq.request,
        caller: {},
        profiles: [overflowProfile],
        pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
      });
      expect(ovPlan.ok).toBe(false);
      if (!ovPlan.ok) {
        expect(ovPlan.error.code).toBe('media_amount_overflow');
      }
    }
  });

  it('re-computes settlement deterministically from serialized old snapshot even after live channel prices change', () => {
    const liveProfile = makeNewApiSyncGenerateProfile();
    const req = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'async',
      model: 'studio-image',
      prompt: 'snapshot immutability test',
      size: '1024x1024',
      quality: 'standard',
      n: 2,
      idempotencyKey: 'snap-immut-1',
    });
    expect(req.ok).toBe(true);
    if (!req.ok) return;

    const initialPlan = planMediaQuote({
      request: req.request,
      caller: {},
      profiles: [liveProfile],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(initialPlan.ok).toBe(true);
    if (!initialPlan.ok) return;
    expect(initialPlan.reservedCreditsMicro).toBe(720_000); // 2 * 36 credits

    // Persist snapshot JSON
    const serialized = serializeMediaProfileSnapshot(initialPlan.primary.snapshot);

    // Simulate operator hiking live price 10x after order creation!
    liveProfile.pricing = {
      ...liveProfile.pricing,
      pricingVersion: 99,
      specRates: [
        { size: '1024x1024', quality: 'standard', unitAmount: 400_000 }, // 10x hike
      ],
    };

    // Deserialize old snapshot and settle: MUST still settle at original 36 cr/image!
    const restored = deserializeMediaProfileSnapshot(serialized);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;

    const settled = settleQuoteFromSnapshot(restored.snapshot, {
      deliveredUnits: 2,
    });
    expect(settled.ok).toBe(true);
    if (settled.ok) {
      expect(settled.userChargedCreditsMicro).toBe(720_000);
      expect(settled.releasedCreditsMicro).toBe(0);
    }

    // Meanwhile a brand-new order against the mutated liveProfile gets the new 10x price (7,200,000)
    const newOrderPlan = planMediaQuote({
      request: req.request,
      caller: {},
      profiles: [liveProfile],
      pricingContext: { saleCreditsPerCny: 100, roundingMode: 'half_up' },
    });
    expect(newOrderPlan.ok).toBe(true);
    if (newOrderPlan.ok) {
      expect(newOrderPlan.reservedCreditsMicro).toBe(7_200_000);
    }
  });
});
