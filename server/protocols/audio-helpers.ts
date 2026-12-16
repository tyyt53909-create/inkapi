import crypto from 'node:crypto';
import type { Context } from 'hono';
import { isClientIpAllowed } from '../core/key-pool-and-ip.js';
import {
  extractClientApiKey,
  formatProtocolError,
  type ProxyDeps,
} from '../core/proxy/headers.js';
import { checkOrgPreFlightUploadAdmission } from '../core/orgs/proxy-hooks.js';
import {
  getWalletSpendableMicro,
  type ApiKeyRecord,
} from '../db/repositories.js';
import { getSubscriptionRepository } from '../db/subscription-repo.js';
import { getClientIp } from '../routes/auth.js';

export const MAX_SPEECH_INPUT_CHARS = 4_096;
export const MAX_SPEECH_BODY_BYTES = 64 * 1024;
export const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_AUDIO_RESPONSE_BYTES = 25 * 1024 * 1024;
export const MAX_ASR_INPUT_TOKENS = 90_000;
export const MAX_ASR_OUTPUT_TOKENS = 8_192;

export const VALID_SPEECH_FORMATS = new Set([
  'mp3',
  'opus',
  'aac',
  'flac',
  'wav',
  'pcm',
]);

export const VALID_TRANSCRIPTION_FORMATS = new Set([
  'json',
  'text',
  'srt',
  'verbose_json',
  'vtt',
]);

const SAFE_AUDIO_MIME_BY_FORMAT: Record<string, { mime: string; ext: string }> =
  {
    mp3: { mime: 'audio/mpeg', ext: 'mp3' },
    opus: { mime: 'audio/opus', ext: 'opus' },
    aac: { mime: 'audio/aac', ext: 'aac' },
    flac: { mime: 'audio/flac', ext: 'flac' },
    wav: { mime: 'audio/wav', ext: 'wav' },
    pcm: { mime: 'audio/pcm', ext: 'pcm' },
  };

export function toZeroCopyUint8Array(buf: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    buf.buffer as ArrayBuffer,
    buf.byteOffset,
    buf.byteLength,
  );
}

