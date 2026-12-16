import crypto from 'node:crypto';
import type { NormalizedMediaRequest } from './contracts.js';

export const DEFAULT_MEDIA_TRIAL_LIMITS = {
  maxActiveImageTasksPerPrincipal: 2,
  maxActiveVideoTasksPerPrincipal: 1,
  maxGlobalOutboundSlots: 4,
  maxPerChannelOutboundSlots: 4,
  queueDeadlineMs: 5 * 60_000,
  imageExecutionDeadlineMs: 30 * 60_000,
  videoExecutionDeadlineMs: 2 * 60 * 60_000,
  holdAbsoluteDeadlineMs: 24 * 60 * 60_000,
  outputRetentionMs: 24 * 60 * 60_000,
  unlinkedInputRetentionMs: 60 * 60_000,
  defaultLeaseDurationMs: 30_000,
  defaultPollInitialMs: 3_000,
  defaultPollMaxMs: 30_000,
  maxCollectRetries: 3,
} as const;

export function computeIdempotencyHash(
  principalScope: string,
  idempotencyKey: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${principalScope.trim()}\0${idempotencyKey.trim()}`, 'utf8')
    .digest('hex');
}

/**
 * Stable HMAC-SHA256 credential reference for pinning async upstream polling to
 * the exact API key used during submission without storing plaintext keys in
 * `media_attempts` or `media_events`.
 */
export function computeCredentialRef(
  upstreamApiKey: string,
  masterSecret: string,
): string {
  return crypto
    .createHmac('sha256', `media-cred-ref-v1:${masterSecret}`)
    .update(upstreamApiKey.trim(), 'utf8')
    .digest('hex')
    .slice(0, 32);
}

/**
 * Computes canonical request digest covering operation, original caller model,
 * normalized business parameters, ordered input asset SHA-256 hashes, and
 * caller ceiling — explicitly excluding multipart boundaries and live prices.
 */
export function computeMediaRequestDigest(
  request: NormalizedMediaRequest,
  inputAssetSha256s: readonly string[] = [],
  maskAssetSha256: string | null = null,
): string {
  const canonical = {
    v: 1,
    operation: request.operation,
    delivery: request.delivery,
    rawRequestedModel: request.rawRequestedModel,
    prompt: request.prompt,
    n: request.n,
    size: request.size,
    quality: request.quality,
    style: request.style,
    background: request.background,
    outputFormat: request.outputFormat,
    responseFormat: request.responseFormat,
    durationSec: request.durationSec,
    withAudio: request.withAudio,
    resolution: request.resolution,
    maxCreditsMicro: request.maxCreditsMicro,
    inputAssetSha256s: [...inputAssetSha256s],
    maskAssetSha256,
  };
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');
}

/**
 * Computes next poll delay:
 * 1. Honors upstream `retryAfterMs` when provided.
 * 2. Otherwise starts at 3s and grows exponentially with bounded jitter up to 30s.
 * 3. Clamps so `now + delay` does not overshoot `deadlineAt` needlessly.
 */
export function computePollBackoffMs(params: {
  pollCount: number;
  retryAfterMs?: number | null;
  initialMs?: number;
  maxMs?: number;
  /** Deterministic jitter fraction in [0, 1) for tests; defaults to Math.random() */
  jitterSample?: number;
}): number {
  const initialMs = Math.max(
    10,
    Math.trunc(params.initialMs ?? DEFAULT_MEDIA_TRIAL_LIMITS.defaultPollInitialMs),
  );
  const maxMs = Math.max(
    initialMs,
    Math.trunc(params.maxMs ?? DEFAULT_MEDIA_TRIAL_LIMITS.defaultPollMaxMs),
  );

  if (
    typeof params.retryAfterMs === 'number' &&
    Number.isFinite(params.retryAfterMs) &&
    params.retryAfterMs > 0
  ) {
    return Math.min(maxMs, Math.max(10, Math.trunc(params.retryAfterMs)));
  }

  const expStep = Math.min(10, Math.max(0, Math.trunc(params.pollCount)));
  const base = Math.min(maxMs, initialMs * 2 ** expStep);
  const jitterFrac = Math.min(
    0.999999,
    Math.max(0, params.jitterSample ?? Math.random()),
  );
  // +/- 20% jitter centered around base, clamped to [initialMs, maxMs]
  const factor = 0.8 + jitterFrac * 0.4;
  return Math.min(maxMs, Math.max(initialMs, Math.round(base * factor)));
}

/**
 * Encrypted task payload schema persisted in `media_tasks.encrypted_payload`.
 * Cleared automatically whenever a task reaches any terminal status.
 */
export interface MediaTaskEncryptedPayload {
  prompt: string;
  size: string | null;
  quality: string | null;
  style: string | null;
  background: string | null;
  outputFormat: string | null;
  responseFormat: 'url' | 'b64_json' | null;
  durationSec: number | null;
  withAudio: boolean | null;
  resolution: string | null;
  n: number;
  inputAssets: Array<{
    assetId: string;
    objectKey: string;
    mimeType: string;
    seq: number;
  }>;
  maskAsset: {
    assetId: string;
    objectKey: string;
    mimeType: string;
  } | null;
  /** Pending output descriptors waiting for `collecting` stage to download/stage */
  pendingOutputs?: Array<{
    index: number;
    url?: string;
    b64Json?: string;
    mimeType?: string;
    revisedPrompt?: string;
  }>;
  /** Observed usage captured from submit/poll for `settling` stage */
  observedUsage?: {
    deliveredUnits?: number;
    deliveredDurationSec?: number;
    inputTokens?: number;
    outputTokens?: number;
    actualSize?: string;
    actualQuality?: string;
    actualResolution?: string;
    withAudio?: boolean;
  };
}
