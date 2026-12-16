import type { ChannelMediaProfile } from '../../../server/core/media/capabilities.js';

const VERIFIED_TS = 1765600000000;

/**
 * Fixture 1A: New-API Sync Pool — Image Generation (cost_plus_multiplier USD)
 * - 2 priced sizes (1024x1024, 1536x1024) x 2 priced qualities (standard, high)
 * - 4096x4096 is listed in allowedSizes ONLY to exercise unpriced-tier rejection (media_unpriced)
 */
export function makeNewApiSyncGenerateProfile(
  overrides?: Partial<ChannelMediaProfile>,
): ChannelMediaProfile {
  return {
    id: 'prof_newapi_sync_gen',
    version: 1,
    channelId: 'ch_newapi_sync',
    channelName: 'New-API Sync Pool',
    channelTier: 1,
    enabled: true,
    verifiedAt: VERIFIED_TS,
    entryModel: 'studio-image',
    upstreamModel: 'gpt-image-1',
    operation: 'image_generate',
    adapterId: 'relay-images-sync',
    credentialGroup: 'newapi-default',
    submitModes: ['sync'],
    supportsCancel: false,
    allowedSizes: ['1024x1024', '1536x1024', '4096x4096'],
    allowedQualities: ['standard', 'high'],
    defaultSize: '1024x1024',
    defaultQuality: 'standard',
    autoSpecPolicy: 'reject',
    maxBatchN: 4,
    partialDeliveryPolicy: 'by_delivered_units',
    supportedResponseFormats: ['url', 'b64_json'],
    defaultResponseFormat: 'url',
    maxResponseBytesPerUnit: 15 * 1024 * 1024,
    maxTotalResponseBytes: 64 * 1024 * 1024,
    allowedDownloadDomains: ['cdn-a.example.invalid'],
    pricing: {
      pricingVersion: 1,
      priceSource: 'cost_plus_multiplier',
      meteringMode: 'per_image',
      purchaseCurrency: 'USD',
      purchaseFxMicroCnyPerUnit: 7_200_000, // 7.2 CNY/USD
      saleMultiplierMicro: 1_250_000, // 1.25x
      // Note: 4096x4096 intentionally omitted => unpriced tier
      specRates: [
        { size: '1024x1024', quality: 'standard', unitAmount: 40_000 }, // $0.04 => ¥0.288 cost => ¥0.36 sale => 36 credits
        { size: '1024x1024', quality: 'high', unitAmount: 80_000 }, // $0.08 => ¥0.72 sale => 72 credits
        { size: '1536x1024', quality: 'standard', unitAmount: 60_000 }, // $0.06 => ¥0.54 sale => 54 credits
        { size: '1536x1024', quality: 'high', unitAmount: 120_000 }, // $0.12 => ¥1.08 sale => 108 credits
      ],
    },
    ...overrides,
  };
}

/**
 * Fixture 1B: New-API Sync Pool — Image Edit (supports mask with alpha required)
 */
export function makeNewApiSyncEditProfile(
  overrides?: Partial<ChannelMediaProfile>,
): ChannelMediaProfile {
  return {
    id: 'prof_newapi_sync_edit',
    version: 1,
    channelId: 'ch_newapi_sync',
    channelName: 'New-API Sync Pool',
    channelTier: 1,
    enabled: true,
    verifiedAt: VERIFIED_TS,
    entryModel: 'studio-image',
    upstreamModel: 'gpt-image-1',
    operation: 'image_edit',
    adapterId: 'relay-images-sync',
    credentialGroup: 'newapi-default',
    submitModes: ['sync'],
    supportsCancel: false,
    allowedSizes: ['1024x1024', '1536x1024'],
    allowedQualities: ['standard', 'high'],
    defaultSize: '1024x1024',
    defaultQuality: 'standard',
    autoSpecPolicy: 'pin_default',
    maxBatchN: 4,
    partialDeliveryPolicy: 'by_delivered_units',
    supportedResponseFormats: ['url', 'b64_json'],
    defaultResponseFormat: 'b64_json',
    maxResponseBytesPerUnit: 15 * 1024 * 1024,
    maxTotalResponseBytes: 64 * 1024 * 1024,
    editSpec: {
      maxInputImages: 4,
      maxImageBytes: 8 * 1024 * 1024,
      maxTotalUploadBytes: 20 * 1024 * 1024,
      allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
      supportsMask: true,
      maskRequired: false,
      maskRequiresAlpha: true,
    },
    allowedDownloadDomains: ['cdn-a.example.invalid'],
    pricing: {
      pricingVersion: 1,
      priceSource: 'independent_sale',
      meteringMode: 'per_image',
      independentUnit: 'credits_micro',
      specRates: [
        {
          size: '1024x1024',
          quality: 'standard',
          unitAmount: 300_000, // 30 credits
          editAddonAmount: 50_000, // +5 credits for edit
        },
        {
          size: '1024x1024',
          quality: 'high',
          unitAmount: 600_000,
          editAddonAmount: 100_000,
        },
        {
          size: '1536x1024',
          quality: 'standard',
          unitAmount: 450_000,
          editAddonAmount: 50_000,
        },
        {
          size: '1536x1024',
          quality: 'high',
          unitAmount: 900_000,
          editAddonAmount: 100_000,
        },
      ],
    },
    ...overrides,
  };
}

