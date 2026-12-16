import {
  readResponseTextStrict,
  upstreamRequest,
} from '../upstream-fetch.js';
import {
  VALID_OAUTH_PROVIDERS,
  type OAuthProviderId,
} from './anti-abuse.js';

export type { OAuthProviderId };
export { VALID_OAUTH_PROVIDERS };

export interface OAuthProviderConfig {
  id: OAuthProviderId;
  displayName: string;
  shortHint: string;
  buttonLabel: string;
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userinfoUrl: string;
  emailsUrl?: string;
  scope: string;
  enabled: boolean;
}

export interface PublicOAuthProviderView {
  id: OAuthProviderId;
  displayName: string;
  buttonLabel: string;
  shortHint: string;
  enabled: boolean;
  startUrl: string;
}

export interface NormalizedOAuthProfile {
  provider: OAuthProviderId;
  subjectId: string;
  username: string;
  displayName: string;
  email: string | null;
  emailVerified: boolean;
  trustLevel: number | null;
  accountCreatedAt: number | null;
}

export interface OAuthProviderOverrides {
  github?: Partial<OAuthProviderConfig>;
  google?: Partial<OAuthProviderConfig>;
  linuxdo?: Partial<OAuthProviderConfig>;
}

const OAUTH_HTTP_TIMEOUT_MS = 12_000;
const OAUTH_MAX_RESPONSE_BYTES = 512 * 1024;

export class OAuthProviderError extends Error {
  constructor(
    public readonly code:
      | 'provider_not_found'
      | 'provider_disabled'
      | 'token_exchange_failed'
      | 'userinfo_failed'
      | 'invalid_profile',
    message: string,
  ) {
    super(message);
    this.name = 'OAuthProviderError';
  }
}

export function isOAuthProviderId(value: string): value is OAuthProviderId {
  return VALID_OAUTH_PROVIDERS.has(value as OAuthProviderId);
}

function trimEnv(name: string): string {
  return (process.env[name] ?? '').trim();
}

export function resolveOAuthProviders(
  overrides?: OAuthProviderOverrides,
): Record<OAuthProviderId, OAuthProviderConfig> {
  const ghClientId =
    overrides?.github?.clientId ?? trimEnv('OAUTH_GITHUB_CLIENT_ID');
  const ghClientSecret =
    overrides?.github?.clientSecret ?? trimEnv('OAUTH_GITHUB_CLIENT_SECRET');
  const ghEnabled =
    overrides?.github?.enabled ??
    (ghClientId.length > 0 && ghClientSecret.length > 0);

  const googleClientId =
    overrides?.google?.clientId ?? trimEnv('OAUTH_GOOGLE_CLIENT_ID');
  const googleClientSecret =
    overrides?.google?.clientSecret ?? trimEnv('OAUTH_GOOGLE_CLIENT_SECRET');
  const googleEnabled =
    overrides?.google?.enabled ??
    (googleClientId.length > 0 && googleClientSecret.length > 0);

  const linuxdoClientId =
    overrides?.linuxdo?.clientId ?? trimEnv('OAUTH_LINUXDO_CLIENT_ID');
  const linuxdoClientSecret =
    overrides?.linuxdo?.clientSecret ?? trimEnv('OAUTH_LINUXDO_CLIENT_SECRET');
  const linuxdoEnabled =
    overrides?.linuxdo?.enabled ??
    (linuxdoClientId.length > 0 && linuxdoClientSecret.length > 0);

  return {
    github: {
      id: 'github',
      displayName: 'GitHub',
      buttonLabel: '使用 GitHub 登录',
      shortHint: '按账号注册年龄分级发放体验金',
      clientId: ghClientId,
      clientSecret: ghClientSecret,
      authorizeUrl:
        overrides?.github?.authorizeUrl ||
        trimEnv('OAUTH_GITHUB_AUTH_URL') ||
        'https://github.com/login/oauth/authorize',
      tokenUrl:
        overrides?.github?.tokenUrl ||
        trimEnv('OAUTH_GITHUB_TOKEN_URL') ||
        'https://github.com/login/oauth/access_token',
      userinfoUrl:
        overrides?.github?.userinfoUrl ||
        trimEnv('OAUTH_GITHUB_USERINFO_URL') ||
        'https://api.github.com/user',
      emailsUrl:
        overrides?.github?.emailsUrl ||
        trimEnv('OAUTH_GITHUB_EMAILS_URL') ||
        'https://api.github.com/user/emails',
      scope: overrides?.github?.scope || 'read:user user:email',
      enabled: Boolean(ghEnabled && ghClientId && ghClientSecret),
    },
    google: {
      id: 'google',
      displayName: 'Google',
      buttonLabel: '使用 Google 登录',
      shortHint: '便捷登录通道（不含免费体验金）',
      clientId: googleClientId,
      clientSecret: googleClientSecret,
      authorizeUrl:
        overrides?.google?.authorizeUrl ||
        trimEnv('OAUTH_GOOGLE_AUTH_URL') ||
        'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl:
        overrides?.google?.tokenUrl ||
        trimEnv('OAUTH_GOOGLE_TOKEN_URL') ||
        'https://oauth2.googleapis.com/token',
      userinfoUrl:
        overrides?.google?.userinfoUrl ||
        trimEnv('OAUTH_GOOGLE_USERINFO_URL') ||
        'https://openidconnect.googleapis.com/v1/userinfo',
      scope: overrides?.google?.scope || 'openid email profile',
      enabled: Boolean(googleEnabled && googleClientId && googleClientSecret),
    },
    linuxdo: {
      id: 'linuxdo',
      displayName: 'LinuxDO',
      buttonLabel: '使用 LinuxDO 登录',
      shortHint: '按社区信任等级（TL1–TL4）分级发放体验金',
      clientId: linuxdoClientId,
      clientSecret: linuxdoClientSecret,
      authorizeUrl:
        overrides?.linuxdo?.authorizeUrl ||
        trimEnv('OAUTH_LINUXDO_AUTH_URL') ||
        'https://connect.linux.do/oauth2/authorize',
      tokenUrl:
        overrides?.linuxdo?.tokenUrl ||
        trimEnv('OAUTH_LINUXDO_TOKEN_URL') ||
        'https://connect.linux.do/oauth2/token',
      userinfoUrl:
        overrides?.linuxdo?.userinfoUrl ||
        trimEnv('OAUTH_LINUXDO_USERINFO_URL') ||
        'https://connect.linux.do/api/user',
      scope: overrides?.linuxdo?.scope || 'user',
      enabled: Boolean(linuxdoEnabled && linuxdoClientId && linuxdoClientSecret),
    },
  };
}

