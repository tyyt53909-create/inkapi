import crypto from 'node:crypto';
import type { Context } from 'hono';
import type { AppConfig } from '../../config.js';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export function generateOAuthState(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashOAuthState(rawState: string): string {
  return crypto.createHash('sha256').update(rawState, 'utf8').digest('hex');
}

export function computePkceChallengeS256(codeVerifier: string): string {
  return crypto
    .createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
}

export function generatePkcePair(): PkcePair {
  // 48 random bytes -> 64 base64url chars (RFC 7636 requires 43..128 chars)
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = computePkceChallengeS256(codeVerifier);
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

/**
 * Strictly validates that an OAuth post-login/post-bind redirect target is a
 * safe same-origin relative path, blocking open redirects (`https://evil.com`,
 * `//evil.com`, `/\evil.com`, control characters, etc.).
 */
export function sanitizeRedirectPath(
  raw: string | undefined | null,
  fallback = '/app/overview',
): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return fallback;
  if (!trimmed.startsWith('/')) return fallback;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return fallback;
  if (/[\r\n\t\0\\]/.test(trimmed)) return fallback;
  if (trimmed.includes('://')) return fallback;

  try {
    const parsed = new URL(trimmed, 'https://flash-studio.local');
    if (parsed.origin !== 'https://flash-studio.local') {
      return fallback;
    }
    const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (!normalized.startsWith('/') || normalized.startsWith('//')) {
      return fallback;
    }
    return normalized;
  } catch {
    return fallback;
  }
}

export function appendQueryParamsToPath(
  relativePath: string,
  params: Record<string, string | number | undefined | null>,
): string {
  const safePath = sanitizeRedirectPath(relativePath);
  const parsed = new URL(safePath, 'https://flash-studio.local');
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).length > 0) {
      parsed.searchParams.set(k, String(v));
    }
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function resolveOAuthPublicOrigin(c: Context, config: AppConfig): string {
  if (config.publicBaseUrl) {
    return config.publicBaseUrl;
  }

  const reqUrl = new URL(c.req.url);
  if (config.trustProxy) {
    const forwardedProto = c.req
      .header('x-forwarded-proto')
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    const forwardedHost = c.req
      .header('x-forwarded-host')
      ?.split(',')[0]
      ?.trim();
    const proto =
      forwardedProto === 'https' || forwardedProto === 'http'
        ? forwardedProto
        : reqUrl.protocol.replace(/:$/, '');
    const host = forwardedHost || c.req.header('host')?.trim() || reqUrl.host;
    if (host && /^[a-zA-Z0-9._:\-[\]]+$/.test(host)) {
      try {
        const candidate = new URL(`${proto}://${host}`);
        if (candidate.protocol === 'http:' || candidate.protocol === 'https:') {
          return candidate.origin;
        }
      } catch {
        // Fall through to request URL origin
      }
    }
  }

  const hostHeader = c.req.header('host')?.trim();
  if (hostHeader && /^[a-zA-Z0-9._:\-[\]]+$/.test(hostHeader)) {
    try {
      const candidate = new URL(`${reqUrl.protocol}//${hostHeader}`);
      return candidate.origin;
    } catch {
      // Fall through
    }
  }

  return reqUrl.origin;
}