/**
 * Fixture 2: Sub2API Sync-Only Pool — Generation ONLY (NO edit, NO async, b64_json/omit only)
 * Priced cheaper than New-API for 1024x1024/standard (30 credits vs 36 credits)
 */
export function makeSub2ApiSyncOnlyGenerateProfile(
  overrides?: Partial<ChannelMediaProfile>,
): ChannelMediaProfile {
  return {
    id: 'prof_sub2_sync_only_gen',
    version: 1,
    channelId: 'ch_sub2_sync_only',
    channelName: 'Sub2API Sync-Only Pool',
    channelTier: 2,
    enabled: true,
    verifiedAt: VERIFIED_TS,
    entryModel: 'studio-image',
    upstreamModel: 'gpt-image-1',
    operation: 'image_generate',
    adapterId: 'relay-images-sync',
    credentialGroup: 'sub2-sync-group',
    submitModes: ['sync'],
    supportsCancel: false,
    allowedSizes: ['1024x1024', '1536x1024'],
    allowedQualities: ['standard', 'high'],
    defaultSize: '1024x1024',
    defaultQuality: 'standard',
    autoSpecPolicy: 'reject',
    maxBatchN: 4,
    partialDeliveryPolicy: 'by_delivered_units',
    // Models like gpt-image-1 reject response_format="url"
    supportedResponseFormats: ['b64_json', 'omit'],
    defaultResponseFormat: 'omit',
    maxResponseBytesPerUnit: 15 * 1024 * 1024,
    maxTotalResponseBytes: 64 * 1024 * 1024,
    allowedDownloadDomains: [],
    pricing: {
      pricingVersion: 1,
      priceSource: 'independent_sale',
      meteringMode: 'per_image',
      independentUnit: 'credits_micro',
      specRates: [
        { size: '1024x1024', quality: 'standard', unitAmount: 300_000 }, // 30 credits
        { size: '1024x1024', quality: 'high', unitAmount: 600_000 }, // 60 credits
        { size: '1536x1024', quality: 'standard', unitAmount: 450_000 }, // 45 credits
        { size: '1536x1024', quality: 'high', unitAmount: 900_000 }, // 90 credits
      ],
    },
    ...overrides,
  };
}

/**
 * Fixture 3A: Sub2API Async-Enabled Pool — Generation (supports sync + native_async, bound_by_max auto)
 */
export function makeSub2ApiAsyncGenerateProfile(
  overrides?: Partial<ChannelMediaProfile>,
): ChannelMediaProfile {
  return {
    id: 'prof_sub2_async_gen',
    version: 1,
    channelId: 'ch_sub2_async',
    channelName: 'Sub2API Async-Enabled Pool',
    channelTier: 1,
    enabled: true,
    verifiedAt: VERIFIED_TS,
    entryModel: 'studio-image',
    upstreamModel: 'studio-image-v2',
    operation: 'image_generate',
    adapterId: 'sub2api-images-async',
    credentialGroup: 'sub2-async-group',
    submitModes: ['sync', 'native_async'],
    supportsCancel: false,
    allowedSizes: ['1024x1024', '2048x2048'],
    allowedQualities: ['standard', 'high'],
    defaultSize: '1024x1024',
    defaultQuality: 'standard',
    autoSpecPolicy: 'bound_by_max',
    maxBatchN: 4,
    partialDeliveryPolicy: 'by_delivered_units',
    supportedResponseFormats: ['url', 'b64_json'],
    defaultResponseFormat: 'url',
    maxResponseBytesPerUnit: 16 * 1024 * 1024,
    maxTotalResponseBytes: 64 * 1024 * 1024,
    allowedDownloadDomains: ['cdn-c.example.invalid'],
    pricing: {
      pricingVersion: 1,
      priceSource: 'independent_sale',
      meteringMode: 'per_image',
      independentUnit: 'sale_micro_cny',
      specRates: [
        { size: '1024x1024', quality: 'standard', unitAmount: 300_000 }, // ¥0.30 => 30 credits @ 100 cr/CNY
        { size: '1024x1024', quality: 'high', unitAmount: 500_000 }, // ¥0.50 => 50 credits
        { size: '2048x2048', quality: 'standard', unitAmount: 600_000 }, // ¥0.60 => 60 credits
        { size: '2048x2048', quality: 'high', unitAmount: 1_000_000 }, // ¥1.00 => 100 credits
      ],
    },
    ...overrides,
  };
}

