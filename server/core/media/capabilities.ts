import { wildcardMatch } from '../pricing.js';
import {
  DEFAULT_MAX_EDIT_IMAGE_BYTES,
  DEFAULT_MAX_EDIT_INPUT_IMAGES,
  DEFAULT_MAX_EDIT_TOTAL_UPLOAD_BYTES,
  DEFAULT_MAX_RESPONSE_BYTES_PER_UNIT,
  DEFAULT_MAX_TOTAL_RESPONSE_BYTES,
  createMediaError,
  type MediaAdapterId,
  type MediaAutoSpecPolicy,
  type MediaContractError,
  type MediaExecutionStrategy,
  type MediaImageMimeType,
  type MediaOperation,
  type MediaPartialDeliveryPolicy,
  type MediaPricingRule,
  type MediaResolvedSpec,
  type MediaUpstreamResponseFormatPolicy,
  type MediaUpstreamSubmitMode,
  type NormalizedMediaRequest,
} from './contracts.js';

export interface MediaEditCapabilitySpec {
  maxInputImages: number;
  maxImageBytes: number;
  maxTotalUploadBytes: number;
  allowedMimeTypes: readonly MediaImageMimeType[];
  supportsMask: boolean;
  maskRequired: boolean;
  maskRequiresAlpha: boolean;
}

export interface MediaVideoCapabilitySpec {
  allowedDurationsSec: readonly number[];
  defaultDurationSec: number;
  allowedResolutions: readonly string[];
  defaultResolution: string;
  supportsAudio: boolean;
  audioDefault: boolean;
  minBillableSec: number;
}

/**
 * Legacy `perRequestCny` fallback compatibility gate:
 * Only applies when explicitly enabled AND requested (size, quality) fall
 * strictly within the whitelisted fixed specifications.
 */
export interface MediaLegacyPerRequestCompat {
  enabled: boolean;
  compatibleSizes: readonly string[];
  compatibleQualities: readonly string[];
  /** Legacy CNY per-unit price (e.g. 0.28 -> 280_000 micro-CNY) */
  perRequestCny: number;
}

export interface ChannelMediaProfile {
  id: string;
  version: number;
  channelId: string;
  channelName?: string;
  channelEnabled?: boolean;
  /** Lower tier / higher priority first when tie-breaking */
  channelTier?: number;
  enabled: boolean;
  /** Last successful verification timestamp; null means unverified (closed by default). */
  verifiedAt: number | null;
  /** Last verification outcome for M5 operator visibility (stored in config_json). */
  lastVerifiedStatus?: 'ok' | 'failed' | null;
  /** Human-readable redacted reason from last verification run. */
  lastVerifiedReason?: string | null;
  entryModel: string;
  upstreamModel: string;
  operation: MediaOperation;
  adapterId: MediaAdapterId;
  credentialGroup: string;
  submitModes: readonly MediaUpstreamSubmitMode[];
  supportsCancel: boolean;
  allowedSizes: readonly string[];
  allowedQualities: readonly string[];
  defaultSize?: string | null;
  defaultQuality?: string | null;
  autoSpecPolicy: MediaAutoSpecPolicy;
  maxBatchN: number;
  partialDeliveryPolicy: MediaPartialDeliveryPolicy;
  supportedResponseFormats: readonly MediaUpstreamResponseFormatPolicy[];
  defaultResponseFormat: MediaUpstreamResponseFormatPolicy;
  maxResponseBytesPerUnit?: number;
  maxTotalResponseBytes?: number;
  editSpec?: MediaEditCapabilitySpec;
  videoSpec?: MediaVideoCapabilitySpec;
  allowedDownloadDomains: readonly string[];
  pricing: MediaPricingRule;
  legacyPerRequestCompat?: MediaLegacyPerRequestCompat;
}

