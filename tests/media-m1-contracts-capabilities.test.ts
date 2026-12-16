import { describe, expect, it } from 'vitest';
import {
  authorizeMediaCaller,
  evaluateProfileEligibility,
  matchEligibleMediaProfiles,
} from '../server/core/media/capabilities.js';
import {
  MEDIA_CONTRACT_VERSION,
  MEDIA_ERROR_HTTP_STATUS,
  MEDIA_SNAPSHOT_VERSION,
  canTransitionMediaTaskStatus,
  deserializeMediaProfileSnapshot,
  formatIntString,
  isTerminalMediaTaskStatus,
  normalizeMediaRequestInput,
  parseNonNegativeSafeInt,
  serializeMediaProfileSnapshot,
  toClientTaskStatus,
  type MediaProfileSnapshot,
  type NormalizedImageInputAsset,
} from '../server/core/media/contracts.js';
import {
  makeNewApiSyncEditProfile,
  makeNewApiSyncGenerateProfile,
  makeNewApiVideoSampleProfile,
  makeSub2ApiAsyncEditNoMaskProfile,
  makeSub2ApiAsyncGenerateProfile,
  makeSub2ApiSyncOnlyGenerateProfile,
} from './fixtures/media/pool-profiles.js';

const SAMPLE_PNG_ASSET: NormalizedImageInputAsset = {
  index: 0,
  mimeType: 'image/png',
  bytes: 120_000,
  width: 1024,
  height: 1024,
  hasAlpha: false,
  animated: false,
};

const SAMPLE_ALPHA_MASK: NormalizedImageInputAsset = {
  index: 0,
  mimeType: 'image/png',
  bytes: 60_000,
  width: 1024,
  height: 1024,
  hasAlpha: true,
  animated: false,
};

