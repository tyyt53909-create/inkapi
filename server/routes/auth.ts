import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import {
  isLoopbackBindHost,
  isProductionEnv,
  type AppConfig,
} from '../config.js';
import { createIpFailureLimiter } from './auth-rate-limit.js';
export { createIpFailureLimiter };
import type { Mailer } from '../core/mailer.js';
import { TOTP_CHALLENGE_MAX_ATTEMPTS } from '../core/totp.js';
import { getOrCreateTotpChallengeStore } from '../db/oauth-state-helpers.js';
import { hashPassword, verifyPassword } from '../db/crypto.js';
import { registerEmailAuthRoutes } from './auth-email.js';
import { registerPasswordAuthRoutes } from './auth-register.js';
import {
  consumeBackupCode,
  isTotpEnabled,
  verifyTotpForLogin,
} from '../db/identity-totp.js';
import {
  DEFAULT_SESSION_TTL_MS,
  IdentityConflictError,
  IdentityRepository,
  IdentityValidationError,
  type UserRecord,
  type UserRole,
} from '../db/identity-repo.js';
import {
  RedeemConflictError,
  RedeemGoneError,
  RedeemNotFoundError,
  RedeemRepository,
  RedeemValidationError,
} from '../db/redeem-repo.js';
import type { ChannelSourceType, FlashRepository } from '../db/repositories.js';
import {
  ADMIN_PASSWORD_SETTING_KEY,
  BOOTSTRAP_ADMIN_USERNAME,
  PLATFORM_MERCHANT_ID,
  type CreditsSettings,
  type FeatureFlagsSettings,
  type FlashDatabase,
  type MerchantOnboardingMode,
  type RegistrationMode,
} from '../db/sqlite.js';

export const SESSION_COOKIE_NAME = 'flash_studio_session';
export const SESSION_TTL_MS = DEFAULT_SESSION_TTL_MS;
const SLIDE_COOKIE_REFRESH_MS = 60 * 60 * 1000;
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
const MAX_TRACKED_LOGIN_IPS = 2000;
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export interface AuthenticatedUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  walletMemberId: string | null;
  allowedSourceTypes: ChannelSourceType[];
  merchantIds: string[];
  mustChangePassword: boolean;
  hasPassword: boolean;
  email: string | null;
  emailVerified: boolean;
}

declare module 'hono' {
  interface ContextVariableMap {
    user: AuthenticatedUser | null;
    sessionId: string | null;
    authLoopbackBypass: boolean;
    authRemotePasswordRequired: boolean;
    adminKeyId: string | null;
    adminKeyScopes: string[] | null;
  }
}

export interface AuthDeps {
  config: AppConfig;
  db: FlashDatabase;
  identity?: IdentityRepository;
  repo?: FlashRepository;
  redeem?: RedeemRepository;
  mailer?: Mailer;
}

export interface AuthStatusResponse {
  authenticated: boolean;
  passwordConfigured: boolean;
  passwordSource: 'env' | 'db' | 'none';
  loopbackBypass: boolean;
  isLoopback: boolean;
  publicQuotaPageEnabled: boolean;
  registrationMode: RegistrationMode;
  merchantOnboarding: MerchantOnboardingMode;
  featureFlags: FeatureFlagsSettings;
  user: AuthenticatedUser | null;
  credits: CreditsSettings;
}

type NodeEnvBindings = {
  incoming?: IncomingMessage;
};

function getIdentityRepo(deps: AuthDeps): IdentityRepository {
  return deps.identity ?? new IdentityRepository(deps.db);
}

function isLoopbackIp(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const cleaned = ip.trim().toLowerCase();
  return (
    cleaned === '127.0.0.1' ||
    cleaned === '::1' ||
    cleaned === '::ffff:127.0.0.1' ||
    cleaned === 'localhost'
  );
}

function isLoopbackHostname(hostname: string | undefined | null): boolean {
  if (!hostname) return false;
  const cleaned = hostname.trim().toLowerCase();
  return (
    cleaned === '127.0.0.1' ||
    cleaned === 'localhost' ||
    cleaned === '::1' ||
    cleaned === '[::1]'
  );
}

function extractHostnameFromHost(hostHeader: string): string {
  const trimmed = hostHeader.trim();
  if (!trimmed) return '';
  try {
    return new URL(`http://${trimmed}`).hostname;
  } catch {
    return trimmed.replace(/:\d+$/, '');
  }
}