export interface MediaCallerAuthContext {
  /** Sub-key allowed models (empty array means all models allowed for this key) */
  allowedModels?: readonly string[] | null;
  /** Sub-key protocol scopes (empty array means legacy unlimited for non-video protocols) */
  scopes?: readonly string[] | null;
  /** Optional fine-grained media operation allowlist */
  allowedMediaOperations?: readonly MediaOperation[] | null;
  /**
   * Explicit opt-in required for video consumption (Design §4 & Plan M6.2).
   * Empty `scopes: []` MUST NOT implicitly authorize `video_generate`.
   */
  allowVideo?: boolean;
  /** Organization ID if caller is an Org key (rejected on V1 media tasks) */
  orgId?: string | null;
  /** Whether request targets Org BYOK (rejected on V1 media tasks) */
  isByok?: boolean;
}

export type MediaCallerAuthResult =
  | { ok: true }
  | { ok: false; error: MediaContractError };

function isModelAllowedByList(
  allowedModels: readonly string[] | undefined | null,
  model: string,
): boolean {
  if (!Array.isArray(allowedModels) || allowedModels.length === 0) return true;
  return allowedModels.some((pat) => wildcardMatch(pat, model));
}

/**
 * Enforces V1 media authorization boundaries AFTER model alias resolution:
 * 1. Rejects Org & BYOK keys on new media task paths (V1 single-merchant personal scope).
 * 2. Requires explicit `allowVideo: true` for video (never implied by empty `scopes`).
 * 3. Checks `openai-images` scope for image operations (without conflating with video).
 * 4. Checks `allowedModels` on `request.resolvedModel` (blocks alias escalation).
 */
export function authorizeMediaCaller(
  caller: MediaCallerAuthContext,
  request: NormalizedMediaRequest,
  options?: { enforceV1PersonalOnly?: boolean },
): MediaCallerAuthResult {
  const enforcePersonalOnly = options?.enforceV1PersonalOnly !== false;
  if (enforcePersonalOnly && caller.orgId && caller.orgId.trim().length > 0) {
    return {
      ok: false,
      error: createMediaError(
        'org_media_not_supported',
        'Organization API keys are not enabled for V1 media task endpoints.',
      ),
    };
  }
  if (enforcePersonalOnly && caller.isByok) {
    return {
      ok: false,
      error: createMediaError(
        'byok_media_not_supported',
        'BYOK channels are not enabled for V1 media task endpoints.',
      ),
    };
  }

  if (request.operation === 'video_generate') {
    if (caller.allowVideo !== true) {
      return {
        ok: false,
        error: createMediaError(
          'video_scope_denied',
          'This API key does not have explicit video generation permission.',
        ),
      };
    }
  } else {
    const scopes = caller.scopes;
    if (Array.isArray(scopes) && scopes.length > 0 && !scopes.includes('openai-images')) {
      return {
        ok: false,
        error: createMediaError(
          'protocol_scope_denied',
          'API key protocol scopes do not allow image operations ("openai-images").',
        ),
      };
    }
  }

  if (
    Array.isArray(caller.allowedMediaOperations) &&
    caller.allowedMediaOperations.length > 0 &&
    !caller.allowedMediaOperations.includes(request.operation)
  ) {
    return {
      ok: false,
      error: createMediaError(
        'protocol_scope_denied',
        `API key is not permitted to perform media operation "${request.operation}".`,
      ),
    };
  }

  if (!isModelAllowedByList(caller.allowedModels, request.resolvedModel)) {
    return {
      ok: false,
      error: createMediaError(
        'model_not_allowed',
        `API key is not permitted to use model "${request.resolvedModel}".`,
        {
          requestedModel: request.rawRequestedModel,
          resolvedModel: request.resolvedModel,
        },
      ),
    };
  }

  return { ok: true };
}

export interface EligibleMediaProfileMatch {
  profile: ChannelMediaProfile;
  executionStrategy: MediaExecutionStrategy;
  resolvedSpec: MediaResolvedSpec;
  effectiveMaxResponseBytes: number;
}

export interface RejectedMediaProfileMatch {
  profileId: string;
  channelId: string;
  modelMatched: boolean;
  operationMatched: boolean;
  error: MediaContractError;
}

export interface MediaProfileMatchSummary {
  eligible: EligibleMediaProfileMatch[];
  rejected: RejectedMediaProfileMatch[];
  primaryError: MediaContractError | null;
}

