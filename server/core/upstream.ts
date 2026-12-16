import type { ChannelSourceType } from '../db/repositories.js';
import { APP_VERSION } from '../version.js';
import {
  sanitizeSubscriptionUserAgent,
  type SubscriptionProtectionPolicy,
} from './account-protector.js';
import type {
  AuthType,
  ChannelProtocol,
  EndpointOverrides,
  ProviderPresetId,
} from './presets.js';

export const DEFAULT_UPSTREAM_USER_AGENT = `flash-studio/${APP_VERSION}`;

export interface UpstreamConnectionSpec {
  baseUrl: string;
  apiKey: string;
  authType: AuthType;
  authHeaderName: string;
  endpointOverrides: EndpointOverrides;
  extraHeaders: Record<string, string>;
  providerPreset?: ProviderPresetId;
  sourceType?: ChannelSourceType;
  protectionPolicy?: Partial<SubscriptionProtectionPolicy>;
}

export type UpstreamEndpointTarget = ChannelProtocol | 'models';

const BLOCKED_EXTRA_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
]);

function setHeaderIgnoreCase(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const targetLower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === targetLower) {
      delete headers[existingKey];
    }
  }
  headers[name] = value;
}

export function isOpenCodeGoUpstream(
  spec: Partial<Pick<UpstreamConnectionSpec, 'providerPreset' | 'baseUrl'>>,
): boolean {
  if (spec.providerPreset === 'opencode-go') {
    return true;
  }
  if (!spec.baseUrl) {
    return false;
  }
  try {
    const parsed = new URL(spec.baseUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) {
      return /(?:^|\/)go(?:\/|$)/i.test(parsed.pathname);
    }
  } catch {
    // Ignore invalid URL strings
  }
  return false;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function hasVersionSegment(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    return /\/v\d+(?:alpha\d*|beta\d*)?$/i.test(pathname) || /\/api\/v\d+$/i.test(pathname);
  } catch {
    return /\/v\d+$/i.test(url);
  }
}

function defaultSuffixForTarget(
  target: UpstreamEndpointTarget,
  baseHasVersion: boolean,
): string {
  if (target === 'gemini') {
    return `${baseHasVersion ? '' : '/v1beta'}/models`;
  }
  const prefix = baseHasVersion ? '' : '/v1';
  switch (target) {
    case 'openai-chat':
      return `${prefix}/chat/completions`;
    case 'openai-responses':
      return `${prefix}/responses`;
    case 'anthropic':
      return `${prefix}/messages`;
    case 'openai-embeddings':
      return `${prefix}/embeddings`;
    case 'openai-rerank':
      return `${prefix}/rerank`;
    case 'openai-images':
      return `${prefix}/images/generations`;
    case 'openai-audio-speech':
      return `${prefix}/audio/speech`;
    case 'openai-audio-transcriptions':
      return `${prefix}/audio/transcriptions`;
    case 'models':
      return `${prefix}/models`;
  }
}