export function createCsrfGuardMiddleware(
  allowedOrigins: readonly string[] = [],
): MiddlewareHandler {
  const allowedOriginSet = new Set(
    allowedOrigins.map((o) => o.trim().toLowerCase()).filter(Boolean),
  );
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (!WRITE_METHODS.has(method)) {
      return next();
    }

    const secFetchSite = c.req.header('sec-fetch-site');
    if (secFetchSite && secFetchSite.trim().toLowerCase() === 'cross-site') {
      return c.json(
        { error: 'csrf_blocked', message: '拒绝跨站管理请求' },
        403,
      );
    }

    const origin = c.req.header('origin');
    if (origin !== undefined) {
      const trimmedOrigin = origin.trim();
      if (!trimmedOrigin || trimmedOrigin.toLowerCase() === 'null') {
        return c.json(
          { error: 'csrf_blocked', message: '拒绝跨站管理请求' },
          403,
        );
      }

      let originUrl: URL;
      try {
        originUrl = new URL(trimmedOrigin);
      } catch {
        return c.json(
          { error: 'csrf_blocked', message: '拒绝跨站管理请求' },
          403,
        );
      }

      const reqHost =
        c.req.header('host')?.trim() || new URL(c.req.url).host;
      const sameHost =
        originUrl.host.toLowerCase() === reqHost.toLowerCase();
      const explicitlyAllowed = allowedOriginSet.has(
        originUrl.origin.toLowerCase(),
      );

      if (!sameHost && !explicitlyAllowed) {
        return c.json(
          { error: 'csrf_blocked', message: '拒绝跨站管理请求' },
          403,
        );
      }
    }

    const contentType = c.req.header('content-type');
    if (contentType !== undefined && contentType.trim() !== '') {
      const normalizedCt = contentType.trim().toLowerCase();
      const isAllowedMultipartUpload =
        (c.req.path === '/api/me/playground/audio/transcriptions' ||
          c.req.path === '/api/me/media/tasks') &&
        normalizedCt.startsWith('multipart/form-data') &&
        c.req.header('x-requested-with') === 'FlashStudio';
      if (!normalizedCt.startsWith('application/json') && !isAllowedMultipartUpload) {
        return c.json(
          {
            error: 'unsupported_media_type',
            message: '管理接口仅接受 application/json 请求体',
          },
          415,
        );
      }
    }

    return next();
  };
}

function isTrustedProxy(_c: Context, config: AppConfig): boolean {
  return Boolean(config.trustProxy);
}

export function getClientIp(c: Context, config: AppConfig): string {
  const env = c.env as NodeEnvBindings | undefined;
  const remoteAddress = env?.incoming?.socket?.remoteAddress;

  if (isTrustedProxy(c, config)) {
    const forwardedFor = c.req.header('x-forwarded-for');
    if (forwardedFor) {
      const hops = forwardedFor
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (hops.length > 0) {
        const trustedHops = Math.max(1, Math.floor(config.trustProxyHops || 1));
        const targetIndex = Math.max(0, hops.length - trustedHops);
        return hops[targetIndex]!;
      }
    }
    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) return realIp;
  }

  return remoteAddress || 'unknown';
}

export function isLoopbackRequest(c: Context, config: AppConfig): boolean {
  const forwardedFor = c.req.header('x-forwarded-for');
  if (forwardedFor !== undefined) {
    const hops = forwardedFor
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (hops.length === 0 || !hops.every((hop) => isLoopbackIp(hop))) {
      return false;
    }
  }

  const realIp = c.req.header('x-real-ip');
  if (realIp !== undefined && !isLoopbackIp(realIp)) {
    return false;
  }

  const env = c.env as NodeEnvBindings | undefined;
  const remoteAddress = env?.incoming?.socket?.remoteAddress;
  if (remoteAddress) {
    return isLoopbackIp(remoteAddress);
  }

  return config.allowInProcessLoopback;
}

export function isHttpsRequest(c: Context, config: AppConfig): boolean {
  if (c.req.url.startsWith('https://')) return true;
  if (!isTrustedProxy(c, config)) return false;
  const proto = c.req.header('x-forwarded-proto');
  if (proto) return proto.split(',')[0].trim().toLowerCase() === 'https';
  return false;
}