export function isValidSynthesizedAudioPayload(
  upstreamContentType: string | null,
  audioBytes: Buffer,
  requestedFormat = 'mp3',
): boolean {
  if (audioBytes.byteLength === 0) return false;
  if (requestedFormat !== 'pcm' && audioBytes.byteLength < 4) return false;
  const baseCt =
    (upstreamContentType || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (
    baseCt !== '' &&
    baseCt !== 'application/octet-stream' &&
    !baseCt.startsWith('audio/')
  ) {
    return false;
  }
  const headPreview = audioBytes.subarray(0, 64).toString('utf8').trimStart();
  if (/^(?:\{|\[|<!doctype\b|<html\b|<\?xml\b|<error\b|<svg\b)/i.test(headPreview)) {
    return false;
  }
  return true;
}

/**
 * Generates a deterministic, valid 16kHz 16-bit mono PCM WAV buffer (~10ms silence)
 * for connectivity probes and self-contained tests without external audio fixtures.
 */
export function createSilentWavBuffer(sampleCount = 160): Buffer {
  const safeSamples = Math.max(16, Math.min(16_000, Math.floor(sampleCount)));
  const dataSize = safeSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

export function buildMultipartAudioBody(params: {
  fileBuffer: Buffer;
  fileName: string;
  fileMimeType?: string;
  model: string;
  language?: string;
  prompt?: string;
  responseFormat?: string;
  temperature?: number;
}): { body: Buffer; contentType: string } {
  const boundary = `----FlashStudioAudio${crypto.randomBytes(12).toString('hex')}`;
  const safeFileName =
    (params.fileName || 'audio.wav')
      .replace(/["\r\n\\]/g, '_')
      .slice(0, 120) || 'audio.wav';
  const rawMime = (params.fileMimeType || '').trim().toLowerCase();
  const safeMime =
    /^(?:audio|video)\/[a-z0-9.+_-]+$|^application\/octet-stream$/i.test(
      rawMime,
    )
      ? rawMime
      : 'audio/wav';

  const parts: Buffer[] = [];
  const pushField = (name: string, value: string) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  };

  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFileName}"\r\nContent-Type: ${safeMime}\r\n\r\n`,
      'utf8',
    ),
  );
  parts.push(params.fileBuffer);
  parts.push(Buffer.from('\r\n', 'utf8'));

  pushField('model', params.model);
  if (params.language) pushField('language', params.language);
  if (params.prompt) pushField('prompt', params.prompt);
  if (params.responseFormat) pushField('response_format', params.responseFormat);
  if (params.temperature !== undefined) {
    pushField('temperature', String(params.temperature));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));

  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export async function readLimitedBinaryBody(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; reason: 'too_large' }> {
  const declaredLen = Number(req.headers.get('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  if (!req.body) {
    const ab = await req.arrayBuffer().catch(() => new ArrayBuffer(0));
    if (ab.byteLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: true, buffer: Buffer.from(ab) };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
    return { ok: true, buffer: Buffer.concat(chunks) };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export async function readResponseBytesLimited(
  resp: Response,
  maxBytes: number,
): Promise<Buffer> {
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(
        `Upstream audio response exceeds maximum size (${Math.round(maxBytes / 1024 / 1024)} MB)`,
      );
    }
    return Buffer.from(ab);
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `Upstream audio response exceeds maximum size (${Math.round(maxBytes / 1024 / 1024)} MB)`,
        );
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export function resolveSafeAudioContentType(
  upstreamContentType: string | null,
  requestedFormat: string,
): { mime: string; ext: string } {
  const fallback =
    SAFE_AUDIO_MIME_BY_FORMAT[requestedFormat] ?? SAFE_AUDIO_MIME_BY_FORMAT.mp3!;
  if (!upstreamContentType) return fallback;
  const base = upstreamContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base === 'audio/mpeg' || base === 'audio/mp3') {
    return { mime: 'audio/mpeg', ext: 'mp3' };
  }
  if (base === 'audio/wav' || base === 'audio/x-wav' || base === 'audio/wave') {
    return { mime: 'audio/wav', ext: 'wav' };
  }
  if (base === 'audio/ogg' || base === 'audio/opus') {
    return { mime: base, ext: 'opus' };
  }
  if (base === 'audio/aac') return { mime: 'audio/aac', ext: 'aac' };
  if (base === 'audio/flac') return { mime: 'audio/flac', ext: 'flac' };
  if (base === 'audio/pcm' || base === 'audio/l16') {
    return { mime: 'audio/pcm', ext: 'pcm' };
  }
  return fallback;
}

export function preflightCheckApiKeyBeforeUpload(
  c: Context,
  deps: ProxyDeps,
  verifiedApiKey?: ApiKeyRecord,
): { ok: true; apiKey: ApiKeyRecord } | { ok: false; response: Response } {
  const proto = 'openai-audio-transcriptions' as const;
  const now = Date.now();
  const key =
    verifiedApiKey ??
    deps.repo.verifyClientApiKey(extractClientApiKey(c.req.raw.headers));
  if (!key) {
    return {
      ok: false,
      response: formatProtocolError(
        proto,
        401,
        'authentication_error',
        'Invalid or disabled Flash Studio API key.',
      ),
    };
  }
  if (key.expiresAt !== null && now >= key.expiresAt) {
    return {
      ok: false,
      response: formatProtocolError(
        proto,
        401,
        'authentication_error',
        'This Flash Studio API key has expired.',
      ),
    };
  }
  const clientIp = getClientIp(c, deps.config);
  if (
    key.allowedIps &&
    key.allowedIps.length > 0 &&
    !isClientIpAllowed(clientIp, key.allowedIps)
  ) {
    return {
      ok: false,
      response: formatProtocolError(
        proto,
        403,
        'ip_not_allowed',
        '当前请求来源 IP 不在该子 Key 白名单允许范围内',
      ),
    };
  }
  const blockReason = deps.repo.getKeyOwnerBlockReason(key);
  if (blockReason) {
    return {
      ok: false,
      response: formatProtocolError(proto, 403, 'permission_error', blockReason),
    };
  }
  let member = null;
  if (key.orgId) {
    const orgCheck = checkOrgPreFlightUploadAdmission({
      db: deps.db,
      runtime: deps.runtime,
      apiKeyRecord: key,
      now,
      requiredProtocol: proto,
    });
    if (!orgCheck.ok) {
      return {
        ok: false,
        response: formatProtocolError(
          proto,
          orgCheck.status,
          orgCheck.errorCode,
          orgCheck.message,
        ),
      };
    }
  } else {
    const resolvedMemberId =
      key.memberId ?? deps.repo.getUserWalletMemberId(key.ownerUserId);
    member = resolvedMemberId
      ? deps.repo.getMemberById(resolvedMemberId) ?? null
      : null;
    if (member && !member.enabled) {
      return {
        ok: false,
        response: formatProtocolError(
          proto,
          403,
          'permission_error',
          'Assigned member/team is disabled.',
        ),
      };
    }
  }
  if (
    key.maxConcurrency !== null &&
    key.maxConcurrency > 0 &&
    deps.runtime.getKeyActiveCount(key.id) >= key.maxConcurrency
  ) {
    return {
      ok: false,
      response: formatProtocolError(
        proto,
        429,
        'rate_limit_error',
        `API key concurrency limit reached (${key.maxConcurrency}).`,
      ),
    };
  }
  const keyPending = deps.runtime.getKeyPendingCost(key.id);
  if (
    key.enforceTotalCostLimit &&
    key.totalCostLimitCny !== null &&
    key.usedCostCny + keyPending >= key.totalCostLimitCny
  ) {
    return {
      ok: false,
      response: formatProtocolError(
        proto,
        429,
        'rate_limit_error',
        'API key total cost budget limit reached.',
      ),
    };
  }
  const effectiveKeyDailyLimit = key.enforceDailyCostLimit
    ? (key.dailyCostSoftLimitCny ??
      deps.db.getSystemSettings().alertThresholds.keyDailyCostCny)
    : null;
  if (
    effectiveKeyDailyLimit !== null &&
    effectiveKeyDailyLimit > 0 &&
    deps.repo.getApiKeyTodayEstimatedCost(key.id, now).estimatedCostCny +
      keyPending >=
      effectiveKeyDailyLimit
  ) {
    return {
      ok: false,
      response: formatProtocolError(
        proto,
        429,
        'rate_limit_error',
        'API key daily cost budget limit reached.',
      ),
    };
  }
  if (member) {
    const mPending = deps.runtime.getMemberPendingCost(member.id);
    if (member.enforceTotalCostLimit) {
      const spendableMicro = getWalletSpendableMicro(member, mPending);
      if (spendableMicro !== null && spendableMicro <= 0) {
        const settledSpendableMicro = getWalletSpendableMicro(member, 0);
        let allowedByActivePlan = false;
        if (settledSpendableMicro === null || settledSpendableMicro >= 0) {
          const subRepo = getSubscriptionRepository(deps.db);
          const activeSub = subRepo.getActiveSubscriptionForCaller(
            key.ownerUserId,
            member.id,
            now,
          );
          if (activeSub) {
            const usage = subRepo.getSubscriptionUsageDetail(
              activeSub,
              now,
              deps.runtime.getPlanPendingMicro(activeSub.subscription.id),
            );
            allowedByActivePlan = usage.planRemainingMicroCny > 0;
          }
        }
        if (!allowedByActivePlan) {
          return {
            ok: false,
            response: formatProtocolError(
              proto,
              429,
              'rate_limit_error',
              `Total cost budget limit reached for member "${member.name}".`,
            ),
          };
        }
      }
    }
    if (
      member.enforceDailyCostLimit &&
      member.dailyCostLimitCny !== null &&
      member.dailyCostLimitCny > 0 &&
      deps.repo.getMemberTodayEstimatedCost(member.id, now).estimatedCostCny +
        mPending >=
        member.dailyCostLimitCny
    ) {
      return {
        ok: false,
        response: formatProtocolError(
          proto,
          429,
          'rate_limit_error',
          `Daily cost budget limit reached for member "${member.name}".`,
        ),
      };
    }
  }
  return { ok: true, apiKey: key };
}

export function estimateAudioTokenBounds(
  fileBuffer: Buffer,
  promptTokensPart: number,
): {
  estimatedAudioInputTokens: number;
  maxPlausibleInputTokens: number;
  reservedOutputTokens: number;
} {
  let audioBaseTokens: number;
  let maxAudioOnlyTokens: number;
  if (
    fileBuffer.byteLength >= 44 &&
    fileBuffer.toString('ascii', 0, 4) === 'RIFF' &&
    fileBuffer.toString('ascii', 8, 16) === 'WAVEfmt '
  ) {
    const byteRate = fileBuffer.readUInt32LE(28);
    if (byteRate >= 4_000) {
      const durSec = Math.max(0.1, (fileBuffer.byteLength - 44) / byteRate);
      audioBaseTokens = Math.min(
        MAX_ASR_INPUT_TOKENS,
        Math.max(25, Math.ceil(durSec * 25)),
      );
      maxAudioOnlyTokens = Math.min(
        MAX_ASR_INPUT_TOKENS,
        Math.max(200, Math.ceil(audioBaseTokens * 1.5)),
      );
    } else {
      audioBaseTokens = Math.min(
        MAX_ASR_INPUT_TOKENS,
        Math.max(25, Math.ceil(fileBuffer.byteLength / 640)),
      );
      maxAudioOnlyTokens = Math.min(
        MAX_ASR_INPUT_TOKENS,
        Math.max(500, audioBaseTokens * 2),
      );
    }
  } else {
    audioBaseTokens = Math.min(
      MAX_ASR_INPUT_TOKENS,
      Math.max(25, Math.ceil(fileBuffer.byteLength / 640)),
    );
    maxAudioOnlyTokens = Math.min(
      MAX_ASR_INPUT_TOKENS,
      Math.max(500, audioBaseTokens * 2),
    );
  }
  const estimatedAudioInputTokens = audioBaseTokens + promptTokensPart;
  const maxPlausibleInputTokens = maxAudioOnlyTokens + promptTokensPart * 2;
  const reservedOutputTokens = Math.min(
    MAX_ASR_OUTPUT_TOKENS,
    Math.max(512, Math.ceil(audioBaseTokens * 2)),
  );
  return {
    estimatedAudioInputTokens,
    maxPlausibleInputTokens,
    reservedOutputTokens,
  };
}