function normalizeLowerList(items: readonly string[]): string[] {
  return items.map((v) => v.trim().toLowerCase()).filter(Boolean);
}

/**
 * Evaluates whether a single channel media profile can serve the normalized
 * request. Guarantees zero outbound calls for unsupported edits, masks,
 * response formats, unbounded `auto`, or unverified/disabled profiles.
 */
export function evaluateProfileEligibility(
  profile: ChannelMediaProfile,
  request: NormalizedMediaRequest,
  options?: {
    enableNativeAsync?: boolean;
    requireVerified?: boolean;
  },
):
  | { ok: true; match: EligibleMediaProfileMatch }
  | {
      ok: false;
      modelMatched: boolean;
      operationMatched: boolean;
      error: MediaContractError;
    } {
  const requireVerified = options?.requireVerified !== false;
  const enableNativeAsync = options?.enableNativeAsync !== false;

  if (profile.channelEnabled === false || !profile.enabled) {
    return {
      ok: false,
      modelMatched: false,
      operationMatched: false,
      error: createMediaError(
        'no_eligible_channel',
        `Media profile "${profile.id}" is disabled.`,
      ),
    };
  }

  if (requireVerified && (profile.verifiedAt === null || profile.verifiedAt <= 0)) {
    return {
      ok: false,
      modelMatched: false,
      operationMatched: false,
      error: createMediaError(
        'no_eligible_channel',
        `Media profile "${profile.id}" has not been verified yet.`,
      ),
    };
  }

  const modelMatched = wildcardMatch(profile.entryModel, request.resolvedModel);
  if (!modelMatched) {
    return {
      ok: false,
      modelMatched: false,
      operationMatched: false,
      error: createMediaError(
        'no_eligible_channel',
        `Profile "${profile.id}" does not serve model "${request.resolvedModel}".`,
      ),
    };
  }

  const operationMatched = profile.operation === request.operation;
  if (!operationMatched) {
    return {
      ok: false,
      modelMatched: true,
      operationMatched: false,
      error: createMediaError(
        'unsupported_operation',
        `Profile "${profile.id}" supports "${profile.operation}", not "${request.operation}".`,
      ),
    };
  }

  // Delivery strategy resolution
  let executionStrategy: MediaExecutionStrategy;
  if (request.delivery === 'sync') {
    if (!profile.submitModes.includes('sync')) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_delivery_mode',
          `Profile "${profile.id}" does not support synchronous delivery.`,
        ),
      };
    }
    executionStrategy = 'sync_passthrough';
  } else {
    if (enableNativeAsync && profile.submitModes.includes('native_async')) {
      executionStrategy = 'native_async';
    } else if (profile.submitModes.includes('sync')) {
      executionStrategy = 'async_over_sync';
    } else {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_delivery_mode',
          `Profile "${profile.id}" has no enabled async execution path.`,
        ),
      };
    }
  }

  // Batch & partial-delivery safety guard
  if (request.n > profile.maxBatchN) {
    return {
      ok: false,
      modelMatched: true,
      operationMatched: true,
      error: createMediaError(
        'invalid_media_request',
        `Requested n=${request.n} exceeds profile limit (${profile.maxBatchN}).`,
      ),
    };
  }
  if (
    request.n > 1 &&
    (profile.pricing.meteringMode === 'per_request' ||
      profile.pricing.meteringMode === 'token') &&
    profile.partialDeliveryPolicy === 'single_unit_only'
  ) {
    return {
      ok: false,
      modelMatched: true,
      operationMatched: true,
      error: createMediaError(
        'partial_delivery_unsupported',
        `Profile "${profile.id}" uses "${profile.pricing.meteringMode}" metering without multi-unit partial delivery rules; only n=1 is permitted.`,
      ),
    };
  }

  // Upstream response_format compatibility (handles models that reject `url`)
  let upstreamResponseFormat: MediaUpstreamResponseFormatPolicy;
  if (request.responseFormat !== null) {
    if (!profile.supportedResponseFormats.includes(request.responseFormat)) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_response_format',
          `Profile "${profile.id}" does not support response_format "${request.responseFormat}" (supported: ${profile.supportedResponseFormats.join(', ')}).`,
        ),
      };
    }
    upstreamResponseFormat = request.responseFormat;
  } else {
    upstreamResponseFormat = profile.defaultResponseFormat;
  }

  // Video spec checks
  if (request.operation === 'video_generate') {
    const vSpec = profile.videoSpec;
    if (!vSpec) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_operation',
          `Profile "${profile.id}" is missing video capability specification.`,
        ),
      };
    }
    const durationSec = request.durationSec ?? vSpec.defaultDurationSec;
    if (!vSpec.allowedDurationsSec.includes(durationSec)) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_media_spec',
          `Duration ${durationSec}s is not supported by profile "${profile.id}".`,
        ),
      };
    }
    const allowedResolutions = normalizeLowerList(vSpec.allowedResolutions);
    const resolution = (request.resolution ?? vSpec.defaultResolution)
      .trim()
      .toLowerCase();
    if (!allowedResolutions.includes(resolution)) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_media_spec',
          `Resolution "${resolution}" is not supported by profile "${profile.id}".`,
        ),
      };
    }
    const withAudio = request.withAudio ?? vSpec.audioDefault;
    if (withAudio && !vSpec.supportsAudio) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_media_spec',
          `Profile "${profile.id}" does not support audio generation.`,
        ),
      };
    }

    const perUnit =
      profile.maxResponseBytesPerUnit ?? DEFAULT_MAX_RESPONSE_BYTES_PER_UNIT;
    const totalCap =
      profile.maxTotalResponseBytes ?? DEFAULT_MAX_TOTAL_RESPONSE_BYTES;
    return {
      ok: true,
      match: {
        profile,
        executionStrategy,
        resolvedSpec: {
          size: null,
          quality: null,
          resolution,
          withAudio,
          durationSec,
          n: 1,
          upstreamResponseFormat,
          autoResolvedVia: 'exact',
        },
        effectiveMaxResponseBytes: Math.min(totalCap, perUnit),
      },
    };
  }

  // Image spec checks (size + quality + auto policy)
  const allowedSizes = normalizeLowerList(profile.allowedSizes);
  const allowedQualities = normalizeLowerList(profile.allowedQualities);
  const rawSize = request.size;
  const rawQuality = request.quality;
  const isSizeAuto = rawSize === 'auto';
  const isQualityAuto = rawQuality === 'auto';

  let resolvedSize: string | null = null;
  let resolvedQuality: string | null = null;
  let autoResolvedVia: MediaResolvedSpec['autoResolvedVia'] = 'exact';

  if (isSizeAuto || isQualityAuto) {
    if (profile.autoSpecPolicy === 'reject') {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'auto_unbounded',
          `Profile "${profile.id}" does not permit unbounded "auto" size/quality parameters.`,
        ),
      };
    }
    if (profile.autoSpecPolicy === 'pin_default') {
      autoResolvedVia = 'pin_default';
      resolvedSize = isSizeAuto
        ? (profile.defaultSize?.trim().toLowerCase() ?? null)
        : (rawSize ?? profile.defaultSize?.trim().toLowerCase() ?? null);
      resolvedQuality = isQualityAuto
        ? (profile.defaultQuality?.trim().toLowerCase() ?? null)
        : (rawQuality ?? profile.defaultQuality?.trim().toLowerCase() ?? null);
      if (
        !resolvedSize ||
        !allowedSizes.includes(resolvedSize) ||
        !resolvedQuality ||
        !allowedQualities.includes(resolvedQuality)
      ) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'auto_unbounded',
            `Profile "${profile.id}" pin_default policy lacks valid default size/quality.`,
          ),
        };
      }
    } else {
      // bound_by_max: validate any non-auto side, leave auto dimension as 'auto' for quote engine upper-bound calculation
      autoResolvedVia = 'bound_by_max';
      if (allowedSizes.length === 0 || allowedQualities.length === 0) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'auto_unbounded',
            `Profile "${profile.id}" has empty allowed specs and cannot bound "auto".`,
          ),
        };
      }
      resolvedSize = isSizeAuto
        ? 'auto'
        : (rawSize ?? profile.defaultSize?.trim().toLowerCase() ?? allowedSizes[0]!);
      resolvedQuality = isQualityAuto
        ? 'auto'
        : (rawQuality ??
            profile.defaultQuality?.trim().toLowerCase() ??
            allowedQualities[0]!);
      if (resolvedSize !== 'auto' && !allowedSizes.includes(resolvedSize)) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'unsupported_media_spec',
            `Size "${resolvedSize}" is not allowed on profile "${profile.id}".`,
          ),
        };
      }
      if (
        resolvedQuality !== 'auto' &&
        !allowedQualities.includes(resolvedQuality)
      ) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'unsupported_media_spec',
            `Quality "${resolvedQuality}" is not allowed on profile "${profile.id}".`,
          ),
        };
      }
    }
  } else {
    resolvedSize =
      rawSize ?? profile.defaultSize?.trim().toLowerCase() ?? allowedSizes[0] ?? null;
    resolvedQuality =
      rawQuality ??
      profile.defaultQuality?.trim().toLowerCase() ??
      allowedQualities[0] ??
      null;
    if (!resolvedSize || !allowedSizes.includes(resolvedSize)) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_media_spec',
          `Size "${resolvedSize ?? ''}" is not supported by profile "${profile.id}".`,
        ),
      };
    }
    if (!resolvedQuality || !allowedQualities.includes(resolvedQuality)) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_media_spec',
          `Quality "${resolvedQuality ?? ''}" is not supported by profile "${profile.id}".`,
        ),
      };
    }
  }

  // Image edit & mask checks
  if (request.operation === 'image_edit') {
    const eSpec = profile.editSpec;
    if (!eSpec) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'unsupported_operation',
          `Profile "${profile.id}" does not configure image_edit capabilities.`,
        ),
      };
    }
    const maxInputImages = Math.min(
      DEFAULT_MAX_EDIT_INPUT_IMAGES,
      Math.max(1, eSpec.maxInputImages),
    );
    const maxImageBytes = Math.min(
      DEFAULT_MAX_EDIT_IMAGE_BYTES,
      Math.max(1, eSpec.maxImageBytes),
    );
    const maxTotalBytes = Math.min(
      DEFAULT_MAX_EDIT_TOTAL_UPLOAD_BYTES,
      Math.max(1, eSpec.maxTotalUploadBytes),
    );

    if (request.inputImages.length > maxInputImages) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'invalid_media_request',
          `Input image count (${request.inputImages.length}) exceeds limit (${maxInputImages}).`,
        ),
      };
    }

    let totalBytes = 0;
    for (const img of request.inputImages) {
      if (img.bytes > maxImageBytes) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'payload_too_large',
            `Input image #${img.index} (${img.bytes} bytes) exceeds per-image limit (${maxImageBytes} bytes).`,
          ),
        };
      }
      totalBytes += img.bytes;
      if (!eSpec.allowedMimeTypes.includes(img.mimeType)) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'invalid_media_request',
            `Input image MIME type "${img.mimeType}" is not allowed on profile "${profile.id}".`,
          ),
        };
      }
      if (img.animated) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'invalid_media_request',
            'Animated images are not accepted for V1 image edits.',
          ),
        };
      }
    }

    if (request.hasMask && !eSpec.supportsMask) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'mask_not_supported',
          `Profile "${profile.id}" does not support mask editing.`,
        ),
      };
    }
    if (!request.hasMask && eSpec.maskRequired) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'mask_required',
          `Profile "${profile.id}" requires a mask image for edits.`,
        ),
      };
    }

    if (request.maskAsset) {
      const mask = request.maskAsset;
      if (mask.bytes > maxImageBytes) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'payload_too_large',
            `Mask image (${mask.bytes} bytes) exceeds per-image limit (${maxImageBytes} bytes).`,
          ),
        };
      }
      totalBytes += mask.bytes;
      if (mask.animated) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'invalid_mask_asset',
            'Animated mask images are not supported.',
          ),
        };
      }
      if (eSpec.maskRequiresAlpha && !mask.hasAlpha) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'invalid_mask_asset',
            'Mask image must contain an alpha channel.',
          ),
        };
      }
      const primary = request.inputImages[0];
      if (
        primary &&
        (mask.width !== primary.width || mask.height !== primary.height)
      ) {
        return {
          ok: false,
          modelMatched: true,
          operationMatched: true,
          error: createMediaError(
            'invalid_mask_asset',
            `Mask dimensions (${mask.width}x${mask.height}) must match primary input image (${primary.width}x${primary.height}).`,
          ),
        };
      }
    }

    if (totalBytes > maxTotalBytes) {
      return {
        ok: false,
        modelMatched: true,
        operationMatched: true,
        error: createMediaError(
          'payload_too_large',
          `Total upload size (${totalBytes} bytes) exceeds limit (${maxTotalBytes} bytes).`,
        ),
      };
    }
  }

  const perUnit =
    profile.maxResponseBytesPerUnit ?? DEFAULT_MAX_RESPONSE_BYTES_PER_UNIT;
  const totalCap =
    profile.maxTotalResponseBytes ?? DEFAULT_MAX_TOTAL_RESPONSE_BYTES;
  const effectiveMaxResponseBytes = Math.min(totalCap, perUnit * request.n);

  return {
    ok: true,
    match: {
      profile,
      executionStrategy,
      resolvedSpec: {
        size: resolvedSize,
        quality: resolvedQuality,
        resolution: null,
        withAudio: null,
        durationSec: null,
        n: request.n,
        upstreamResponseFormat,
        autoResolvedVia,
      },
      effectiveMaxResponseBytes,
    },
  };
}