export function setSessionCookie(c: Context, rawToken: string, config: AppConfig): void {
  setCookie(c, SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttpsRequest(c, config),
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

function getPasswordState(deps: AuthDeps): {
  configured: boolean;
  source: 'env' | 'db' | 'none';
  dbHash: string | null;
} {
  if (deps.config.envAdminPassword) {
    return {
      configured: true,
      source: 'env',
      dbHash: null,
    };
  }
  const dbHash =
    deps.db.getSettingRaw<string>(ADMIN_PASSWORD_SETTING_KEY) ?? null;
  if (dbHash) {
    return {
      configured: true,
      source: 'db',
      dbHash,
    };
  }
  const identity = getIdentityRepo(deps);
  const adminUser = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME);
  if (adminUser?.passwordHash) {
    return {
      configured: true,
      source: 'db',
      dbHash: adminUser.passwordHash,
    };
  }
  return {
    configured: false,
    source: 'none',
    dbHash: null,
  };
}

export async function verifyAdminPassword(
  password: string,
  deps: AuthDeps,
): Promise<boolean> {
  const state = getPasswordState(deps);
  if (state.source === 'env' && deps.config.envAdminPassword) {
    const a = Buffer.from(password, 'utf8');
    const b = Buffer.from(deps.config.envAdminPassword, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
  if (state.source === 'db' && state.dbHash) {
    return verifyPassword(password, state.dbHash);
  }
  return false;
}

export function buildAuthenticatedUser(
  identity: IdentityRepository,
  user: UserRecord,
  opts?: { adminPasswordConfigured?: boolean },
): AuthenticatedUser {
  const merchantIds = identity.listMerchantsByOwner(user.id).map((m) => m.id);
  const hasPassword =
    user.username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME
      ? (opts?.adminPasswordConfigured ?? true)
      : user.passwordHash.trim().length > 0;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    walletMemberId: user.walletMemberId,
    allowedSourceTypes: [...user.allowedSourceTypes],
    merchantIds,
    mustChangePassword: user.mustChangePassword,
    hasPassword,
    email: user.email,
    emailVerified: user.email !== null && user.emailVerifiedAt !== null,
  };
}

interface ResolvedAuth {
  authenticated: boolean;
  user: AuthenticatedUser | null;
  sessionId: string | null;
  loopbackBypass: boolean;
  remotePasswordRequired: boolean;
  passwordConfigured: boolean;
  passwordSource: 'env' | 'db' | 'none';
  isLoopback: boolean;
}

function resolveRequestAuth(
  c: Context,
  deps: AuthDeps,
  options?: { touchSession?: boolean },
): ResolvedAuth {
  const identity = getIdentityRepo(deps);
  const state = getPasswordState(deps);
  const loopback = isLoopbackRequest(c, deps.config);
  const now = Date.now();
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);

  let rejectedKnownSession = false;

  if (rawToken) {
    const session = identity.getSessionByToken(rawToken, now);
    if (session) {
      const userRecord = identity.getUserById(session.userId);
      if (userRecord && userRecord.status === 'active') {
        let sessionActive = true;
        if (options?.touchSession) {
          const touched = identity.touchSession(session.id, {
            now,
            ttlMs: SESSION_TTL_MS,
            slideExpiry: true,
          });
          if (!touched) {
            sessionActive = false;
            rejectedKnownSession = true;
          } else if (now - session.lastSeenAt >= SLIDE_COOKIE_REFRESH_MS) {
            setSessionCookie(c, rawToken, deps.config);
          }
        }
        if (sessionActive) {
          return {
            authenticated: true,
            user: buildAuthenticatedUser(identity, userRecord, { adminPasswordConfigured: state.configured }),
            sessionId: session.id,
            loopbackBypass: false,
            remotePasswordRequired: false,
            passwordConfigured: state.configured,
            passwordSource: state.source,
            isLoopback: loopback,
          };
        }
      } else {
        // Session belongs to a disabled or deleted user
        rejectedKnownSession = true;
      }
    } else if (identity.hasKnownSessionToken(rawToken)) {
      // Session was explicitly revoked or expired
      rejectedKnownSession = true;
    }
  }

  const loopbackBypassAllowed =
    isLoopbackBindHost(deps.config.host) && !isProductionEnv(deps.config);

  if (
    !rejectedKnownSession &&
    !state.configured &&
    loopback &&
    loopbackBypassAllowed
  ) {
    const adminUser = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME);
    if (adminUser) {
      if (adminUser.status === 'active') {
        const authUser = buildAuthenticatedUser(identity, adminUser, { adminPasswordConfigured: false });
        return {
          authenticated: true,
          user: { ...authUser, role: 'operator' },
          sessionId: null,
          loopbackBypass: true,
          remotePasswordRequired: false,
          passwordConfigured: false,
          passwordSource: 'none',
          isLoopback: true,
        };
      }
    } else {
      return {
        authenticated: true,
        user: {
          id: 'usr_admin',
          username: BOOTSTRAP_ADMIN_USERNAME,
          displayName: '平台运营',
          role: 'operator',
          walletMemberId: null,
          allowedSourceTypes: [],
          merchantIds: [PLATFORM_MERCHANT_ID],
          mustChangePassword: false,
          hasPassword: false,
          email: null,
          emailVerified: false,
        },
        sessionId: null,
        loopbackBypass: true,
        remotePasswordRequired: false,
        passwordConfigured: false,
        passwordSource: 'none',
        isLoopback: true,
      };
    }
  }

  return {
    authenticated: false,
    user: null,
    sessionId: null,
    loopbackBypass: false,
    remotePasswordRequired: !state.configured && (!loopback || !loopbackBypassAllowed),
    passwordConfigured: state.configured,
    passwordSource: state.source,
    isLoopback: loopback,
  };
}

