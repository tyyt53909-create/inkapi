import crypto from 'node:crypto';
import type {
  MediaAssetRecord,
  MediaRepository,
} from '../../../db/media/media-repo.js';
import { createMediaError, type MediaContractError } from '../contracts.js';
import type { MediaAssetStore } from './asset-store.js';

/** Hard ceiling for temporary download tickets (Design §7: <= 5 minutes). */
export const MAX_MEDIA_TICKET_TTL_MS = 5 * 60_000;

export interface MediaDownloadTicketClaims {
  v: 1;
  assetId: string;
  taskId: string;
  principalScope: string;
  iat: number;
  exp: number;
}

function deriveTicketHmacKey(secret: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(`media-download-ticket-v1:${secret}`, 'utf8')
    .digest();
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto
    .createHmac('sha256', deriveTicketHmacKey(secret))
    .update(payloadB64, 'utf8')
    .digest('base64url');
}

export function normalizeTrustedPublicBaseUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export interface IssuedMediaDownloadTicket {
  token: string;
  relativePath: string;
  /** Present ONLY when a valid trusted `publicBaseUrl` is configured. */
  absoluteUrl: string | null;
  expiresAt: number;
}

/**
 * Issues a read-only, single-object signed download ticket (`<= 5 min` and
 * strictly bounded by `assetExpiresAt`). Mounted outside `/v1` at `/media/t/{token}`.
 */
export function issueMediaDownloadTicket(params: {
  assetId: string;
  taskId: string;
  principalScope: string;
  assetExpiresAt: number;
  secret: string;
  publicBaseUrl?: string | null;
  ttlMs?: number;
  now?: number;
}): { ok: true; ticket: IssuedMediaDownloadTicket } | { ok: false; error: MediaContractError } {
  const now = Math.trunc(params.now ?? Date.now());
  if (params.assetExpiresAt <= now) {
    return {
      ok: false,
      error: createMediaError(
        'media_expired',
        'Media asset has already expired and cannot be downloaded.',
      ),
    };
  }
  const requestedTtl =
    typeof params.ttlMs === 'number' && Number.isFinite(params.ttlMs) && params.ttlMs > 0
      ? Math.trunc(params.ttlMs)
      : MAX_MEDIA_TICKET_TTL_MS;
  const clampedTtl = Math.min(requestedTtl, MAX_MEDIA_TICKET_TTL_MS);
  const exp = Math.min(now + clampedTtl, params.assetExpiresAt);

  const claims: MediaDownloadTicketClaims = {
    v: 1,
    assetId: params.assetId,
    taskId: params.taskId,
    principalScope: params.principalScope,
    iat: now,
    exp,
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString(
    'base64url',
  );
  const sig = signPayload(payloadB64, params.secret);
  const token = `${payloadB64}.${sig}`;
  const relativePath = `/media/t/${token}`;
  const trustedBase = normalizeTrustedPublicBaseUrl(params.publicBaseUrl);

  return {
    ok: true,
    ticket: {
      token,
      relativePath,
      absoluteUrl: trustedBase ? `${trustedBase}${relativePath}` : null,
      expiresAt: exp,
    },
  };
}

export function verifyMediaDownloadTicket(
  token: string,
  secret: string,
  now = Date.now(),
):
  | { ok: true; claims: MediaDownloadTicketClaims }
  | { ok: false; error: MediaContractError } {
  const parts = token.trim().split('.');
  if (parts.length !== 2) {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Invalid media download ticket.'),
    };
  }
  const [payloadB64, receivedSig] = parts as [string, string];
  if (!payloadB64 || !receivedSig) {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Invalid media download ticket.'),
    };
  }
  const expectedSig = signPayload(payloadB64, secret);
  const recvBuf = Buffer.from(receivedSig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (
    recvBuf.byteLength !== expBuf.byteLength ||
    !crypto.timingSafeEqual(recvBuf, expBuf)
  ) {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Invalid media download ticket.'),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Malformed media download ticket.'),
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Malformed media download ticket.'),
    };
  }
  const claims = parsed as MediaDownloadTicketClaims;
  if (
    claims.v !== 1 ||
    typeof claims.assetId !== 'string' ||
    typeof claims.taskId !== 'string' ||
    typeof claims.principalScope !== 'string' ||
    typeof claims.exp !== 'number'
  ) {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Malformed media download ticket.'),
    };
  }
  if (claims.exp <= now) {
    return {
      ok: false,
      error: createMediaError('media_expired', 'Media download ticket has expired.'),
    };
  }

  return { ok: true, claims };
}

/**
 * Re-verifies ownership, published visibility, owning task completion, asset
 * expiry, and physical object existence before serving bytes.
 * Blocks unauthorized principals (404), staging/temp objects (404), and
 * expired objects (410).
 */
export async function authorizeAssetDownload(params: {
  repo: MediaRepository;
  store: MediaAssetStore;
  assetId: string;
  principalScope: string;
  now?: number;
}): Promise<
  | { ok: true; asset: MediaAssetRecord }
  | { ok: false; error: MediaContractError }
> {
  const now = Math.trunc(params.now ?? Date.now());
  const asset = params.repo.getAssetById(params.assetId);
  if (!asset || asset.principalScope !== params.principalScope) {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Media asset not found.'),
    };
  }
  // Never serve input/mask/staging objects
  if (asset.role !== 'output' || asset.visibility === 'staging') {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Media asset is not published.'),
    };
  }
  if (
    asset.visibility === 'expired' ||
    asset.visibility === 'deleted' ||
    asset.expiresAt <= now
  ) {
    return {
      ok: false,
      error: createMediaError('media_expired', 'Media asset has expired.'),
    };
  }

  const task = params.repo.getTaskForPrincipal(asset.taskId, params.principalScope);
  if (!task || task.status !== 'succeeded') {
    return {
      ok: false,
      error: createMediaError('media_not_found', 'Media asset is unavailable.'),
    };
  }

  const st = await params.store.stat(asset.objectKey);
  if (!st.exists) {
    return {
      ok: false,
      error: createMediaError('media_expired', 'Media object is no longer available.'),
    };
  }

  return { ok: true, asset };
}
