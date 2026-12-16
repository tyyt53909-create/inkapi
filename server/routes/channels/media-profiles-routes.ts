import type { Hono } from 'hono';
import { z } from 'zod';
import {
  evaluateProfileEligibility,
  type ChannelMediaProfile,
} from '../../core/media/capabilities.js';
import {
  MAX_MEDIA_IMAGE_BATCH_N,
  MAX_SAFE_MEDIA_CREDITS_MICRO,
  MAX_SAFE_MEDIA_MICRO_CNY,
  normalizeMediaRequestInput,
  type MediaProfileSnapshot,
} from '../../core/media/contracts.js';
import {
  selectActiveCredentialForSubmit,
} from '../../core/media/adapters/credential-resolver.js';
import { executeRelayImagesSync } from '../../core/media/adapters/relay-images-sync.js';
import { submitSub2ApiImagesAsync } from '../../core/media/adapters/sub2api-images-async.js';
import { quoteSingleEligibleProfile } from '../../core/media/quote.js';
import { randomHex } from '../../db/crypto.js';
import { MediaRepository } from '../../db/media/media-repo.js';
import type { ChannelsRouteDeps } from './schemas.js';

const SAFE_DOMAIN_PATTERN_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const mediaOperationSchema = z.enum([
  'image_generate',
  'image_edit',
  'video_generate',
]);
const mediaAdapterIdSchema = z.enum([
  'relay-images-sync',
  'sub2api-images-async',
  'newapi-video',
]);
const mediaSubmitModeSchema = z.enum(['sync', 'native_async']);
const mediaAutoSpecPolicySchema = z.enum([
  'reject',
  'pin_default',
  'bound_by_max',
]);
const mediaPartialDeliveryPolicySchema = z.enum([
  'by_delivered_units',
  'single_unit_only',
  'all_or_nothing',
]);
const mediaResponseFormatPolicySchema = z.enum(['url', 'b64_json', 'omit']);
const mediaImageMimeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp']);

const mediaSpecRateEntrySchema = z.object({
  size: z.string().trim().min(1).max(64).optional(),
  quality: z.string().trim().min(1).max(64).optional(),
  resolution: z.string().trim().min(1).max(64).optional(),
  withAudio: z.boolean().optional(),
  unitAmount: z.number().int().min(0).max(MAX_SAFE_MEDIA_CREDITS_MICRO),
  baseRequestAmount: z
    .number()
    .int()
    .min(0)
    .max(MAX_SAFE_MEDIA_CREDITS_MICRO)
    .optional(),
  audioAddonAmount: z
    .number()
    .int()
    .min(0)
    .max(MAX_SAFE_MEDIA_CREDITS_MICRO)
    .optional(),
  editAddonAmount: z
    .number()
    .int()
    .min(0)
    .max(MAX_SAFE_MEDIA_CREDITS_MICRO)
    .optional(),
});

const mediaTokenRateSpecSchema = z.object({
  inputPerMillionAmount: z
    .number()
    .int()
    .min(0)
    .max(MAX_SAFE_MEDIA_CREDITS_MICRO),
  outputPerMillionAmount: z
    .number()
    .int()
    .min(0)
    .max(MAX_SAFE_MEDIA_CREDITS_MICRO),
  maxOutputTokensPerUnit: z.number().int().min(1).max(10_000_000),
});