export function createSessionMiddleware(deps: AuthDeps): MiddlewareHandler {
  return async (c, next) => {
    const resolved = resolveRequestAuth(c, deps, { touchSession: true });
    c.set('user', resolved.user);
    c.set('sessionId', resolved.sessionId);
    c.set('authLoopbackBypass', resolved.loopbackBypass);
    c.set('authRemotePasswordRequired', resolved.remotePasswordRequired);
    await next();
  };
}

export const MUST_CHANGE_PASSWORD_EXEMPT_PATHS = new Set([
  '/api/auth/me',
  '/api/auth/status',
  '/api/auth/change-password',
  '/api/auth/password',
  '/api/auth/logout',
  '/api/auth/login',
  '/api/auth/login/verify-totp',
]);

export function isMustChangePasswordBlocked(
  c: Context,
  user: AuthenticatedUser,
): boolean {
  if (!user.mustChangePassword) return false;
  if (c.req.path.startsWith('/api/public/')) return false;
  return !MUST_CHANGE_PASSWORD_EXEMPT_PATHS.has(c.req.path);
}

export function createMustChangePasswordMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const user = c.get('user');
    if (user && isMustChangePasswordBlocked(c, user)) {
      return c.json(
        {
          error: 'password_change_required',
          message: '当前账号需要先修改初始密码后才能访问该接口',
        },
        403,
      );
    }
    await next();
  };
}

export function requireAuth(): MiddlewareHandler {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) {
      if (c.get('authRemotePasswordRequired')) {
        return c.json(
          {
            error: 'admin_password_required',
            message:
              '当前处于生产模式或非回环地址访问，已禁用免密直通，请先配置 FLASH_STUDIO_ADMIN_PASSWORD 环境变量或设置管理员密码。',
          },
          403,
        );
      }
      return c.json(
        {
          error: 'unauthorized',
          message: '请先登录',
        },
        401,
      );
    }
    if (isMustChangePasswordBlocked(c, user)) {
      return c.json(
        {
          error: 'password_change_required',
          message: '当前账号需要先修改初始密码后才能访问业务接口',
        },
        403,
      );
    }
    await next();
  };
}

export function requireOperator(): MiddlewareHandler {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) {
      if (c.get('authRemotePasswordRequired')) {
        return c.json(
          {
            error: 'admin_password_required',
            message:
              '当前处于生产模式或非回环地址访问，已禁用免密直通，请先配置 FLASH_STUDIO_ADMIN_PASSWORD 环境变量或设置管理员密码。',
          },
          403,
        );
      }
      return c.json(
        {
          error: 'unauthorized',
          message: '请先登录管理控制台',
        },
        401,
      );
    }
    if (isMustChangePasswordBlocked(c, user)) {
      return c.json(
        {
          error: 'password_change_required',
          message: '当前账号需要先修改初始密码后才能访问管理接口',
        },
        403,
      );
    }
    if (user.role !== 'operator') {
      return c.json(
        {
          error: 'forbidden',
          message: '需要运营方权限才能访问此接口',
        },
        403,
      );
    }
    await next();
  };
}

