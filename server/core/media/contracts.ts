import {
  CREDIT_SCALE,
  MICRO_CNY_PER_CNY_INT,
  type CreditRoundingMode,
} from '../credits/units.js';
import { resolveApiKeyModelAlias } from '../model-aliases.js';

export const MEDIA_CONTRACT_VERSION = 1 as const;
export const MEDIA_SNAPSHOT_VERSION = 1 as const;

export const MAX_MEDIA_PROMPT_LEN = 32_000;
export const MAX_MEDIA_IMAGE_BATCH_N = 10;
export const DEFAULT_MAX_EDIT_INPUT_IMAGES = 4;
export const DEFAULT_MAX_EDIT_IMAGE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_EDIT_TOTAL_UPLOAD_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_RESPONSE_BYTES_PER_UNIT = 15 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_RESPONSE_BYTES = 64 * 1024 * 1024;

/** ¥1,000,000 in micro-CNY; keeps all intermediate arithmetic safely bounded. */
export const MAX_SAFE_MEDIA_MICRO_CNY = 1_000_000_000_000;
/** 10,000,000,000 credits in credit-micros (well below Number.MAX_SAFE_INTEGER). */
export const MAX_SAFE_MEDIA_CREDITS_MICRO = 100_000_000_000_000;

export { CREDIT_SCALE, MICRO_CNY_PER_CNY_INT };

export type MediaModality = 'image' | 'video';

/**
 * Distinct media operations — NEVER conflate legacy `openai-images` protocol
 * with blanket permission for edits, masks, async execution, or video.
 */
export type MediaOperation = 'image_generate' | 'image_edit' | 'video_generate';

/** Caller-requested delivery mode. */
export type MediaRequestDelivery = 'sync' | 'async';

/** Upstream adapter execution capability. */
export type MediaUpstreamSubmitMode = 'sync' | 'native_async';

/** Concrete execution path selected by capability matching. */
export type MediaExecutionStrategy =
  | 'sync_passthrough'
  | 'async_over_sync'
  | 'native_async';

export type MediaResponseFormat = 'url' | 'b64_json';

/**
 * Upstream response_format handling:
 * - 'url': send `response_format: "url"`
 * - 'b64_json': send `response_format: "b64_json"`
 * - 'omit': omit `response_format` (required by models such as gpt-image-1 that reject url)
 */
export type MediaUpstreamResponseFormatPolicy = 'url' | 'b64_json' | 'omit';

export type MediaImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';
export type MediaVideoMimeType = 'video/mp4' | 'video/webm';

export type MediaAdapterId =
  | 'relay-images-sync'
  | 'sub2api-images-async'
  | 'newapi-video';

export type MediaAutoSpecPolicy = 'reject' | 'pin_default' | 'bound_by_max';

export type MediaPartialDeliveryPolicy =
  | 'by_delivered_units'
  | 'single_unit_only'
  | 'all_or_nothing';

export type MediaCurrencyCode = 'CNY' | 'USD';

/** Mutually exclusive selling-price derivation source (per Design §6). */
export type MediaPricingSource =
  | 'independent_sale'
  | 'cost_plus_multiplier'
  | 'legacy_per_request';

/** Metering models supported by pure M1 quote engine. */
export type MediaMeteringMode =
  | 'per_image'
  | 'per_request'
  | 'token'
  | 'per_second'
  | 'combo';

export type MediaIndependentSaleUnit = 'credits_micro' | 'sale_micro_cny';

export type MediaTaskInternalStatus =
  | 'queued'
  | 'submitting'
  | 'running'
  | 'collecting'
  | 'settling'
  | 'reconciling'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type MediaTaskClientStatus =
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type MediaTaskClientPhase =
  | 'queued'
  | 'submitting'
  | 'running'
  | 'collecting'
  | 'settling'
  | 'reconciling'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type MediaBillingStatus =
  | 'held'
  | 'settled'
  | 'released'
  | 'reconciling';

export const TERMINAL_MEDIA_TASK_STATUSES: ReadonlySet<MediaTaskInternalStatus> =
  new Set(['succeeded', 'failed', 'cancelled']);

export const VALID_MEDIA_TASK_TRANSITIONS: Readonly<
  Record<MediaTaskInternalStatus, readonly MediaTaskInternalStatus[]>