export function listPublicOAuthProviders(
  providers: Record<OAuthProviderId, OAuthProviderConfig>,
): PublicOAuthProviderView[] {
  const order: OAuthProviderId[] = ['github', 'linuxdo', 'google'];
  return order.map((id) => {
    const cfg = providers[id];
    return {
      id: cfg.id,
      displayName: cfg.displayName,
      buttonLabel: cfg.buttonLabel,
      shortHint: cfg.shortHint,
      enabled: cfg.enabled,
      startUrl: `/api/auth/oauth/${cfg.id}/start`,
    };
  });
}

export function buildOAuthAuthorizeUrl(
  provider: OAuthProviderConfig,
  params: {
    state: string;
    codeChallenge: string;
    redirectUri: string;
  },
): string {
  const url = new URL(provider.authorizeUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', provider.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', provider.scope);
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Support seconds or milliseconds
    return raw < 10_000_000_000 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return null;
}

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || !cleaned.includes('@') || cleaned.length > 254) return null;
  return cleaned;
}

function parseTokenResponseText(text: string): { accessToken: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new OAuthProviderError(
      'token_exchange_failed',
      'OAuth 令牌端点返回空响应',
    );
  }
  if (trimmed.startsWith('{')) {
    const json = JSON.parse(trimmed) as Record<string, unknown>;
    const token =
      typeof json.access_token === 'string' ? json.access_token.trim() : '';
    if (!token) {
      const errDesc =
        typeof json.error_description === 'string'
          ? json.error_description
          : typeof json.error === 'string'
            ? json.error
            : '缺少 access_token';
      throw new OAuthProviderError(
        'token_exchange_failed',
        `OAuth 换取令牌失败：${errDesc}`,
      );
    }
    return { accessToken: token };
  }
  const params = new URLSearchParams(trimmed);
  const token = params.get('access_token')?.trim() ?? '';
  if (!token) {
    throw new OAuthProviderError(
      'token_exchange_failed',
      'OAuth 令牌响应缺少 access_token',
    );
  }
  return { accessToken: token };
}

async function queryGitHubPrimaryEmail(
  provider: OAuthProviderConfig,
  accessToken: string,
  signal: AbortSignal,
): Promise<{ email: string | null; verified: boolean }> {
  if (!provider.emailsUrl) return { email: null, verified: false };
  try {
    const resp = await upstreamRequest(provider.emailsUrl, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'Flash-Studio-OAuth/1.0',
      },
      redirectMode: 'manual',
      allowPrivateNetwork: false,
      signal,
    });
    if (!resp.ok) return { email: null, verified: false };
    const text = await readResponseTextStrict(resp, OAUTH_MAX_RESPONSE_BYTES);
    const list = JSON.parse(text) as unknown;
    if (!Array.isArray(list)) return { email: null, verified: false };
    const primary =
      list.find(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).primary === true &&
          (item as Record<string, unknown>).verified === true &&
          normalizeEmail((item as Record<string, unknown>).email) !== null,
      ) ??
      list.find(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).verified === true &&
          normalizeEmail((item as Record<string, unknown>).email) !== null,
      );
    if (!primary || typeof primary !== 'object') {
      return { email: null, verified: false };
    }
    const rec = primary as Record<string, unknown>;
    const normalized = normalizeEmail(rec.email);
    if (!normalized || rec.verified !== true) {
      return { email: null, verified: false };
    }
    return {
      email: normalized,
      verified: true,
    };
  } catch {
    return { email: null, verified: false };
  }
}