export function getAuthStatus(
  c: Context,
  deps: AuthDeps,
): AuthStatusResponse {
  const state = getPasswordState(deps);
  const loopback = isLoopbackRequest(c, deps.config);
  const sysSettings = deps.db.getSystemSettings();
  const publicQuotaPageEnabled = sysSettings.relayQuota.publicQuotaPageEnabled;
  const registrationMode = sysSettings.registrationMode;
  const merchantOnboarding = sysSettings.merchantOnboarding;
  const featureFlags = sysSettings.featureFlags;
  const credits = sysSettings.credits;

  // Reuse middleware-resolved context if present; otherwise resolve directly
  const contextUser = c.get('user');
  if (contextUser !== undefined) {
    return {
      authenticated: contextUser !== null,
      passwordConfigured: state.configured,
      passwordSource: state.source,
      loopbackBypass: Boolean(c.get('authLoopbackBypass')),
      isLoopback: loopback,
      publicQuotaPageEnabled,
      registrationMode,
      merchantOnboarding,
      featureFlags,
      user: contextUser,
      credits,
    };
  }

  const resolved = resolveRequestAuth(c, deps, { touchSession: false });
  return {
    authenticated: resolved.authenticated,
    passwordConfigured: resolved.passwordConfigured,
    passwordSource: resolved.passwordSource,
    loopbackBypass: resolved.loopbackBypass,
    isLoopback: resolved.isLoopback,
    publicQuotaPageEnabled,
    registrationMode,
    merchantOnboarding,
    featureFlags,
    user: resolved.user,
    credits,
  };
}

const loginSchema = z.object({
  username: z.string().max(254).optional(),
  password: z.string().min(1, '请输入密码'),
});

const verifyTotpSchema = z.object({
  challengeId: z.string().trim().min(1, '缺少验证票据').max(128),
  totpCode: z.string().trim().min(6, '请输入 6 位验证码').max(16),
});

const updatePasswordSchema = z.object({
  currentPassword: z.string().optional(),
  newPassword: z.string().min(6, '密码长度至少为 6 位').max(128),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().optional(),
  newPassword: z.string().min(6, '密码长度至少为 6 位').max(128),
});