> = {
  queued: ['submitting', 'cancelled', 'failed'],
  submitting: ['running', 'collecting', 'failed', 'reconciling', 'queued'],
  running: ['collecting', 'failed', 'cancelled', 'reconciling'],
  collecting: ['settling', 'reconciling', 'failed'],
  settling: ['succeeded', 'reconciling'],
  reconciling: ['running', 'collecting', 'settling', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export function isTerminalMediaTaskStatus(
  status: MediaTaskInternalStatus,
): boolean {
  return TERMINAL_MEDIA_TASK_STATUSES.has(status);
}

export function canTransitionMediaTaskStatus(
  from: MediaTaskInternalStatus,
  to: MediaTaskInternalStatus,
): boolean {
  return VALID_MEDIA_TASK_TRANSITIONS[from].includes(to);
}

export function toClientTaskStatus(internal: MediaTaskInternalStatus): {
  status: MediaTaskClientStatus;
  phase: MediaTaskClientPhase;
} {
  switch (internal) {
    case 'succeeded':
      return { status: 'completed', phase: 'completed' };
    case 'failed':
      return { status: 'failed', phase: 'failed' };
    case 'cancelled':
      return { status: 'cancelled', phase: 'cancelled' };
    default:
      return { status: 'processing', phase: internal };
  }
}

export type MediaErrorCode =
  | 'invalid_media_request'
  | 'unsupported_operation'
  | 'unsupported_media_spec'
  | 'unsupported_response_format'
  | 'unsupported_delivery_mode'
  | 'mask_not_supported'
  | 'mask_required'
  | 'invalid_mask_asset'
  | 'media_unpriced'
  | 'auto_unbounded'
  | 'partial_delivery_unsupported'
  | 'media_amount_overflow'
  | 'model_not_allowed'
  | 'protocol_scope_denied'
  | 'video_scope_denied'
  | 'org_media_not_supported'
  | 'byok_media_not_supported'
  | 'max_credits_exceeded'
  | 'failover_price_increase_forbidden'
  | 'insufficient_balance'
  | 'budget_limit_exceeded'
  | 'media_not_found'
  | 'idempotency_conflict'
  | 'media_expired'
  | 'payload_too_large'
  | 'concurrency_limit_exceeded'
  | 'no_eligible_channel';

export const MEDIA_ERROR_HTTP_STATUS: Readonly<Record<MediaErrorCode, number>> = {
  invalid_media_request: 400,
  unsupported_operation: 400,
  unsupported_media_spec: 400,
  unsupported_response_format: 400,
  unsupported_delivery_mode: 400,
  mask_not_supported: 400,
  mask_required: 400,
  invalid_mask_asset: 400,
  media_unpriced: 400,
  auto_unbounded: 400,
  partial_delivery_unsupported: 400,
  media_amount_overflow: 400,
  model_not_allowed: 403,
  protocol_scope_denied: 403,
  video_scope_denied: 403,
  org_media_not_supported: 403,
  byok_media_not_supported: 403,
  max_credits_exceeded: 403,
  failover_price_increase_forbidden: 403,
  insufficient_balance: 402,
  budget_limit_exceeded: 429,
  media_not_found: 404,
  idempotency_conflict: 409,
  media_expired: 410,
  payload_too_large: 413,
  concurrency_limit_exceeded: 429,
  no_eligible_channel: 503,
};

export interface MediaContractError {
  code: MediaErrorCode;
  httpStatus: number;
  message: string;
  details?: Record<string, unknown>;
}

export function createMediaError(
  code: MediaErrorCode,
  message: string,
  details?: Record<string, unknown>,
): MediaContractError {
  return {
    code,
    httpStatus: MEDIA_ERROR_HTTP_STATUS[code],
    message,
    ...(details ? { details } : {}),
  };
}

const NON_NEGATIVE_INT_STRING_RE = /^(?:0|[1-9]\d*)$/;

/**
 * Parses a non-negative integer transmitted as either a decimal string
 * (preferred wire format, e.g. `"300000"`) or a safe JS integer. Rejects
 * floats, negative values, scientific notation, and values above `maxSafe`.
 */
export function parseNonNegativeSafeInt(
  raw: unknown,
  maxSafe: number = MAX_SAFE_MEDIA_CREDITS_MICRO,
): { ok: true; value: number } | { ok: false; message: string } {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!NON_NEGATIVE_INT_STRING_RE.test(trimmed)) {
      return {
        ok: false,
        message: `Expected non-negative integer string, received "${raw}".`,
      };
    }
    const big = BigInt(trimmed);
    if (big > BigInt(maxSafe)) {
      return {
        ok: false,
        message: `Integer value ${trimmed} exceeds maximum safe limit (${maxSafe}).`,
      };
    }
    return { ok: true, value: Number(big) };
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      return {
        ok: false,
        message: `Expected non-negative safe integer, received ${String(raw)}.`,
      };
    }
    if (raw > maxSafe) {
      return {
        ok: false,
        message: `Integer value ${raw} exceeds maximum safe limit (${maxSafe}).`,
      };
    }
    return { ok: true, value: raw };
  }
  return {
    ok: false,
    message: 'Expected non-negative integer or integer string.',
  };
}