/**
 * Fixture 3B: Sub2API Async-Enabled Pool — Edit WITHOUT mask support (tests mask_not_supported)
 */
export function makeSub2ApiAsyncEditNoMaskProfile(
  overrides?: Partial<ChannelMediaProfile>,
): ChannelMediaProfile {
  return {
    id: 'prof_sub2_async_edit_nomask',
    version: 1,
    channelId: 'ch_sub2_async',
    channelName: 'Sub2API Async-Enabled Pool',
    channelTier: 1,
    enabled: true,
    verifiedAt: VERIFIED_TS,
    entryModel: 'studio-image',
    upstreamModel: 'studio-image-edit',
    operation: 'image_edit',
    adapterId: 'sub2api-images-async',
    credentialGroup: 'sub2-async-group',
    submitModes: ['native_async'],
    supportsCancel: false,
    allowedSizes: ['1024x1024'],
    allowedQualities: ['standard'],
    defaultSize: '1024x1024',
    defaultQuality: 'standard',
    autoSpecPolicy: 'reject',
    maxBatchN: 1,
    partialDeliveryPolicy: 'single_unit_only',
    supportedResponseFormats: ['url'],
    defaultResponseFormat: 'url',
    editSpec: {
      maxInputImages: 2,
      maxImageBytes: 8 * 1024 * 1024,
      maxTotalUploadBytes: 16 * 1024 * 1024,
      allowedMimeTypes: ['image/png', 'image/jpeg'],
      supportsMask: false,
      maskRequired: false,
      maskRequiresAlpha: false,
    },
    allowedDownloadDomains: ['cdn-c.example.invalid'],
    pricing: {
      pricingVersion: 1,
      priceSource: 'independent_sale',
      meteringMode: 'per_request',
      independentUnit: 'credits_micro',
      specRates: [{ size: '1024x1024', quality: 'standard', unitAmount: 350_000 }],
    },
    ...overrides,
  };
}

/**
 * Fixture 4: Sample New-API Video Profile (per_second / combo: 12 credits/s + 10 credits audio)
 */
export function makeNewApiVideoSampleProfile(
  overrides?: Partial<ChannelMediaProfile>,
): ChannelMediaProfile {
  return {
    id: 'prof_newapi_video_sample',
    version: 1,
    channelId: 'ch_newapi_video',
    channelName: 'New-API Video Sample Pool',
    channelTier: 1,
    enabled: true,
    verifiedAt: VERIFIED_TS,
    entryModel: 'studio-video',
    upstreamModel: 'kling-v2-text2video',
    operation: 'video_generate',
    adapterId: 'newapi-video',
    credentialGroup: 'newapi-video-group',
    submitModes: ['native_async'],
    supportsCancel: true,
    allowedSizes: [],
    allowedQualities: [],
    autoSpecPolicy: 'reject',
    maxBatchN: 1,
    partialDeliveryPolicy: 'single_unit_only',
    supportedResponseFormats: ['url'],
    defaultResponseFormat: 'url',
    videoSpec: {
      allowedDurationsSec: [5, 10],
      defaultDurationSec: 5,
      allowedResolutions: ['720p', '1080p'],
      defaultResolution: '720p',
      supportsAudio: true,
      audioDefault: false,
      minBillableSec: 5,
    },
    allowedDownloadDomains: ['video-a.example.invalid'],
    pricing: {
      pricingVersion: 1,
      priceSource: 'independent_sale',
      meteringMode: 'per_second',
      independentUnit: 'credits_micro',
      minBillableSec: 5,
      specRates: [
        {
          resolution: '720p',
          unitAmount: 120_000, // 12 credits/sec
          audioAddonAmount: 100_000, // +10 credits flat audio
        },
        {
          resolution: '1080p',
          unitAmount: 200_000, // 20 credits/sec
          audioAddonAmount: 100_000,
        },
      ],
    },
    ...overrides,
  };
}