export function createAuthRoutes(deps: AuthDeps): Hono {
  const router = new Hono();
  const identity = getIdentityRepo(deps);
  const loginLimiter = createIpFailureLimiter(
    LOGIN_RATE_WINDOW_MS,
    LOGIN_MAX_FAILURES,
    MAX_TRACKED_LOGIN_IPS,
  );
  const passwordChangeLimiter = createIpFailureLimiter(
    LOGIN_RATE_WINDOW_MS,
    LOGIN_MAX_FAILURES,
    MAX_TRACKED_LOGIN_IPS,
  );
  const registerLimiter = createIpFailureLimiter(
    LOGIN_RATE_WINDOW_MS,
    LOGIN_MAX_FAILURES,
    MAX_TRACKED_LOGIN_IPS,
  );
  const totpVerifyLimiter = createIpFailureLimiter(
    LOGIN_RATE_WINDOW_MS,
    LOGIN_MAX_FAILURES,
    MAX_TRACKED_LOGIN_IPS,
  );
  const totpChallengeStore = getOrCreateTotpChallengeStore(deps.db);

  registerEmailAuthRoutes(router, deps, identity);

  router.get('/me', (c) => {
    return c.json(getAuthStatus(c, deps));
  });

  router.get('/status', (c) => {
    return c.json(getAuthStatus(c, deps));
  });

  router.post('/login', async (c) => {
    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limitState = loginLimiter.checkAndBegin(clientIp, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `登录尝试过于频繁，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    let authenticatedRecord: UserRecord | undefined;
    try {
      const body = await c.req.json().catch(() => null);
      const parsed = loginSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }

      const rawUsername = parsed.data.username?.trim() ?? '';
      const adminState = getPasswordState(deps);
      const adminUser = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME);

      const isBootstrapAdminUsername =
        rawUsername.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME;
      // Always route bootstrap 'admin' through getPasswordState() so password-only
      // and username='admin' logins never diverge on password source.
      const useAdminSource = !rawUsername || isBootstrapAdminUsername;

      if (useAdminSource) {
        if (!adminState.configured) {
          return c.json(
            {
              error: 'password_not_configured',
              message: '当前未设置管理密码，本机可直接免密进入。',
            },
            400,
          );
        }

        if (!(await verifyAdminPassword(parsed.data.password, deps))) {
          loginLimiter.recordFailure(clientIp, Date.now());
          return c.json(
            {
              error: 'invalid_credentials',
              message: rawUsername ? '用户名或密码错误' : '密码错误',
            },
            401,
          );
        }

        if (!adminUser || adminUser.status !== 'active') {
          return c.json(
            {
              error: 'account_disabled',
              message: '账号已被禁用',
            },
            403,
          );
        }

        authenticatedRecord = adminUser;
      } else {
        const identifierLooksLikeEmail = rawUsername.includes('@');
        const targetUser = identifierLooksLikeEmail
          ? identity.getUserByEmail(rawUsername)
          : identity.getUserByUsername(rawUsername);
        if (
          !targetUser ||
          !targetUser.passwordHash ||
          (identifierLooksLikeEmail && targetUser.emailVerifiedAt === null)
        ) {
          loginLimiter.recordFailure(clientIp, Date.now());
          return c.json(
            {
              error: 'invalid_credentials',
              message: '用户名或密码错误',
            },
            401,
          );
        }

        const valid = await identity.verifyUserPassword(
          targetUser,
          parsed.data.password,
        );
        if (!valid) {
          loginLimiter.recordFailure(clientIp, Date.now());
          return c.json(
            {
              error: 'invalid_credentials',
              message: '用户名或密码错误',
            },
            401,
          );
        }

        if (targetUser.status !== 'active') {
          return c.json(
            {
              error: 'account_disabled',
              message: '账号已被禁用',
            },
            403,
          );
        }

        authenticatedRecord = targetUser;
      }
    } finally {
      limitState.release();
    }

    loginLimiter.clear(clientIp);

    if (isTotpEnabled(deps.db, authenticatedRecord.id)) {
      const challenge = totpChallengeStore.issue(authenticatedRecord.id, now);
      return c.json({ need2fa: true, challengeId: challenge.id });
    }

    const userAgent = c.req.header('user-agent') ?? '';
    const { rawToken } = identity.createSession({
      userId: authenticatedRecord.id,
      ttlMs: SESSION_TTL_MS,
      ip: clientIp,
      userAgent,
      now,
    });
    identity.touchUserLastLogin(authenticatedRecord.id, now);
    setSessionCookie(c, rawToken, deps.config);
    if (authenticatedRecord.role === 'operator') {
      deps.db.recordSecurityAudit({
        actorUserId: authenticatedRecord.id,
        action: 'operator_login',
        targetType: 'user',
        targetId: authenticatedRecord.id,
        details: { username: authenticatedRecord.username, ip: clientIp },
        now,
      });
    }

    const authUser = buildAuthenticatedUser(identity, authenticatedRecord);
    return c.json({ ok: true, user: authUser });
  });

  router.post('/login/verify-totp', async (c) => {
    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limitState = totpVerifyLimiter.checkAndBegin(clientIp, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `两步验证失败次数过多，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    try {
      const body = await c.req.json().catch(() => null);
      const parsed = verifyTotpSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }

      // Keep the challenge alive across wrong codes (bounded attempts) so a
      // typo does not force a fresh username/password round-trip. It is
      // invalidated on success or once the attempt budget is exhausted.
      const challenge = totpChallengeStore.peek(parsed.data.challengeId, now);
      if (!challenge) {
        totpVerifyLimiter.recordFailure(clientIp, Date.now());
        return c.json(
          { error: 'invalid_challenge', message: '验证已过期，请重新登录' },
          401,
        );
      }

      const targetUser = identity.getUserById(challenge.userId);
      if (!targetUser || targetUser.status !== 'active') {
        totpChallengeStore.consume(challenge.id, now);
        totpVerifyLimiter.recordFailure(clientIp, Date.now());
        return c.json(
          { error: 'account_disabled', message: '账号已被禁用' },
          403,
        );
      }

      const totpOk = verifyTotpForLogin(
        deps.db,
        deps.config.secret,
        targetUser.id,
        parsed.data.totpCode,
      );
      const viaBackupCode = !totpOk
        ? consumeBackupCode(deps.db, targetUser.id, parsed.data.totpCode)
        : false;
      if (!totpOk && !viaBackupCode) {
        const remaining = totpChallengeStore.recordFailure(
          challenge.id,
          TOTP_CHALLENGE_MAX_ATTEMPTS,
          now,
        );
        totpVerifyLimiter.recordFailure(clientIp, Date.now());
        return c.json(
          {
            error: 'invalid_2fa_code',
            message:
              remaining > 0
                ? `两步验证码不正确，还可重试 ${remaining} 次`
                : '两步验证码不正确，请重新登录',
          },
          401,
        );
      }

      totpChallengeStore.consume(challenge.id, now);

      totpVerifyLimiter.clear(clientIp);
      const userAgent = c.req.header('user-agent') ?? '';
      const { rawToken } = identity.createSession({
        userId: targetUser.id,
        ttlMs: SESSION_TTL_MS,
        ip: clientIp,
        userAgent,
        now,
      });
      identity.touchUserLastLogin(targetUser.id, now);
      setSessionCookie(c, rawToken, deps.config);
      if (targetUser.role === 'operator') {
        deps.db.recordSecurityAudit({
          actorUserId: targetUser.id,
          action: 'operator_login',
          targetType: 'user',
          targetId: targetUser.id,
          details: {
            username: targetUser.username,
            ip: clientIp,
            via: viaBackupCode ? 'totp_backup_code' : 'totp',
          },
          now,
        });
      }

      const authUser = buildAuthenticatedUser(identity, targetUser);
      return c.json({ ok: true, user: authUser, viaBackupCode });
    } finally {
      limitState.release();
    }
  });
  registerPasswordAuthRoutes(router, deps, identity, registerLimiter);

  router.post('/logout', (c) => {
    const rawToken = getCookie(c, SESSION_COOKIE_NAME);
    if (rawToken) {
      identity.revokeSessionByToken(rawToken);
    }
    deleteCookie(c, SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttpsRequest(c, deps.config),
    });
    return c.json({ ok: true });
  });

  // Legacy admin password management (used by Settings page)
  router.post('/password', async (c) => {
    const user = c.get('user');
    if (!user) {
      return c.json({ error: 'unauthorized', message: '请先登录' }, 401);
    }
    if (user.role !== 'operator') {
      return c.json(
        { error: 'forbidden', message: '仅运营方可以修改系统管理密码' },
        403,
      );
    }

    const state = getPasswordState(deps);
    if (state.source === 'env') {
      return c.json(
        {
          error: 'env_locked',
          message:
            '当前密码由环境变量 FLASH_STUDIO_ADMIN_PASSWORD 管理，请修改环境变量后重启服务。',
        },
        400,
      );
    }

    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limitState = passwordChangeLimiter.checkAndBegin(clientIp, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `密码验证失败次数过多，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    let newPassword = '';
    try {
      const body = await c.req.json().catch(() => null);
      const parsed = updatePasswordSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }

      if (state.configured) {
        if (
          !parsed.data.currentPassword ||
          !(await verifyAdminPassword(parsed.data.currentPassword, deps))
        ) {
          passwordChangeLimiter.recordFailure(clientIp, Date.now());
          return c.json(
            {
              error: 'invalid_credentials',
              message: '当前密码不正确',
            },
            401,
          );
        }
      }
      newPassword = parsed.data.newPassword;
    } finally {
      limitState.release();
    }

    passwordChangeLimiter.clear(clientIp);
    const newHash = await hashPassword(newPassword);
    deps.db.setSettingRaw(ADMIN_PASSWORD_SETTING_KEY, newHash);
    deps.db.recordSecurityAudit({
      actorUserId: user.id,
      action: 'admin_password_updated',
      targetType: 'settings',
      targetId: ADMIN_PASSWORD_SETTING_KEY,
      details: { username: user.username, ip: clientIp },
    });

    const adminUser = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME);
    if (adminUser) {
      identity.clearUserPasswordHash(adminUser.id, {
        mustChangePassword: false,
        revokeSessions: true,
      });

      if (user.id === adminUser.id) {
        const userAgent = c.req.header('user-agent') ?? '';
        const { rawToken } = identity.createSession({
          userId: adminUser.id,
          ttlMs: SESSION_TTL_MS,
          ip: clientIp,
          userAgent,
        });
        setSessionCookie(c, rawToken, deps.config);
      }
    }

    return c.json({ ok: true, passwordConfigured: true });
  });

  // Self-service password change for any logged-in user
  router.post('/change-password', async (c) => {
    const user = c.get('user');
    if (!user) {
      return c.json({ error: 'unauthorized', message: '请先登录' }, 401);
    }

    const currentSessionId = c.get('sessionId');
    const isBootstrapAdmin =
      user.username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME;
    const adminState = getPasswordState(deps);

    if (isBootstrapAdmin && adminState.source === 'env') {
      return c.json(
        {
          error: 'env_locked',
          message:
            '当前管理员密码由环境变量 FLASH_STUDIO_ADMIN_PASSWORD 管理，请修改环境变量后重启服务。',
        },
        400,
      );
    }

    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limitState = passwordChangeLimiter.checkAndBegin(clientIp, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `密码验证失败次数过多，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    let newUserPassword = '';
    let firstTimePasswordSet = false;
    try {
      const body = await c.req.json().catch(() => null);
      const parsed = changePasswordSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }

      if (isBootstrapAdmin) {
        if (!adminState.configured) {
          return c.json(
            {
              error: 'password_not_configured',
              message: '当前未设置管理密码，请先在设置中配置初始密码。',
            },
            400,
          );
        }
        if (!parsed.data.currentPassword) {
          return c.json({ error: 'invalid_request', message: '请输入当前密码' }, 400);
        }

        const valid = await verifyAdminPassword(
          parsed.data.currentPassword,
          deps,
        );
        if (!valid) {
          passwordChangeLimiter.recordFailure(clientIp, Date.now());
          return c.json(
            {
              error: 'invalid_credentials',
              message: '当前密码不正确',
            },
            401,
          );
        }

        passwordChangeLimiter.clear(clientIp);
        const newHash = await hashPassword(parsed.data.newPassword);
        deps.db.setSettingRaw(ADMIN_PASSWORD_SETTING_KEY, newHash);
        identity.clearUserPasswordHash(user.id, {
          mustChangePassword: false,
          revokeSessions: true,
          exceptSessionId: currentSessionId ?? undefined,
        });

        if (!currentSessionId) {
          const userAgent = c.req.header('user-agent') ?? '';
          const { rawToken } = identity.createSession({
            userId: user.id,
            ttlMs: SESSION_TTL_MS,
            ip: clientIp,
            userAgent,
          });
          setSessionCookie(c, rawToken, deps.config);
        }

        deps.db.recordSecurityAudit({
          actorUserId: user.id,
          action: 'password_changed',
          targetType: 'user',
          targetId: user.id,
          details: { username: user.username, ip: clientIp },
        });
        return c.json({ ok: true });
      }

      const userRecord = identity.getUserById(user.id);
      if (!userRecord || userRecord.status !== 'active') {
        return c.json({ error: 'unauthorized', message: '账号不存在或已停用' }, 401);
      }

      const hasExistingPassword = userRecord.passwordHash.trim().length > 0;
      if (hasExistingPassword) {
        if (!parsed.data.currentPassword) {
          return c.json({ error: 'invalid_request', message: '请输入当前密码' }, 400);
        }
        const valid = await identity.verifyUserPassword(
          userRecord,
          parsed.data.currentPassword,
        );
        if (!valid) {
          passwordChangeLimiter.recordFailure(clientIp, Date.now());
          return c.json(
            { error: 'invalid_credentials', message: '当前密码不正确' },
            401,
          );
        }
      } else {
        firstTimePasswordSet = true;
      }
      newUserPassword = parsed.data.newPassword;
    } finally {
      limitState.release();
    }

    passwordChangeLimiter.clear(clientIp);
    await identity.setUserPassword(user.id, newUserPassword, {
      mustChangePassword: false,
      revokeSessions: true,
      exceptSessionId: currentSessionId ?? undefined,
    });
    deps.db.recordSecurityAudit({
      actorUserId: user.id,
      action: 'password_changed',
      targetType: 'user',
      targetId: user.id,
      details: { username: user.username, ip: clientIp, firstTimePasswordSet },
    });

    return c.json({ ok: true });
  });

  return router;
}