export async function exchangeOAuthCodeForProfile(
  provider: OAuthProviderConfig,
  params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  },
): Promise<NormalizedOAuthProfile> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OAUTH_HTTP_TIMEOUT_MS);

  try {
    const form = new URLSearchParams();
    form.set('grant_type', 'authorization_code');
    form.set('code', params.code);
    form.set('redirect_uri', params.redirectUri);
    form.set('client_id', provider.clientId);
    form.set('client_secret', provider.clientSecret);
    form.set('code_verifier', params.codeVerifier);

    const tokenResp = await upstreamRequest(provider.tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'user-agent': 'Flash-Studio-OAuth/1.0',
      },
      body: form.toString(),
      redirectMode: 'manual',
      allowPrivateNetwork: false,
      signal: controller.signal,
    });
    const tokenText = await readResponseTextStrict(
      tokenResp,
      OAUTH_MAX_RESPONSE_BYTES,
    );
    if (!tokenResp.ok) {
      throw new OAuthProviderError(
        'token_exchange_failed',
        `OAuth 令牌端点返回状态 ${tokenResp.status}`,
      );
    }
    const { accessToken } = parseTokenResponseText(tokenText);

    const userResp = await upstreamRequest(provider.userinfoUrl, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'user-agent': 'Flash-Studio-OAuth/1.0',
      },
      redirectMode: 'manual',
      allowPrivateNetwork: false,
      signal: controller.signal,
    });
    const userText = await readResponseTextStrict(
      userResp,
      OAUTH_MAX_RESPONSE_BYTES,
    );
    if (!userResp.ok) {
      throw new OAuthProviderError(
        'userinfo_failed',
        `OAuth 用户信息端点返回状态 ${userResp.status}`,
      );
    }

    const raw = JSON.parse(userText) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') {
      throw new OAuthProviderError('invalid_profile', 'OAuth 用户信息格式无效');
    }

    if (provider.id === 'github') {
      const subjectId =
        raw.id !== undefined && raw.id !== null ? String(raw.id).trim() : '';
      if (!subjectId) {
        throw new OAuthProviderError(
          'invalid_profile',
          'GitHub 用户资料缺少唯一 ID',
        );
      }
      const login = typeof raw.login === 'string' ? raw.login.trim() : '';
      const displayName =
        (typeof raw.name === 'string' && raw.name.trim()) ||
        login ||
        `github_${subjectId}`;
      const fetchedEmail = await queryGitHubPrimaryEmail(
        provider,
        accessToken,
        controller.signal,
      );
      const email = fetchedEmail.verified ? fetchedEmail.email : null;
      const emailVerified = Boolean(fetchedEmail.verified && email);
      return {
        provider: 'github',
        subjectId,
        username: login || `gh_${subjectId}`,
        displayName,
        email,
        emailVerified,
        trustLevel: null,
        accountCreatedAt: parseTimestampMs(raw.created_at),
      };
    }

    if (provider.id === 'google') {
      const subjectId =
        typeof raw.sub === 'string'
          ? raw.sub.trim()
          : raw.id !== undefined && raw.id !== null
            ? String(raw.id).trim()
            : '';
      if (!subjectId) {
        throw new OAuthProviderError(
          'invalid_profile',
          'Google 用户资料缺少唯一 sub 标识',
        );
      }
      const email = normalizeEmail(raw.email);
      const emailVerified =
        raw.email_verified === true || raw.email_verified === 'true';
      const displayName =
        (typeof raw.name === 'string' && raw.name.trim()) ||
        (email ? email.split('@')[0]! : `google_${subjectId.slice(0, 8)}`);
      return {
        provider: 'google',
        subjectId,
        username: email ? email.split('@')[0]! : `google_${subjectId.slice(0, 8)}`,
        displayName,
        email,
        emailVerified,
        trustLevel: null,
        accountCreatedAt: null,
      };
    }

    // LinuxDO
    const subjectId =
      raw.id !== undefined && raw.id !== null
        ? String(raw.id).trim()
        : typeof raw.sub === 'string'
          ? raw.sub.trim()
          : '';
    if (!subjectId) {
      throw new OAuthProviderError(
        'invalid_profile',
        'LinuxDO 用户资料缺少唯一 ID',
      );
    }
    const username =
      typeof raw.username === 'string' && raw.username.trim()
        ? raw.username.trim()
        : `linuxdo_${subjectId}`;
    const displayName =
      (typeof raw.name === 'string' && raw.name.trim()) || username;
    const rawTl = Number(raw.trust_level);
    const trustLevel =
      Number.isFinite(rawTl) && rawTl >= 0 ? Math.floor(rawTl) : 0;

    return {
      provider: 'linuxdo',
      subjectId,
      username,
      displayName,
      email: normalizeEmail(raw.email),
      emailVerified: Boolean(raw.active === true && raw.email),
      trustLevel,
      accountCreatedAt: parseTimestampMs(raw.created_at),
    };
  } catch (err) {
    if (err instanceof OAuthProviderError) throw err;
    throw new OAuthProviderError(
      'token_exchange_failed',
      err instanceof Error ? err.message : 'OAuth 上游请求失败',
    );
  } finally {
    clearTimeout(timeout);
  }
}