export function formatIntString(value: number | bigint): string {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeError(`Expected non-negative bigint, got ${value}`);
    }
    return value.toString(10);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Expected non-negative safe integer, got ${value}`);
  }
  return String(value);
}

export function getModalityForOperation(
  operation: MediaOperation,
): MediaModality {
  return operation === 'video_generate' ? 'video' : 'image';
}

export interface NormalizedImageInputAsset {
  index: number;
  mimeType: MediaImageMimeType;
  bytes: number;
  width: number;
  height: number;
  hasAlpha: boolean;
  animated: boolean;
  sha256?: string;
}

export interface RawMediaRequestInput {
  operation: MediaOperation;
  delivery: MediaRequestDelivery;
  model: unknown;
  prompt: unknown;
  n?: unknown;
  size?: unknown;
  quality?: unknown;
  style?: unknown;
  background?: unknown;
  output_format?: unknown;
  response_format?: unknown;
  inputImages?: readonly NormalizedImageInputAsset[];
  maskAsset?: NormalizedImageInputAsset | null;
  hasMask?: boolean;
  duration_sec?: unknown;
  with_audio?: unknown;
  resolution?: unknown;
  estimatedInputTokens?: number;
  estimatedOutputTokensPerUnit?: number | null;
  max_credits_micro?: unknown;
  idempotencyKey?: unknown;
}

export interface NormalizedMediaRequest {
  contractVersion: typeof MEDIA_CONTRACT_VERSION;
  operation: MediaOperation;
  modality: MediaModality;
  delivery: MediaRequestDelivery;
  rawRequestedModel: string;
  resolvedModel: string;
  aliasedFromModel: string | null;
  prompt: string;
  n: number;
  size: string | null;
  quality: string | null;
  style: string | null;
  background: string | null;
  outputFormat: string | null;
  responseFormat: MediaResponseFormat | null;
  inputImages: readonly NormalizedImageInputAsset[];
  hasMask: boolean;
  maskAsset: NormalizedImageInputAsset | null;
  durationSec: number | null;
  withAudio: boolean | null;
  resolution: string | null;
  estimatedInputTokens: number;
  estimatedOutputTokensPerUnit: number | null;
  maxCreditsMicro: number | null;
  idempotencyKey: string | null;
}

function normalizeOptionalShortString(
  raw: unknown,
  field: string,
  maxLen = 120,
): { ok: true; value: string | null } | { ok: false; error: MediaContractError } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        `"${field}" must be a string.`,
      ),
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > maxLen) {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        `"${field}" exceeds maximum length (${maxLen} chars).`,
      ),
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Normalizes and validates a media request input, resolving single-pass sub-key
 * model aliases BEFORE downstream authorization and capability checks.
 */
export function normalizeMediaRequestInput(
  raw: RawMediaRequestInput,
  options?: {
    modelAliases?: Record<string, string> | null;
    requireIdempotencyKeyForAsync?: boolean;
  },
):
  | { ok: true; request: NormalizedMediaRequest }
  | { ok: false; error: MediaContractError } {
  const validOps: ReadonlySet<string> = new Set([
    'image_generate',
    'image_edit',
    'video_generate',
  ]);
  if (!validOps.has(raw.operation)) {
    return {
      ok: false,
      error: createMediaError(
        'unsupported_operation',
        `Unsupported media operation "${String(raw.operation)}".`,
      ),
    };
  }
  if (raw.delivery !== 'sync' && raw.delivery !== 'async') {
    return {
      ok: false,
      error: createMediaError(
        'unsupported_delivery_mode',
        `Unsupported delivery mode "${String(raw.delivery)}".`,
      ),
    };
  }
  if (typeof raw.model !== 'string' || !raw.model.trim()) {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        '"model" must be a non-empty string.',
      ),
    };
  }
  if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        '"prompt" must be a non-empty string.',
      ),
    };
  }
  if (raw.prompt.length > MAX_MEDIA_PROMPT_LEN) {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        `"prompt" exceeds maximum length (${MAX_MEDIA_PROMPT_LEN} chars).`,
      ),
    };
  }

  const rawRequestedModel = raw.model.trim();
  const aliasRes = resolveApiKeyModelAlias(
    rawRequestedModel,
    options?.modelAliases,
  );
  const resolvedModel = aliasRes.resolvedModel;
  const aliasedFromModel = aliasRes.aliasedFrom;

  const modality = getModalityForOperation(raw.operation);

  let n = 1;
  if (raw.n !== undefined && raw.n !== null) {
    if (
      typeof raw.n !== 'number' ||
      !Number.isInteger(raw.n) ||
      raw.n < 1 ||
      raw.n > MAX_MEDIA_IMAGE_BATCH_N
    ) {
      return {
        ok: false,
        error: createMediaError(
          'invalid_media_request',
          `"n" must be an integer between 1 and ${MAX_MEDIA_IMAGE_BATCH_N}.`,
        ),
      };
    }
    if (modality === 'video' && raw.n !== 1) {
      return {
        ok: false,
        error: createMediaError(
          'invalid_media_request',
          'Video generation only supports n = 1.',
        ),
      };
    }
    n = raw.n;
  }

  let responseFormat: MediaResponseFormat | null = null;
  if (raw.response_format !== undefined && raw.response_format !== null) {
    if (raw.response_format !== 'url' && raw.response_format !== 'b64_json') {
      return {
        ok: false,
        error: createMediaError(
          'unsupported_response_format',
          '"response_format" must be "url" or "b64_json".',
        ),
      };
    }
    responseFormat = raw.response_format;
  }

  const sizeRes = normalizeOptionalShortString(raw.size, 'size');
  if (!sizeRes.ok) return sizeRes;
  const qualityRes = normalizeOptionalShortString(raw.quality, 'quality');
  if (!qualityRes.ok) return qualityRes;
  const styleRes = normalizeOptionalShortString(raw.style, 'style');
  if (!styleRes.ok) return styleRes;
  const bgRes = normalizeOptionalShortString(raw.background, 'background');
  if (!bgRes.ok) return bgRes;
  const outFmtRes = normalizeOptionalShortString(
    raw.output_format,
    'output_format',
  );
  if (!outFmtRes.ok) return outFmtRes;
  const resolutionRes = normalizeOptionalShortString(
    raw.resolution,
    'resolution',
  );
  if (!resolutionRes.ok) return resolutionRes;

  let durationSec: number | null = null;
  if (raw.duration_sec !== undefined && raw.duration_sec !== null) {
    if (
      typeof raw.duration_sec !== 'number' ||
      !Number.isInteger(raw.duration_sec) ||
      raw.duration_sec <= 0 ||
      raw.duration_sec > 600
    ) {
      return {
        ok: false,
        error: createMediaError(
          'invalid_media_request',
          '"duration_sec" must be a positive integer up to 600.',
        ),
      };
    }
    durationSec = raw.duration_sec;
  }

  let withAudio: boolean | null = null;
  if (raw.with_audio !== undefined && raw.with_audio !== null) {
    if (typeof raw.with_audio !== 'boolean') {
      return {
        ok: false,
        error: createMediaError(
          'invalid_media_request',
          '"with_audio" must be a boolean.',
        ),
      };
    }
    withAudio = raw.with_audio;
  }

  let maxCreditsMicro: number | null = null;
  if (raw.max_credits_micro !== undefined && raw.max_credits_micro !== null) {
    const parsedMax = parseNonNegativeSafeInt(
      raw.max_credits_micro,
      MAX_SAFE_MEDIA_CREDITS_MICRO,
    );
    if (!parsedMax.ok) {
      return {
        ok: false,
        error: createMediaError(
          'invalid_media_request',
          `"max_credits_micro" invalid: ${parsedMax.message}`,
        ),
      };
    }
    maxCreditsMicro = parsedMax.value;
  }

  const idemRes = normalizeOptionalShortString(
    raw.idempotencyKey,
    'Idempotency-Key',
    128,
  );
  if (!idemRes.ok) return idemRes;
  if (
    raw.delivery === 'async' &&
    options?.requireIdempotencyKeyForAsync &&
    !idemRes.value
  ) {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        'Async media submission requires an "Idempotency-Key" header.',
      ),
    };
  }

  const inputImages = Array.isArray(raw.inputImages) ? [...raw.inputImages] : [];
  const maskAsset = raw.maskAsset ?? null;
  const hasMask = Boolean(raw.hasMask || maskAsset !== null);

  if (raw.operation === 'image_edit' && inputImages.length === 0) {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        'Image edit requires at least one input image.',
      ),
    };
  }
  if (raw.operation !== 'image_edit' && hasMask) {
    return {
      ok: false,
      error: createMediaError(
        'mask_not_supported',
        `Operation "${raw.operation}" does not accept a mask.`,
      ),
    };
  }

  const estimatedInputTokens =
    typeof raw.estimatedInputTokens === 'number' &&
    Number.isFinite(raw.estimatedInputTokens) &&
    raw.estimatedInputTokens >= 0
      ? Math.trunc(raw.estimatedInputTokens)
      : Math.max(1, Math.ceil(Buffer.byteLength(raw.prompt, 'utf8') / 3));

  const estimatedOutputTokensPerUnit =
    typeof raw.estimatedOutputTokensPerUnit === 'number' &&
    Number.isFinite(raw.estimatedOutputTokensPerUnit) &&
    raw.estimatedOutputTokensPerUnit >= 0
      ? Math.trunc(raw.estimatedOutputTokensPerUnit)
      : null;

  return {
    ok: true,
    request: {
      contractVersion: MEDIA_CONTRACT_VERSION,
      operation: raw.operation,
      modality,
      delivery: raw.delivery,
      rawRequestedModel,
      resolvedModel,
      aliasedFromModel,
      prompt: raw.prompt,
      n,
      size: sizeRes.value ? sizeRes.value.toLowerCase() : null,
      quality: qualityRes.value ? qualityRes.value.toLowerCase() : null,
      style: styleRes.value,
      background: bgRes.value,
      outputFormat: outFmtRes.value ? outFmtRes.value.toLowerCase() : null,
      responseFormat,
      inputImages,
      hasMask,
      maskAsset,
      durationSec,
      withAudio,
      resolution: resolutionRes.value ? resolutionRes.value.toLowerCase() : null,
      estimatedInputTokens,
      estimatedOutputTokensPerUnit,
      maxCreditsMicro,
      idempotencyKey: idemRes.value,
    },
  };
}

// ============================================================================
// Adapter Return Contracts (Pure protocol boundary — no billing / failover)
// ============================================================================

export interface MediaOutputItemDescriptor {
  index: number;
  url?: string;
  b64Json?: string;
  mimeType?: MediaImageMimeType | MediaVideoMimeType;
  revisedPrompt?: string;
}

export interface MediaObservedUsage {
  deliveredUnits?: number;
  deliveredDurationSec?: number;
  inputTokens?: number;
  outputTokens?: number;
  actualSize?: string;
  actualQuality?: string;
  actualResolution?: string;
  withAudio?: boolean;
}

export interface MediaUpstreamCostEvidence {
  currency: MediaCurrencyCode;
  rawCostMicro: number;
  upstreamBillId?: string | null;
  source: 'response_receipt' | 'bill_lookup' | 'profile_table';
}

export type MediaAdapterSubmitResult =
  | {
      kind: 'completed';
      items: readonly MediaOutputItemDescriptor[];
      usage?: MediaObservedUsage;
      upstreamRequestId?: string | null;
      upstreamCost?: MediaUpstreamCostEvidence | null;
    }
  | {
      kind: 'accepted';
      upstreamTaskId: string;
      pollAfterMs?: number | null;
      upstreamRequestId?: string | null;
    }
  | {
      kind: 'rejected_no_charge';
      statusCode: number;
      errorCode: string;
      message: string;
      retryable: boolean;
    }
  | {
      kind: 'uncertain';
      reason: string;
      upstreamRequestId?: string | null;
    };

export type MediaAdapterPollResult =
  | {
      kind: 'processing';
      progressPct: number | null;
      pollAfterMs?: number | null;
    }
  | {
      kind: 'completed';
      items: readonly MediaOutputItemDescriptor[];
      usage?: MediaObservedUsage;
      upstreamCost?: MediaUpstreamCostEvidence | null;
    }
  | {
      kind: 'failed';
      errorCode: string;
      message: string;
      confirmedNoDelivery: boolean;
    }
  | {
      kind: 'uncertain';
      reason: string;
      statusCode?: number;
    };

export type MediaAdapterCancelResult =
  | { kind: 'cancelled' }
  | { kind: 'already_completed' }
  | { kind: 'unsupported' }
  | { kind: 'uncertain'; reason: string };

// ============================================================================
// Pricing & Snapshot Contracts (Stored on media_tasks.profile_snapshot_json)
// ============================================================================

/**
 * Explicit spec dimension pricing entry.
 * All monetary amounts are non-negative integers in the rule's native unit:
 * - For `cost_plus_multiplier`: micro-units of `purchaseCurrency` (1 USD = 1_000_000, 1 CNY = 1_000_000)
 * - For `independent_sale` with `independentUnit: 'sale_micro_cny'`: micro-CNY
 * - For `independent_sale` with `independentUnit: 'credits_micro'`: credit-micros (1 credit = 10_000)
 */
export interface MediaSpecRateEntry {
  /** Image size (e.g. '1024x1024', '1536x1024') or '*' when not applicable */
  size?: string;
  /** Image quality tier (e.g. 'standard', 'high') or '*' when not applicable */
  quality?: string;
  /** Video resolution (e.g. '720p', '1080p') */
  resolution?: string;
  /** Video audio switch; omit if same rate or combined via audioAddonAmount */
  withAudio?: boolean;
  /** Per-image / per-request / per-second base rate in rule native integer units */
  unitAmount: number;
  /** Optional flat request base fee (used in combo mode) */
  baseRequestAmount?: number;
  /** Optional flat audio addon (used in per_second / combo video mode) */
  audioAddonAmount?: number;
  /** Optional edit/mask surcharge per unit or request */
  editAddonAmount?: number;
}

export interface MediaTokenRateSpec {
  /** Price per 1,000,000 input tokens in rule native integer units */
  inputPerMillionAmount: number;
  /** Price per 1,000,000 output tokens in rule native integer units */
  outputPerMillionAmount: number;
  /** Worst-case output token cap per generated unit (required for finite pre-flight hold) */
  maxOutputTokensPerUnit: number;
}

export interface MediaPricingRule {
  pricingVersion: number;
  priceSource: MediaPricingSource;
  meteringMode: MediaMeteringMode;
  /** Required when priceSource === 'independent_sale' */
  independentUnit?: MediaIndependentSaleUnit;
  /** Required when priceSource === 'cost_plus_multiplier' */
  purchaseCurrency?: MediaCurrencyCode;
  /** Integer micro-CNY per 1 unit of purchaseCurrency (e.g. 7_200_000 for 1 USD = 7.2 CNY; 1_000_000 for CNY) */
  purchaseFxMicroCnyPerUnit?: number;
  /** Integer multiplier scaled by 1,000,000 (1_000_000 = 1.0x, 1_500_000 = 1.5x). Applied ONCE. */
  saleMultiplierMicro?: number;
  /** Spec dimension matrix; any requested spec without a matching entry MUST fail with `media_unpriced`. */
  specRates: readonly MediaSpecRateEntry[];
  /** Token component used by `token` or `combo` metering modes */
  tokenRates?: MediaTokenRateSpec;
  /** Minimum billable seconds for `per_second` / video `combo` */
  minBillableSec?: number;
}

export interface MediaResolvedSpec {
  size: string | null;
  quality: string | null;
  /** Worst-case spec recorded when autoResolvedVia === 'bound_by_max' (fallback if upstream omits actual spec). */
  boundedFallbackSize?: string | null;
  boundedFallbackQuality?: string | null;
  resolution: string | null;
  withAudio: boolean | null;
  durationSec: number | null;
  n: number;
  upstreamResponseFormat: MediaUpstreamResponseFormatPolicy;
  autoResolvedVia: 'exact' | 'pin_default' | 'bound_by_max';
}

export interface MediaQuoteBreakdown {
  /** Purchase cost upper bound in micro-CNY (null when unknown / independent without cost table) */
  purchaseCostMicroCny: number | null;
  /** Sale price before credit conversion in micro-CNY (null when independent_sale is directly in credits_micro) */
  saleMicroCny: number | null;
  /** Pre-flight reservation in credit-micros (ALWAYS rounded up with ceil) */
  reservedCreditsMicro: number;
  /** Exact settled credits if delivered equals requested under locked roundingMode */
  estimatedSettledCreditsMicro: number;
  /** Exact BigInt numerator string before dividing by 1,000,000 (auditability) */
  exactNumerator: string;
  /** Remainder units in [0, 999_999] */
  remainderUnits: number;
  /** Signed rounding diff in sub-units (allocated to platform_rounding) */
  tailDiffSubUnits: number;
  roundingMode: CreditRoundingMode;
  tailAccount: 'platform_rounding';
}

/**
 * Immutable, redacted snapshot persisted on `media_tasks.profile_snapshot_json`.
 * Contains zero secrets/API keys and allows deterministic re-settlement even
 * after live channel pricing or profile settings change.
 */
export interface MediaProfileSnapshot {
  snapshotVersion: typeof MEDIA_SNAPSHOT_VERSION;
  contractVersion: typeof MEDIA_CONTRACT_VERSION;
  capturedAt: number;
  channelId: string;
  profileId: string;
  profileVersion: number;
  adapterId: MediaAdapterId;
  operation: MediaOperation;
  executionStrategy: MediaExecutionStrategy;
  entryModel: string;
  upstreamModel: string;
  credentialGroup: string;
  partialDeliveryPolicy: MediaPartialDeliveryPolicy;
  resolvedSpec: MediaResolvedSpec;
  pricing: MediaPricingRule;
  saleCreditsPerCnyMicro: number;
  roundingMode: CreditRoundingMode;
  quote: MediaQuoteBreakdown;
  authorizedMaxCreditsMicro: number;
  maxResponseBytes: number;
}

/** Redacted JSON serialization for cross-version persistence on media_tasks. */
export function serializeMediaProfileSnapshot(
  snapshot: MediaProfileSnapshot,
): string {
  return JSON.stringify(snapshot);
}

export function deserializeMediaProfileSnapshot(
  rawJson: string,
):
  | { ok: true; snapshot: MediaProfileSnapshot }
  | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, message: 'Invalid media profile snapshot JSON.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'Media profile snapshot must be an object.' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.snapshotVersion !== MEDIA_SNAPSHOT_VERSION) {
    return {
      ok: false,
      message: `Unsupported media profile snapshotVersion: ${String(obj.snapshotVersion)}`,
    };
  }
  if (obj.contractVersion !== MEDIA_CONTRACT_VERSION) {
    return {
      ok: false,
      message: `Unsupported media contractVersion: ${String(obj.contractVersion)}`,
    };
  }
  if (
    typeof obj.channelId !== 'string' ||
    !obj.channelId.trim() ||
    typeof obj.profileId !== 'string' ||
    !obj.profileId.trim() ||
    typeof obj.upstreamModel !== 'string' ||
    !obj.upstreamModel.trim()
  ) {
    return {
      ok: false,
      message: 'Media profile snapshot missing required identity fields.',
    };
  }
  if (
    !obj.pricing ||
    typeof obj.pricing !== 'object' ||
    !obj.quote ||
    typeof obj.quote !== 'object' ||
    !obj.resolvedSpec ||
    typeof obj.resolvedSpec !== 'object'
  ) {
    return {
      ok: false,
      message: 'Media profile snapshot missing pricing/quote/resolvedSpec.',
    };
  }
  if (
    typeof obj.saleCreditsPerCnyMicro !== 'number' ||
    !Number.isSafeInteger(obj.saleCreditsPerCnyMicro) ||
    obj.saleCreditsPerCnyMicro <= 0
  ) {
    return {
      ok: false,
      message: 'Media profile snapshot has invalid saleCreditsPerCnyMicro.',
    };
  }
  if (
    typeof obj.authorizedMaxCreditsMicro !== 'number' ||
    !Number.isSafeInteger(obj.authorizedMaxCreditsMicro) ||
    obj.authorizedMaxCreditsMicro < 0
  ) {
    return {
      ok: false,
      message: 'Media profile snapshot has invalid authorizedMaxCreditsMicro.',
    };
  }
  return { ok: true, snapshot: parsed as MediaProfileSnapshot };
}