export const mediaPricingRuleSchema = z
  .object({
    pricingVersion: z.number().int().min(1).max(1_000_000).default(1),
    priceSource: z.enum([
      'independent_sale',
      'cost_plus_multiplier',
      'legacy_per_request',
    ]),
    meteringMode: z.enum([
      'per_image',
      'per_request',
      'token',
      'per_second',
      'combo',
    ]),
    independentUnit: z.enum(['credits_micro', 'sale_micro_cny']).optional(),
    purchaseCurrency: z.enum(['CNY', 'USD']).optional(),
    purchaseFxMicroCnyPerUnit: z
      .number()
      .int()
      .min(1)
      .max(MAX_SAFE_MEDIA_MICRO_CNY)
      .optional(),
    saleMultiplierMicro: z
      .number()
      .int()
      .min(1)
      .max(100_000_000)
      .optional(),
    specRates: z.array(mediaSpecRateEntrySchema).max(200),
    tokenRates: mediaTokenRateSpecSchema.optional(),
    minBillableSec: z.number().int().min(1).max(3_600).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.priceSource === 'independent_sale' && !rule.independentUnit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'priceSource 为 independent_sale 时必须指定 independentUnit',
        path: ['independentUnit'],
      });
    }
    if (rule.priceSource === 'cost_plus_multiplier') {
      if (!rule.purchaseCurrency) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'priceSource 为 cost_plus_multiplier 时必须指定 purchaseCurrency',
          path: ['purchaseCurrency'],
        });
      }
      if (!rule.purchaseFxMicroCnyPerUnit) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'priceSource 为 cost_plus_multiplier 时必须指定 purchaseFxMicroCnyPerUnit',
          path: ['purchaseFxMicroCnyPerUnit'],
        });
      }
      if (!rule.saleMultiplierMicro) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'priceSource 为 cost_plus_multiplier 时必须指定 saleMultiplierMicro',
          path: ['saleMultiplierMicro'],
        });
      }
    }
    if (
      (rule.meteringMode === 'token' || rule.meteringMode === 'combo') &&
      !rule.tokenRates
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'token 或 combo 计费模式必须配置 tokenRates',
        path: ['tokenRates'],
      });
    }
  });

const mediaEditSpecSchema = z.object({
  maxInputImages: z.number().int().min(1).max(16).default(4),
  maxImageBytes: z.number().int().min(1024).max(32 * 1024 * 1024).default(8 * 1024 * 1024),
  maxTotalUploadBytes: z
    .number()
    .int()
    .min(1024)
    .max(64 * 1024 * 1024)
    .default(20 * 1024 * 1024),
  allowedMimeTypes: z
    .array(mediaImageMimeSchema)
    .min(1)
    .max(3)
    .default(['image/png', 'image/jpeg', 'image/webp']),
  supportsMask: z.boolean().default(false),
  maskRequired: z.boolean().default(false),
  maskRequiresAlpha: z.boolean().default(true),
});

const mediaVideoSpecSchema = z.object({
  allowedDurationsSec: z.array(z.number().int().min(1).max(300)).min(1).max(30),
  defaultDurationSec: z.number().int().min(1).max(300),
  allowedResolutions: z.array(z.string().trim().min(1).max(32)).min(1).max(20),
  defaultResolution: z.string().trim().min(1).max(32),
  supportsAudio: z.boolean().default(false),
  audioDefault: z.boolean().default(false),
  minBillableSec: z.number().int().min(1).max(300).default(1),
});

const mediaLegacyPerRequestCompatSchema = z.object({
  enabled: z.boolean(),
  compatibleSizes: z.array(z.string().trim().min(1).max(64)).max(20),
  compatibleQualities: z.array(z.string().trim().min(1).max(64)).max(20),
  perRequestCny: z.number().positive().max(10_000),
});

const safeDownloadDomainSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((d) => SAFE_DOMAIN_PATTERN_RE.test(d), {
    message: '允许下载域名格式无效（仅支持域名或 *.example.com 通配符）',
  });