describe('Media M1.2 — Contracts, State Machine, Serialization & Capabilities', () => {
  it('locks task lifecycle transitions, client status projection, error HTTP statuses, and integer-string money parsing', () => {
    expect(canTransitionMediaTaskStatus('queued', 'submitting')).toBe(true);
    expect(canTransitionMediaTaskStatus('submitting', 'running')).toBe(true);
    expect(canTransitionMediaTaskStatus('running', 'collecting')).toBe(true);
    expect(canTransitionMediaTaskStatus('collecting', 'settling')).toBe(true);
    expect(canTransitionMediaTaskStatus('settling', 'succeeded')).toBe(true);
    expect(canTransitionMediaTaskStatus('submitting', 'reconciling')).toBe(true);
    expect(canTransitionMediaTaskStatus('reconciling', 'failed')).toBe(true);

    // Terminal states are strictly immutable
    expect(isTerminalMediaTaskStatus('succeeded')).toBe(true);
    expect(isTerminalMediaTaskStatus('failed')).toBe(true);
    expect(isTerminalMediaTaskStatus('cancelled')).toBe(true);
    expect(canTransitionMediaTaskStatus('succeeded', 'failed')).toBe(false);
    expect(canTransitionMediaTaskStatus('failed', 'succeeded')).toBe(false);
    expect(canTransitionMediaTaskStatus('cancelled', 'running')).toBe(false);

    // Client status mapping
    expect(toClientTaskStatus('queued')).toEqual({
      status: 'processing',
      phase: 'queued',
    });
    expect(toClientTaskStatus('reconciling')).toEqual({
      status: 'processing',
      phase: 'reconciling',
    });
    expect(toClientTaskStatus('succeeded')).toEqual({
      status: 'completed',
      phase: 'completed',
    });

    // Stable HTTP status mappings (Design §4)
    expect(MEDIA_ERROR_HTTP_STATUS.mask_not_supported).toBe(400);
    expect(MEDIA_ERROR_HTTP_STATUS.org_media_not_supported).toBe(403);
    expect(MEDIA_ERROR_HTTP_STATUS.video_scope_denied).toBe(403);
    expect(MEDIA_ERROR_HTTP_STATUS.media_not_found).toBe(404);
    expect(MEDIA_ERROR_HTTP_STATUS.idempotency_conflict).toBe(409);
    expect(MEDIA_ERROR_HTTP_STATUS.media_expired).toBe(410);
    expect(MEDIA_ERROR_HTTP_STATUS.payload_too_large).toBe(413);
    expect(MEDIA_ERROR_HTTP_STATUS.concurrency_limit_exceeded).toBe(429);
    expect(MEDIA_ERROR_HTTP_STATUS.no_eligible_channel).toBe(503);

    // Wire integer-string parsing (e.g. "300000" = 30 credits)
    expect(parseNonNegativeSafeInt('300000')).toEqual({
      ok: true,
      value: 300_000,
    });
    expect(formatIntString(300_000)).toBe('300000');
    expect(parseNonNegativeSafeInt('300.5').ok).toBe(false);
    expect(parseNonNegativeSafeInt('-10').ok).toBe(false);
    expect(parseNonNegativeSafeInt('1e5').ok).toBe(false);
    expect(parseNonNegativeSafeInt('999999999999999999999').ok).toBe(false);
  });

  it('round-trips cross-version MediaProfileSnapshot JSON and rejects version mismatch or malformed payloads', () => {
    const sample: MediaProfileSnapshot = {
      snapshotVersion: MEDIA_SNAPSHOT_VERSION,
      contractVersion: MEDIA_CONTRACT_VERSION,
      capturedAt: 1765600000000,
      channelId: 'ch_sub2_async',
      profileId: 'prof_sub2_async_gen',
      profileVersion: 1,
      adapterId: 'sub2api-images-async',
      operation: 'image_generate',
      executionStrategy: 'native_async',
      entryModel: 'studio-image',
      upstreamModel: 'studio-image-v2',
      credentialGroup: 'sub2-async-group',
      partialDeliveryPolicy: 'by_delivered_units',
      resolvedSpec: {
        size: '1024x1024',
        quality: 'standard',
        resolution: null,
        withAudio: null,
        durationSec: null,
        n: 1,
        upstreamResponseFormat: 'url',
        autoResolvedVia: 'exact',
      },
      pricing: {
        pricingVersion: 1,
        priceSource: 'independent_sale',
        meteringMode: 'per_image',
        independentUnit: 'credits_micro',
        specRates: [{ size: '1024x1024', quality: 'standard', unitAmount: 300_000 }],
      },
      saleCreditsPerCnyMicro: 1_000_000,
      roundingMode: 'half_up',
      quote: {
        purchaseCostMicroCny: null,
        saleMicroCny: null,
        reservedCreditsMicro: 300_000,
        estimatedSettledCreditsMicro: 300_000,
        exactNumerator: '300000000000',
        remainderUnits: 0,
        tailDiffSubUnits: 0,
        roundingMode: 'half_up',
        tailAccount: 'platform_rounding',
      },
      authorizedMaxCreditsMicro: 300_000,
      maxResponseBytes: 16 * 1024 * 1024,
    };

    const json = serializeMediaProfileSnapshot(sample);
    const parsed = deserializeMediaProfileSnapshot(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.snapshot).toEqual(sample);
    }

    const wrongVer = deserializeMediaProfileSnapshot(
      JSON.stringify({ ...sample, snapshotVersion: 99 }),
    );
    expect(wrongVer.ok).toBe(false);
    expect(deserializeMediaProfileSnapshot('not-json').ok).toBe(false);
  });

  it('resolves model aliases single-pass BEFORE authorization and enforces V1 caller boundaries (org/byok/video/scopes)', () => {
    // 1. Alias resolves single-pass and prevents escalation to disallowed model
    const escNorm = normalizeMediaRequestInput(
      {
        operation: 'image_generate',
        delivery: 'async',
        model: 'cheap-alias',
        prompt: 'lighthouse',
        idempotencyKey: 'idem-1',
      },
      {
        modelAliases: {
          'cheap-alias': 'expensive-pro-image',
          'expensive-pro-image': 'cheap-alias',
        },
        requireIdempotencyKeyForAsync: true,
      },
    );
    expect(escNorm.ok).toBe(true);
    if (!escNorm.ok) return;
    expect(escNorm.request.resolvedModel).toBe('expensive-pro-image');
    expect(escNorm.request.aliasedFromModel).toBe('cheap-alias');

    const escAuth = authorizeMediaCaller(
      { allowedModels: ['cheap-alias'] },
      escNorm.request,
    );
    expect(escAuth.ok).toBe(false);
    if (!escAuth.ok) {
      expect(escAuth.error.code).toBe('model_not_allowed');
      expect(escAuth.error.httpStatus).toBe(403);
    }

    // 2. Org key and BYOK key explicitly rejected with 403 on V1 media endpoints
    const orgAuth = authorizeMediaCaller(
      { orgId: 'org_acme', allowedModels: [] },
      escNorm.request,
    );
    expect(orgAuth.ok).toBe(false);
    if (!orgAuth.ok) {
      expect(orgAuth.error.code).toBe('org_media_not_supported');
      expect(orgAuth.error.httpStatus).toBe(403);
    }

    const byokAuth = authorizeMediaCaller(
      { isByok: true, allowedModels: [] },
      escNorm.request,
    );
    expect(byokAuth.ok).toBe(false);
    if (!byokAuth.ok) {
      expect(byokAuth.error.code).toBe('byok_media_not_supported');
      expect(byokAuth.error.httpStatus).toBe(403);
    }

    // 3. Empty scopes MUST NOT implicitly authorize video_generate (Plan M6.2 / Design §4)
    const videoNorm = normalizeMediaRequestInput({
      operation: 'video_generate',
      delivery: 'async',
      model: 'studio-video',
      prompt: 'waves crashing on lighthouse',
      duration_sec: 5,
      idempotencyKey: 'vid-idem-1',
    });
    expect(videoNorm.ok).toBe(true);
    if (!videoNorm.ok) return;

    const implicitVideoDenied = authorizeMediaCaller(
      { scopes: [] }, // legacy empty scopes = unlimited for chat/image, NEVER for video!
      videoNorm.request,
    );
    expect(implicitVideoDenied.ok).toBe(false);
    if (!implicitVideoDenied.ok) {
      expect(implicitVideoDenied.error.code).toBe('video_scope_denied');
      expect(implicitVideoDenied.error.httpStatus).toBe(403);
    }

    const explicitVideoAllowed = authorizeMediaCaller(
      { scopes: [], allowVideo: true },
      videoNorm.request,
    );
    expect(explicitVideoAllowed.ok).toBe(true);

    // 4. Async missing idempotency key when required -> 400
    const missingIdem = normalizeMediaRequestInput(
      {
        operation: 'image_generate',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'missing key',
      },
      { requireIdempotencyKeyForAsync: true },
    );
    expect(missingIdem.ok).toBe(false);
    if (!missingIdem.ok) {
      expect(missingIdem.error.httpStatus).toBe(400);
    }
  });

  it('never routes image_edit to a generate-only pool, enforces mask/format/size/batch rules, and orders delivery strategies', () => {
    const newApiGen = makeNewApiSyncGenerateProfile();
    const sub2SyncGen = makeSub2ApiSyncOnlyGenerateProfile();
    const sub2AsyncGen = makeSub2ApiAsyncGenerateProfile();
    const newApiEdit = makeNewApiSyncEditProfile();
    const sub2EditNoMask = makeSub2ApiAsyncEditNoMaskProfile();
    const videoProfile = makeNewApiVideoSampleProfile();

    // 1. Generate-only pools MUST NOT match image_edit
    const editReq = normalizeMediaRequestInput({
      operation: 'image_edit',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'replace sky with aurora',
      size: '1024x1024',
      quality: 'standard',
      inputImages: [SAMPLE_PNG_ASSET],
      maskAsset: SAMPLE_ALPHA_MASK,
    });
    expect(editReq.ok).toBe(true);
    if (!editReq.ok) return;

    const onlyGenPools = matchEligibleMediaProfiles(
      [newApiGen, sub2SyncGen, sub2AsyncGen],
      editReq.request,
    );
    expect(onlyGenPools.eligible).toHaveLength(0);
    expect(onlyGenPools.primaryError?.code).toBe('unsupported_operation');
    expect(onlyGenPools.primaryError?.httpStatus).toBe(400);

    // 2. Mask rejected on no-mask profile, accepted on alpha-mask profile
    const noMaskRes = evaluateProfileEligibility(sub2EditNoMask, {
      ...editReq.request,
      delivery: 'async',
    });
    expect(noMaskRes.ok).toBe(false);
    if (!noMaskRes.ok) {
      expect(noMaskRes.error.code).toBe('mask_not_supported');
    }

    const alphaMissingMask = evaluateProfileEligibility(newApiEdit, {
      ...editReq.request,
      maskAsset: { ...SAMPLE_ALPHA_MASK, hasAlpha: false },
    });
    expect(alphaMissingMask.ok).toBe(false);
    if (!alphaMissingMask.ok) {
      expect(alphaMissingMask.error.code).toBe('invalid_mask_asset');
    }

    const dimMismatchMask = evaluateProfileEligibility(newApiEdit, {
      ...editReq.request,
      maskAsset: { ...SAMPLE_ALPHA_MASK, width: 512, height: 512 },
    });
    expect(dimMismatchMask.ok).toBe(false);
    if (!dimMismatchMask.ok) {
      expect(dimMismatchMask.error.code).toBe('invalid_mask_asset');
    }

    const validEdit = evaluateProfileEligibility(newApiEdit, editReq.request);
    expect(validEdit.ok).toBe(true);

    // 3. response_format="url" rejected on b64_json/omit-only pool (gpt-image-1 compatibility)
    const urlGenReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'sync',
      model: 'studio-image',
      prompt: 'lighthouse',
      size: '1024x1024',
      quality: 'standard',
      n: 4,
      response_format: 'url',
    });
    expect(urlGenReq.ok).toBe(true);
    if (!urlGenReq.ok) return;

    const sub2UrlCheck = evaluateProfileEligibility(sub2SyncGen, urlGenReq.request);
    expect(sub2UrlCheck.ok).toBe(false);
    if (!sub2UrlCheck.ok) {
      expect(sub2UrlCheck.error.code).toBe('unsupported_response_format');
    }

    // New-API allows url AND scales maxResponseBytes by n (4 * 15 MiB = 60 MiB > legacy 20 MiB cap)
    const newApiUrlCheck = evaluateProfileEligibility(newApiGen, urlGenReq.request);
    expect(newApiUrlCheck.ok).toBe(true);
    if (newApiUrlCheck.ok) {
      expect(newApiUrlCheck.match.effectiveMaxResponseBytes).toBe(
        60 * 1024 * 1024,
      );
    }

    // 4. Async delivery prefers native_async when enabled, falls back to async_over_sync when disabled
    const asyncGenReq = normalizeMediaRequestInput({
      operation: 'image_generate',
      delivery: 'async',
      model: 'studio-image',
      prompt: 'snow lighthouse',
      size: '1024x1024',
      quality: 'standard',
      idempotencyKey: 'idem-async-pref',
    });
    expect(asyncGenReq.ok).toBe(true);
    if (!asyncGenReq.ok) return;

    const nativeEnabled = matchEligibleMediaProfiles(
      [newApiGen, sub2SyncGen, sub2AsyncGen],
      asyncGenReq.request,
      { enableNativeAsync: true },
    );
    expect(nativeEnabled.eligible[0]?.profile.id).toBe('prof_sub2_async_gen');
    expect(nativeEnabled.eligible[0]?.executionStrategy).toBe('native_async');

    const nativeDisabled = matchEligibleMediaProfiles(
      [sub2AsyncGen],
      asyncGenReq.request,
      { enableNativeAsync: false },
    );
    expect(nativeDisabled.eligible[0]?.executionStrategy).toBe('async_over_sync');

    // 5. Unverified profile is closed by default
    const unverifiedRes = evaluateProfileEligibility(
      makeNewApiSyncGenerateProfile({ verifiedAt: null }),
      asyncGenReq.request,
    );
    expect(unverifiedRes.ok).toBe(false);

    // 6. Video profile rejects unsupported audio / duration
    const badVideoReq = normalizeMediaRequestInput({
      operation: 'video_generate',
      delivery: 'async',
      model: 'studio-video',
      prompt: 'stormy ocean',
      duration_sec: 15,
      idempotencyKey: 'vid-bad-dur',
    });
    expect(badVideoReq.ok).toBe(true);
    if (badVideoReq.ok) {
      const vCheck = evaluateProfileEligibility(videoProfile, badVideoReq.request);
      expect(vCheck.ok).toBe(false);
      if (!vCheck.ok) {
        expect(vCheck.error.code).toBe('unsupported_media_spec');
      }
    }
  });
});
