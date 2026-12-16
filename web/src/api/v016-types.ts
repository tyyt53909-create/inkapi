export interface PlaygroundImageRequest {
  keyId: string;
  model: string;
  prompt: string;
  n?: number;
  size?: string;
  quality?: 'standard' | 'hd';
  responseFormat?: 'url' | 'b64_json';
}

export interface PlaygroundImageItem {
  url?: string;
  b64_json?: string;
  revised_prompt?: string;
}

export interface PlaygroundImageResponse {
  created?: number;
  data?: PlaygroundImageItem[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

export interface PlaygroundRerankRequest {
  keyId: string;
  model: string;
  query: string;
  documents: string[];
  topN?: number;
}

export interface PlaygroundRerankResultItem {
  index: number;
  relevance_score: number;
}

export interface PlaygroundRerankResponse {
  id?: string;
  model?: string;
  results?: PlaygroundRerankResultItem[];
  usage?: {
    prompt_tokens?: number;
    total_tokens?: number;
  };
}

export interface HourlyStatsPoint {
  hourStartMs: number;
  beijingHourLabel: string;
  requests: number;
  successRequests: number;
  errorRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  avgTtftMs: number | null;
  costCny: number;
  baselineCostCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
}

export interface HourlyStatsPayload {
  hours: number;
  points: HourlyStatsPoint[];
}

export interface SecurityAuditItemView {
  id: string;
  createdAt: number;
  actorUserId: string | null;
  actorUsername: string | null;
  action: string;
  targetType: string;
  targetId: string;
  details: Record<string, unknown>;
}

export interface SecurityAuditQueryParams {
  action?: string;
  targetType?: string;
  actorUserId?: string;
  q?: string;
  sinceMs?: number;
  limit?: number;
  offset?: number;
}

export interface SecurityAuditListResponse {
  items: SecurityAuditItemView[];
  total: number;
  limit: number;
  offset: number;
}

export interface UserSessionView {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  ip: string;
  userAgent: string;
  deviceLabel: string;
  isCurrent: boolean;
}

export interface MeSessionsResponse {
  sessions: UserSessionView[];
  loopbackBypass: boolean;
}

const SAFE_BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/=\s_-]+$/;
const SAFE_DATA_IMAGE_URI_RE =
  /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

function isPrivateOrLoopbackHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    /^fe80:/i.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(
      host,
    )
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeSafeExternalHttpUrl(
  url: string | null | undefined,
): string | null {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (isPrivateOrLoopbackHostname(parsed.hostname)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isSafeExternalHttpUrl(url: string | null | undefined): boolean {
  return normalizeSafeExternalHttpUrl(url) !== null;
}

/**
 * Strictly validates upstream generated image sources before rendering in `<img src>`.
 * Blocks `javascript:`, `vbscript:`, `file:`, plaintext `http:`, private/loopback hosts,
 * `data:image/svg+xml`, `data:text/html`, and control characters.
 */
export function resolveSafeGeneratedImageSrc(
  item: PlaygroundImageItem | null | undefined,
): string | null {
  if (!item || typeof item !== 'object') return null;

  if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
    const raw = item.b64_json.trim();
    if (SAFE_DATA_IMAGE_URI_RE.test(raw)) {
      return raw.replace(/\s+/g, '');
    }
    if (raw.includes(':')) {
      return null;
    }
    if (SAFE_BASE64_PAYLOAD_RE.test(raw)) {
      const normalized = raw
        .replace(/\s+/g, '')
        .replace(/-/g, '+')
        .replace(/_/g, '/');
      return `data:image/png;base64,${normalized}`;
    }
    return null;
  }

  if (typeof item.url === 'string' && item.url.trim()) {
    const rawUrl = item.url.trim();
    if (/[\x00-\x1f\x7f]/.test(rawUrl)) return null;
    if (SAFE_DATA_IMAGE_URI_RE.test(rawUrl)) {
      return rawUrl.replace(/\s+/g, '');
    }
    return normalizeSafeExternalHttpUrl(rawUrl);
  }

  return null;
}