export const channelMediaProfileInputSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9_.-]+$/, 'profileId 仅支持字母、数字、下划线、点与短横线')
    .optional(),
  version: z.number().int().min(1).max(1_000_000).optional(),
  enabled: z.boolean().default(true),
  verifiedAt: z.number().int().positive().nullable().optional().default(null),
  lastVerifiedStatus: z.enum(['ok', 'failed']).nullable().optional(),
  lastVerifiedReason: z.string().trim().max(300).nullable().optional(),
  entryModel: z.string().trim().min(1, 'entryModel 不能为空').max(160),
  upstreamModel: z.string().trim().min(1, 'upstreamModel 不能为空').max(160),
  operation: mediaOperationSchema,
  adapterId: mediaAdapterIdSchema,
  credentialGroup: z.string().trim().min(1).max(80).default('default'),
  submitModes: z.array(mediaSubmitModeSchema).min(1).max(2),
  supportsCancel: z.boolean().default(false),
  allowedSizes: z.array(z.string().trim().min(1).max(64)).max(40).default([]),
  allowedQualities: z.array(z.string().trim().min(1).max(64)).max(20).default([]),
  defaultSize: z.string().trim().min(1).max(64).nullable().optional(),
  defaultQuality: z.string().trim().min(1).max(64).nullable().optional(),
  autoSpecPolicy: mediaAutoSpecPolicySchema.default('reject'),
  maxBatchN: z.number().int().min(1).max(MAX_MEDIA_IMAGE_BATCH_N).default(1),
  partialDeliveryPolicy: mediaPartialDeliveryPolicySchema.default('by_delivered_units'),
  supportedResponseFormats: z
    .array(mediaResponseFormatPolicySchema)
    .min(1)
    .max(3),
  defaultResponseFormat: mediaResponseFormatPolicySchema,
  maxResponseBytesPerUnit: z
    .number()
    .int()
    .min(64 * 1024)
    .max(64 * 1024 * 1024)
    .optional(),
  maxTotalResponseBytes: z
    .number()
    .int()
    .min(64 * 1024)
    .max(96 * 1024 * 1024)
    .optional(),
  editSpec: mediaEditSpecSchema.optional(),
  videoSpec: mediaVideoSpecSchema.optional(),
  allowedDownloadDomains: z.array(safeDownloadDomainSchema).max(50).default([]),
  pricing: mediaPricingRuleSchema,
  legacyPerRequestCompat: mediaLegacyPerRequestCompatSchema.optional(),
});

function resolveMediaRepo(deps: ChannelsRouteDeps): MediaRepository | null {
  if (deps.mediaRuntime) return deps.mediaRuntime.mediaRepo;
  if (deps.db) return new MediaRepository(deps.db, '');
  return null;
}

function normalizeProfileRecord(
  channelId: string,
  profileId: string,
  data: z.infer<typeof channelMediaProfileInputSchema>,
  existing: ChannelMediaProfile | null,
): ChannelMediaProfile {
  const version =
    data.version !== undefined
      ? data.version
      : existing
        ? existing.version + 1
        : 1;
  return {
    id: profileId,
    version,
    channelId,
    enabled: data.enabled,
    verifiedAt: data.verifiedAt ?? null,
    ...(data.lastVerifiedStatus !== undefined
      ? { lastVerifiedStatus: data.lastVerifiedStatus }
      : existing?.lastVerifiedStatus !== undefined
        ? { lastVerifiedStatus: existing.lastVerifiedStatus }
        : {}),
    ...(data.lastVerifiedReason !== undefined
      ? { lastVerifiedReason: data.lastVerifiedReason }
      : existing?.lastVerifiedReason !== undefined
        ? { lastVerifiedReason: existing.lastVerifiedReason }
        : {}),
    entryModel: data.entryModel,
    upstreamModel: data.upstreamModel,
    operation: data.operation,
    adapterId: data.adapterId,
    credentialGroup: data.credentialGroup,
    submitModes: Array.from(new Set(data.submitModes)),
    supportsCancel: data.supportsCancel,
    allowedSizes: Array.from(new Set(data.allowedSizes)),
    allowedQualities: Array.from(new Set(data.allowedQualities)),
    ...(data.defaultSize !== undefined ? { defaultSize: data.defaultSize } : {}),
    ...(data.defaultQuality !== undefined
      ? { defaultQuality: data.defaultQuality }
      : {}),
    autoSpecPolicy: data.autoSpecPolicy,
    maxBatchN: data.maxBatchN,
    partialDeliveryPolicy: data.partialDeliveryPolicy,
    supportedResponseFormats: Array.from(new Set(data.supportedResponseFormats)),
    defaultResponseFormat: data.defaultResponseFormat,
    ...(data.maxResponseBytesPerUnit !== undefined
      ? { maxResponseBytesPerUnit: data.maxResponseBytesPerUnit }
      : {}),
    ...(data.maxTotalResponseBytes !== undefined
      ? { maxTotalResponseBytes: data.maxTotalResponseBytes }
      : {}),
    ...(data.editSpec ? { editSpec: data.editSpec } : {}),
    ...(data.videoSpec ? { videoSpec: data.videoSpec } : {}),
    allowedDownloadDomains: Array.from(
      new Set(data.allowedDownloadDomains.map((d) => d.toLowerCase())),
    ),
    pricing: data.pricing,
    ...(data.legacyPerRequestCompat
      ? { legacyPerRequestCompat: data.legacyPerRequestCompat }
      : {}),
  };
}