function strategyPreferenceRank(
  delivery: NormalizedMediaRequest['delivery'],
  strategy: MediaExecutionStrategy,
): number {
  if (delivery === 'async') {
    if (strategy === 'native_async') return 0;
    if (strategy === 'async_over_sync') return 1;
    return 2;
  }
  return strategy === 'sync_passthrough' ? 0 : 1;
}

/**
 * Filters all candidate profiles for a request and orders eligible matches by
 * delivery preference (async prefers native_async; sync prefers sync_passthrough)
 * and channel tier.
 */
export function matchEligibleMediaProfiles(
  profiles: readonly ChannelMediaProfile[],
  request: NormalizedMediaRequest,
  options?: {
    enableNativeAsync?: boolean;
    requireVerified?: boolean;
  },
): MediaProfileMatchSummary {
  const eligible: EligibleMediaProfileMatch[] = [];
  const rejected: RejectedMediaProfileMatch[] = [];

  for (const profile of profiles) {
    const res = evaluateProfileEligibility(profile, request, options);
    if (res.ok) {
      eligible.push(res.match);
    } else {
      rejected.push({
        profileId: profile.id,
        channelId: profile.channelId,
        modelMatched: res.modelMatched,
        operationMatched: res.operationMatched,
        error: res.error,
      });
    }
  }

  eligible.sort((a, b) => {
    const stratDiff =
      strategyPreferenceRank(request.delivery, a.executionStrategy) -
      strategyPreferenceRank(request.delivery, b.executionStrategy);
    if (stratDiff !== 0) return stratDiff;
    const tierA = a.profile.channelTier ?? 100;
    const tierB = b.profile.channelTier ?? 100;
    return tierA - tierB;
  });

  let primaryError: MediaContractError | null = null;
  if (eligible.length === 0) {
    // Prefer specific client-fixable errors from model+operation matched profiles
    const opMatched = rejected.filter((r) => r.modelMatched && r.operationMatched);
    if (opMatched.length > 0) {
      primaryError = opMatched[0]!.error;
    } else {
      const modelMatched = rejected.filter((r) => r.modelMatched);
      if (modelMatched.length > 0) {
        primaryError = modelMatched[0]!.error;
      } else {
        primaryError = createMediaError(
          'no_eligible_channel',
          `No eligible media channel found for model "${request.resolvedModel}" and operation "${request.operation}".`,
        );
      }
    }
  }

  return { eligible, rejected, primaryError };
}