export function buildUpstreamUrl(
  spec: Pick<UpstreamConnectionSpec, 'baseUrl' | 'endpointOverrides'>,
  target: UpstreamEndpointTarget,
  geminiOptions?: { model?: string; stream?: boolean },
): string {
  const base = normalizeBaseUrl(spec.baseUrl);
  const override = spec.endpointOverrides?.[target]?.trim();

  let resolvedBase: string;
  if (override) {
    if (/^https?:\/\//i.test(override)) {
      resolvedBase = override.replace(/\/+$/, '');
    } else {
      const normalizedPath = override.startsWith('/') ? override : `/${override}`;
      resolvedBase = `${base}${normalizedPath}`.replace(/\/+$/, '');
    }
  } else if (
    target === 'models' &&
    /generativelanguage\.googleapis\.com/i.test(base)
  ) {
    resolvedBase = `${base}${hasVersionSegment(base) ? '' : '/v1beta'}/models`;
  } else {
    const suffix = defaultSuffixForTarget(target, hasVersionSegment(base));
    resolvedBase = `${base}${suffix}`;
  }

  if (target === 'gemini' && geminiOptions?.model) {
    const cleanModel = geminiOptions.model.replace(/^models\//i, '').trim();
    const action = geminiOptions.stream
      ? 'streamGenerateContent?alt=sse'
      : 'generateContent';
    if (resolvedBase.includes(':generateContent') || resolvedBase.includes(':streamGenerateContent')) {
      return resolvedBase;
    }
    return `${resolvedBase}/${encodeURIComponent(cleanModel)}:${action}`;
  }

  return resolvedBase;
}

function isSubscriptionScrubbedHeader(lowerName: string): boolean {
  return (
    lowerName.startsWith('x-forwarded-') ||
    lowerName === 'x-real-ip' ||
    lowerName.startsWith('x-flash-')
  );
}

export function buildUpstreamHeaders(
  spec: Pick<
    UpstreamConnectionSpec,
    'apiKey' | 'authType' | 'authHeaderName' | 'extraHeaders'
  > &
    Partial<
      Pick<
        UpstreamConnectionSpec,
        'baseUrl' | 'providerPreset' | 'sourceType' | 'protectionPolicy'
      >
    >,
  target: UpstreamEndpointTarget,
  incomingOverrides?: Record<string, string | undefined>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const scrubSubscriptionHeaders =
    spec.sourceType === 'subscription_relay' &&
    spec.protectionPolicy?.stripGatewayUserAgent !== false;

  if (target !== 'models') {
    headers['content-type'] = 'application/json';
  }
  headers['accept'] = 'application/json, text/event-stream';
  headers['user-agent'] = scrubSubscriptionHeaders
    ? sanitizeSubscriptionUserAgent(incomingOverrides?.['user-agent'])
    : DEFAULT_UPSTREAM_USER_AGENT;

  if (target === 'anthropic') {
    headers['anthropic-version'] =
      incomingOverrides?.['anthropic-version'] || '2023-06-01';
    if (incomingOverrides?.['anthropic-beta']) {
      headers['anthropic-beta'] = incomingOverrides['anthropic-beta'];
    }
  }

  if (target !== 'models' && isOpenCodeGoUpstream(spec)) {
    const openCodeSession = incomingOverrides?.['x-opencode-session']?.trim();
    if (openCodeSession) {
      headers['x-opencode-session'] = openCodeSession;
    }
  }

  if (target !== 'models' && spec.sourceType === 'self_hosted') {
    const selfHostedSession = incomingOverrides?.['x-session-id']?.trim();
    if (selfHostedSession) {
      headers['x-session-id'] = selfHostedSession.slice(0, 128);
    }
  }

  if (spec.extraHeaders) {
    for (const [k, v] of Object.entries(spec.extraHeaders)) {
      const lower = k.trim().toLowerCase();
      if (!lower || BLOCKED_EXTRA_HEADERS.has(lower)) continue;
      if (scrubSubscriptionHeaders && isSubscriptionScrubbedHeader(lower)) {
        continue;
      }
      if (scrubSubscriptionHeaders && lower === 'user-agent') {
        setHeaderIgnoreCase(
          headers,
          'user-agent',
          sanitizeSubscriptionUserAgent(v),
        );
        continue;
      }
      setHeaderIgnoreCase(headers, k.trim(), v);
    }
  }

  if (scrubSubscriptionHeaders) {
    for (const existingKey of Object.keys(headers)) {
      if (isSubscriptionScrubbedHeader(existingKey.toLowerCase())) {
        delete headers[existingKey];
      }
    }
  }

  const key = spec.apiKey.trim();
  if (key && spec.authType !== 'none') {
    const isGoogleOfficialHost =
      spec.providerPreset === 'gemini-official' ||
      Boolean(spec.baseUrl && /generativelanguage\.googleapis\.com/i.test(spec.baseUrl));
    if (spec.authType === 'x-api-key') {
      if (target === 'gemini' || isGoogleOfficialHost) {
        setHeaderIgnoreCase(headers, 'x-goog-api-key', key);
      } else {
        setHeaderIgnoreCase(headers, 'x-api-key', key);
      }
    } else if (spec.authType === 'custom-header') {
      const headerName =
        spec.authHeaderName.trim() ||
        (target === 'gemini' ? 'x-goog-api-key' : 'x-api-key');
      if (!BLOCKED_EXTRA_HEADERS.has(headerName.toLowerCase())) {
        setHeaderIgnoreCase(headers, headerName, key);
      }
    } else if (isGoogleOfficialHost) {
      setHeaderIgnoreCase(headers, 'x-goog-api-key', key);
    } else {
      setHeaderIgnoreCase(headers, 'authorization', `Bearer ${key}`);
      if (target === 'anthropic') {
        setHeaderIgnoreCase(headers, 'x-api-key', key);
      } else if (target === 'gemini') {
        setHeaderIgnoreCase(headers, 'x-goog-api-key', key);
      }
    }
  }

  return headers;
}

const SAFE_REL_PROBE_PATH_RE = /^\/[^\s\x00-\x1f\x7f\\@#]*$/;
const EXPECTED_STATUS_TOKEN_RE = /^(?:[1-5]xx|[1-5]\d{2})$/i;

export function validateHealthProbePath(
  raw: unknown,
): { ok: true; value: string } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: '自定义健康探针路径需为字符串' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  if (trimmed.length > 200) {
    return { ok: false, message: '自定义健康探针路径不能超过 200 个字符' };
  }
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('://') ||
    /(?:^|\/)\.\.(?:\/|$|\?)/.test(trimmed) ||
    !SAFE_REL_PROBE_PATH_RE.test(trimmed)
  ) {
    return {
      ok: false,
      message:
        '自定义健康探针路径需为以 / 开头的安全同源相对路径（禁止完整 URL、// 或 ..）',
    };
  }
  const pathnamePart = trimmed.split('?')[0] ?? trimmed;
  try {
    const decoded = decodeURIComponent(pathnamePart);
    if (
      !decoded.startsWith('/') ||
      decoded.startsWith('//') ||
      decoded.includes('\\') ||
      decoded.includes('@') ||
      /[\x00-\x1f\x7f]/.test(decoded) ||
      /(?:^|\/)\.\.(?:\/|$)/.test(decoded)
    ) {
      return {
        ok: false,
        message:
          '自定义健康探针路径需为以 / 开头的安全同源相对路径（禁止完整 URL、// 或 ..）',
      };
    }
  } catch {
    return {
      ok: false,
      message: '自定义健康探针路径包含非法的百分号编码',
    };
  }
  return { ok: true, value: trimmed };
}