/**
 * Operator CRUD endpoints for channel media capability profiles (`media_profiles`).
 * Strictly pure DB CRUD — NEVER triggers outbound upstream inference on save or read.
 */
export function registerChannelMediaProfileRoutes(
  router: Hono,
  deps: ChannelsRouteDeps,
): void {
  router.get('/:id/media-profiles', (c) => {
    const channelId = c.req.param('id');
    const channel = deps.repo.getChannelById(channelId);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const mediaRepo = resolveMediaRepo(deps);
    if (!mediaRepo) {
      return c.json({ error: 'unavailable', message: '媒体能力仓库未初始化' }, 500);
    }
    const profiles = mediaRepo.listMediaProfiles({ channelId });
    return c.json({ channelId, profiles });
  });

  router.post('/:id/media-profiles', async (c) => {
    const channelId = c.req.param('id');
    const channel = deps.repo.getChannelById(channelId);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const mediaRepo = resolveMediaRepo(deps);
    if (!mediaRepo) {
      return c.json({ error: 'unavailable', message: '媒体能力仓库未初始化' }, 500);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = channelMediaProfileInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '媒体能力配置无效',
        },
        400,
      );
    }
    const profileId = parsed.data.id ?? `mp_${randomHex(6)}`;
    const existing = mediaRepo.getMediaProfile(profileId);
    if (existing && existing.channelId !== channelId) {
      return c.json(
        {
          error: 'conflict',
          message: `profileId "${profileId}" 已被其他渠道占用`,
        },
        409,
      );
    }
    const profile = normalizeProfileRecord(
      channelId,
      profileId,
      parsed.data,
      existing,
    );
    mediaRepo.upsertMediaProfile(profile);
    return c.json({ profile }, existing ? 200 : 201);
  });

  router.put('/:id/media-profiles/:profileId', async (c) => {
    const channelId = c.req.param('id');
    const profileId = c.req.param('profileId').trim();
    if (!profileId || profileId.length > 80 || !/^[A-Za-z0-9_.-]+$/.test(profileId)) {
      return c.json(
        { error: 'invalid_request', message: 'profileId 格式无效' },
        400,
      );
    }
    const channel = deps.repo.getChannelById(channelId);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const mediaRepo = resolveMediaRepo(deps);
    if (!mediaRepo) {
      return c.json({ error: 'unavailable', message: '媒体能力仓库未初始化' }, 500);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = channelMediaProfileInputSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '媒体能力配置无效',
        },
        400,
      );
    }
    const existing = mediaRepo.getMediaProfile(profileId);
    if (existing && existing.channelId !== channelId) {
      return c.json(
        {
          error: 'conflict',
          message: `profileId "${profileId}" 已被其他渠道占用`,
        },
        409,
      );
    }
    const profile = normalizeProfileRecord(
      channelId,
      profileId,
      parsed.data,
      existing,
    );
    mediaRepo.upsertMediaProfile(profile);
    return c.json({ profile });
  });

  router.delete('/:id/media-profiles/:profileId', (c) => {
    const channelId = c.req.param('id');
    const profileId = c.req.param('profileId').trim();
    const channel = deps.repo.getChannelById(channelId);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const mediaRepo = resolveMediaRepo(deps);
    if (!mediaRepo) {
      return c.json({ error: 'unavailable', message: '媒体能力仓库未初始化' }, 500);
    }
    const deleted = mediaRepo.deleteMediaProfile(channelId, profileId);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '媒体能力配置不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  // M5.1: Pure quote preview for a specific channel media profile (ZERO outbound calls!)
  router.post('/:id/media-profiles/:profileId/quote', async (c) => {
    const channelId = c.req.param('id');
    const profileId = c.req.param('profileId').trim();
    const channel = deps.repo.getChannelById(channelId);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const mediaRepo = resolveMediaRepo(deps);
    if (!mediaRepo || !deps.db) {
      return c.json({ error: 'unavailable', message: '媒体能力仓库未初始化' }, 500);
    }
    const profile = mediaRepo.getMediaProfile(profileId);
    if (!profile || profile.channelId !== channelId) {
      return c.json({ error: 'not_found', message: '媒体能力配置不存在' }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const norm = normalizeMediaRequestInput({
      operation: profile.operation,
      delivery: body.delivery === 'async' ? 'async' : 'sync',
      model: profile.entryModel,
      prompt: typeof body.prompt === 'string' && body.prompt.trim()
        ? body.prompt
        : 'quote preview',
      n: body.n ?? 1,
      size: body.size ?? profile.defaultSize ?? profile.allowedSizes[0],
      quality: body.quality ?? profile.defaultQuality ?? profile.allowedQualities[0],
      response_format: body.response_format,
      inputImages:
        profile.operation === 'image_edit'
          ? [
              {
                index: 0,
                mimeType: 'image/png',
                bytes: 1024,
                width: 64,
                height: 64,
                hasAlpha: true,
                animated: false,
              },
            ]
          : undefined,
      maskAsset:
        profile.operation === 'image_edit' && profile.editSpec?.maskRequired
          ? {
              index: 0,
              mimeType: 'image/png',
              bytes: 1024,
              width: 64,
              height: 64,
              hasAlpha: true,
              animated: false,
            }
          : null,
      hasMask:
        profile.operation === 'image_edit' &&
        Boolean(body.hasMask ?? profile.editSpec?.maskRequired),
    });
    if (!norm.ok) {
      return c.json(
        { error: norm.error.code, message: norm.error.message },
        norm.error.httpStatus as 400,
      );
    }

    const settings = deps.db.getSystemSettingsReadonly();
    const elig = evaluateProfileEligibility(
      { ...profile, enabled: true, channelEnabled: true },
      norm.request,
      {
        enableNativeAsync: settings.media.nativeAsyncEnabled,
        requireVerified: false,
      },
    );
    if (!elig.ok) {
      return c.json(
        { error: elig.error.code, message: elig.error.message },
        elig.error.httpStatus as 400,
      );
    }

    const quoteRes = quoteSingleEligibleProfile({
      match: elig.match,
      request: norm.request,
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      roundingMode: settings.credits.roundingMode,
    });
    if (!quoteRes.ok) {
      return c.json(
        { error: quoteRes.error.code, message: quoteRes.error.message },
        quoteRes.error.httpStatus as 400,
      );
    }

    return c.json({
      ok: true,
      profileId: profile.id,
      operation: profile.operation,
      executionStrategy: elig.match.executionStrategy,
      resolvedSpec: elig.match.resolvedSpec,
      quote: quoteRes.candidate.quote,
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      unitName: settings.credits.unitName,
    });
  });

  // M5.1: Budget-capped operator verification trial (explicit maxCostCny cap!)
  const verifyTrialSchema = z.object({
    maxCostCny: z.number().min(0).max(20).default(1),
    prompt: z.string().trim().min(1).max(300).optional().default('minimal monochrome cube on warm paper'),
    size: z.string().trim().max(64).optional(),
    quality: z.string().trim().max(64).optional(),
  });

  router.post('/:id/media-profiles/:profileId/verify-trial', async (c) => {
    const channelId = c.req.param('id');
    const profileId = c.req.param('profileId').trim();
    const channel = deps.repo.getChannelById(channelId);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const mediaRepo = resolveMediaRepo(deps);
    if (!mediaRepo || !deps.db) {
      return c.json({ error: 'unavailable', message: '媒体能力仓库未初始化' }, 500);
    }
    const profile = mediaRepo.getMediaProfile(profileId);
    if (!profile || profile.channelId !== channelId) {
      return c.json({ error: 'not_found', message: '媒体能力配置不存在' }, 404);
    }
    if (profile.operation === 'video_generate') {
      return c.json(
        { error: 'unsupported_operation', message: '视频试单将在 M6 独立开放' },
        400,
      );
    }

    const body = await c.req.json().catch(() => ({}));
    const parsed = verifyTrialSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '试单参数无效',
        },
        400,
      );
    }

    // Minimal valid 1x1 RGBA PNG for edit verification
    const TINY_RGBA_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const settings = deps.db.getSystemSettingsReadonly();
    const useNativeAsync =
      profile.adapterId === 'sub2api-images-async' &&
      profile.submitModes.includes('native_async') &&
      !profile.submitModes.includes('sync');

    const norm = normalizeMediaRequestInput({
      operation: profile.operation,
      delivery: useNativeAsync ? 'async' : 'sync',
      model: profile.entryModel,
      prompt: parsed.data.prompt,
      n: 1,
      size: parsed.data.size ?? profile.defaultSize ?? profile.allowedSizes[0],
      quality:
        parsed.data.quality ?? profile.defaultQuality ?? profile.allowedQualities[0],
      idempotencyKey: useNativeAsync ? `trial_${randomHex(6)}` : undefined,
      inputImages:
        profile.operation === 'image_edit'
          ? [
              {
                index: 0,
                mimeType: 'image/png',
                bytes: TINY_RGBA_PNG.byteLength,
                width: 1,
                height: 1,
                hasAlpha: true,
                animated: false,
              },
            ]
          : undefined,
      maskAsset:
        profile.operation === 'image_edit' && profile.editSpec?.maskRequired
          ? {
              index: 0,
              mimeType: 'image/png',
              bytes: TINY_RGBA_PNG.byteLength,
              width: 1,
              height: 1,
              hasAlpha: true,
              animated: false,
            }
          : null,
      hasMask:
        profile.operation === 'image_edit' &&
        Boolean(profile.editSpec?.maskRequired),
    });
    if (!norm.ok) {
      return c.json(
        { error: norm.error.code, message: norm.error.message },
        norm.error.httpStatus as 400,
      );
    }

    const elig = evaluateProfileEligibility(
      { ...profile, enabled: true, channelEnabled: true },
      norm.request,
      {
        enableNativeAsync: true,
        requireVerified: false,
      },
    );
    if (!elig.ok) {
      return c.json(
        { error: elig.error.code, message: elig.error.message },
        elig.error.httpStatus as 400,
      );
    }

    const quoteRes = quoteSingleEligibleProfile({
      match: elig.match,
      request: norm.request,
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      roundingMode: settings.credits.roundingMode,
    });
    if (!quoteRes.ok) {
      return c.json(
        { error: quoteRes.error.code, message: quoteRes.error.message },
        quoteRes.error.httpStatus as 400,
      );
    }

    // Strict budget ceiling check BEFORE outbound call!
    const quoteBreakdown = quoteRes.candidate.quote;
    const maxCostMicroCny = Math.round(parsed.data.maxCostCny * 1_000_000);
    const estCostMicroCny =
      quoteBreakdown.saleMicroCny ??
      quoteBreakdown.purchaseCostMicroCny ??
      Math.ceil(
        (quoteBreakdown.reservedCreditsMicro * 1_000_000) /
          Math.max(1, Math.round(settings.credits.saleCreditsPerCny * 10_000)),
      );
    if (estCostMicroCny > maxCostMicroCny) {
      return c.json(
        {
          error: 'trial_budget_exceeded',
          message: `单次试单预估费用 ¥${(estCostMicroCny / 1_000_000).toFixed(4)} 超过预算上限 ¥${parsed.data.maxCostCny.toFixed(4)}，已阻止发单`,
          estimatedCostMicroCny: estCostMicroCny,
          maxCostMicroCny,
        },
        403,
      );
    }

    const picked = selectActiveCredentialForSubmit({
      repo: deps.repo,
      runtime: deps.runtime,
      channelId: channel.id,
      masterSecret: 'trial-verify-ephemeral',
    });
    if (!picked) {
      return c.json(
        { error: 'missing_credential', message: '该渠道未配置可用 API Key' },
        400,
      );
    }

    const now = Date.now();
    const snapshot: MediaProfileSnapshot = {
      snapshotVersion: 1,
      contractVersion: 1,
      capturedAt: now,
      channelId: channel.id,
      profileId: profile.id,
      profileVersion: profile.version,
      adapterId: profile.adapterId,
      operation: profile.operation,
      executionStrategy: elig.match.executionStrategy,
      entryModel: profile.entryModel,
      upstreamModel: profile.upstreamModel,
      credentialGroup: profile.credentialGroup,
      partialDeliveryPolicy: profile.partialDeliveryPolicy,
      resolvedSpec: elig.match.resolvedSpec,
      pricing: profile.pricing,
      saleCreditsPerCnyMicro: Math.round(
        settings.credits.saleCreditsPerCny * 10_000,
      ),
      roundingMode: settings.credits.roundingMode,
      quote: quoteBreakdown,
      authorizedMaxCreditsMicro: quoteBreakdown.reservedCreditsMicro,
      maxResponseBytes: elig.match.effectiveMaxResponseBytes,
    };

    const startedAt = Date.now();
    let ok = false;
    let reason = '';
    let upstreamRequestId: string | null = null;
    let itemCount = 0;

    try {
      if (useNativeAsync) {
        const res = await submitSub2ApiImagesAsync({
          channel: picked.channel,
          apiKey: picked.apiKey,
          snapshot,
          prompt: norm.request.prompt,
          images:
            profile.operation === 'image_edit'
              ? [{ buffer: TINY_RGBA_PNG, mimeType: 'image/png' }]
              : undefined,
          mask:
            profile.operation === 'image_edit' && profile.editSpec?.maskRequired
              ? { buffer: TINY_RGBA_PNG, mimeType: 'image/png' }
              : null,
          timeoutMs: 30_000,
        });
        if (res.kind === 'accepted') {
          ok = true;
          reason = `原生异步已受理 (${res.upstreamTaskId})`;
          upstreamRequestId = res.upstreamRequestId ?? null;
        } else if (res.kind === 'completed') {
          ok = true;
          itemCount = res.items.length;
          reason = `返回 ${res.items.length} 项结果`;
          upstreamRequestId = res.upstreamRequestId ?? null;
        } else {
          reason =
            res.kind === 'rejected_no_charge'
              ? `${res.errorCode}: ${res.message}`
              : res.reason;
        }
      } else {
        const execRes = await executeRelayImagesSync({
          channel: picked.channel,
          apiKey: picked.apiKey,
          snapshot,
          prompt: norm.request.prompt,
          images:
            profile.operation === 'image_edit'
              ? [{ buffer: TINY_RGBA_PNG, mimeType: 'image/png' }]
              : undefined,
          mask:
            profile.operation === 'image_edit' && profile.editSpec?.maskRequired
              ? { buffer: TINY_RGBA_PNG, mimeType: 'image/png' }
              : null,
          timeoutMs: 45_000,
        });
        if (execRes.submitResult.kind === 'completed') {
          ok = true;
          itemCount = execRes.submitResult.items.length;
          reason = `同步返回 ${itemCount} 张有效图片 (${Date.now() - startedAt}ms)`;
          upstreamRequestId = execRes.submitResult.upstreamRequestId ?? null;
        } else if (execRes.submitResult.kind === 'rejected_no_charge') {
          reason = `${execRes.submitResult.errorCode}: ${execRes.submitResult.message}`;
        } else {
          reason =
            execRes.submitResult.kind === 'uncertain'
              ? execRes.submitResult.reason
              : execRes.submitResult.kind;
        }
      }
    } catch (err) {
      reason = err instanceof Error ? err.message : '试单调用异常';
    }

    const finishedAt = Date.now();
    const updatedProfile: ChannelMediaProfile = {
      ...profile,
      verifiedAt: ok ? finishedAt : profile.verifiedAt,
      lastVerifiedStatus: ok ? 'ok' : 'failed',
      lastVerifiedReason: reason.slice(0, 300),
    };
    mediaRepo.upsertMediaProfile(updatedProfile, finishedAt);

    deps.db.recordSecurityAudit({
      actorUserId: c.get('user')?.id ?? 'operator',
      action: ok ? 'media_profile_trial_verified' : 'media_profile_trial_failed',
      targetType: 'channel',
      targetId: channel.id,
      details: {
        profileId: profile.id,
        entryModel: profile.entryModel,
        operation: profile.operation,
        durationMs: finishedAt - startedAt,
        estimatedCostMicroCny: estCostMicroCny,
        reason: reason.slice(0, 200),
      },
    });

    return c.json({
      ok,
      profile: updatedProfile,
      durationMs: finishedAt - startedAt,
      itemCount,
      estimatedCostMicroCny: estCostMicroCny,
      upstreamRequestId,
      reason,
    });
  });
}