export function validateHealthProbeExpectedStatus(
  raw: unknown,
): { ok: true; value: string } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: '期望状态码需为字符串' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  if (trimmed.length > 64) {
    return { ok: false, message: '期望状态码表达式不能超过 64 个字符' };
  }
  const tokens = trimmed
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (
    tokens.length === 0 ||
    tokens.length > 10 ||
    tokens.some((tok) => !EXPECTED_STATUS_TOKEN_RE.test(tok))
  ) {
    return {
      ok: false,
      message: '期望状态码格式无效（支持如 200、200,204 或 2xx）',
    };
  }
  return { ok: true, value: Array.from(new Set(tokens)).join(',') };
}

export function matchesHealthProbeExpectedStatus(
  statusCode: number,
  expectedSpec: string | undefined | null,
  defaultStrict2xx = false,
): boolean {
  if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
    return false;
  }
  const spec = (expectedSpec ?? '').trim();
  if (!spec) {
    return (
      (statusCode >= 200 && statusCode < 300) ||
      (!defaultStrict2xx && (statusCode === 404 || statusCode === 405))
    );
  }
  const tokens = spec
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  for (const tok of tokens) {
    if (tok.endsWith('xx')) {
      const century = Number(tok[0]);
      if (Math.floor(statusCode / 100) === century) return true;
    } else if (Number(tok) === statusCode) {
      return true;
    }
  }
  return false;
}

export function buildChannelCustomHealthProbeUrl(
  baseUrl: string,
  healthProbePath: string,
): string {
  const root = normalizeBaseUrl(baseUrl).replace(/\/v1$/i, '');
  const cleanPath = healthProbePath.trim();
  if (!cleanPath) return root;
  const normalizedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
  return `${root}${normalizedPath}`;
}
