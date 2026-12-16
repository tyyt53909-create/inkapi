import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { AppConfig } from '../config.js';
import {
  evaluateOAuthWelcomeGrant,
  type OAuthProviderId,
} from '../core/oauth/anti-abuse.js';
import {
  appendQueryParamsToPath,
  generateOAuthState,
  generatePkcePair,
  resolveOAuthPublicOrigin,
  sanitizeRedirectPath,
} from '../core/oauth/pkce.js';
import {
  OAuthProviderError,
  buildOAuthAuthorizeUrl,
  exchangeOAuthCodeForProfile,
  isOAuthProviderId,
  listPublicOAuthProviders,
  resolveOAuthProviders,
  type OAuthProviderOverrides,
} from '../core/oauth/providers.js';
import type { IdentityRepository, UserRecord } from '../db/identity-repo.js';
import { isTotpEnabled } from '../db/identity-totp.js';
import {
  OAuthLastAuthMethodError,
  OAuthReferralRepository,
  OAuthSubjectConflictError,
  ReferralConflictError,
  ReferralValidationError,
} from '../db/oauth-referral-repo.js';
import {
  OAUTH_NONCE_COOKIE_NAME,
  OAUTH_NONCE_COOKIE_PATH,
  OAUTH_NONCE_MAX_AGE_SEC,
  generateOAuthNonce,
  getOrCreateTotpChallengeStore,
  hashOAuthNonce,
  verifyOAuthNonceHash,
} from '../db/oauth-state-helpers.js';
import {
  RedeemConflictError,
  RedeemGoneError,
  RedeemNotFoundError,
  RedeemRepository,
  RedeemValidationError,
} from '../db/redeem-repo.js';
import type { FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  buildAuthenticatedUser,
  getClientIp,
  isHttpsRequest,
  requireAuth,
} from './auth.js';

export interface OAuthRouteDeps {
  config: AppConfig;
  db: FlashDatabase;
  identity: IdentityRepository;
  repo: FlashRepository;
  redeem?: RedeemRepository;
  oauthRepo?: OAuthReferralRepository;
  providerOverrides?: OAuthProviderOverrides;
}

const OAUTH_SECURITY_HANDSHAKE_NOTE =
  '全程启用 OAuth 2.0 state 与 PKCE (S256) 校验，只读取公开标识与账号资历用于防刷，不索取代码仓库写权限。';

const NO_EMAIL_AUTO_MERGE_WARNING = {
  badge: '老用户必读 · 安全红线',
  title: '已有 Flash Studio 老账号？请先用原方式登录，再手动绑定第三方账号',
  body: '为守住资金与账户归属安全，系统严格以「第三方平台唯一 ID」作为登录锚点，绝不按邮箱自动合并存量账户。如果你此前已用邮箱注册或存有内测余额，直接点击 GitHub / Google / LinuxDO 登录会开出一个全新的空白账号；正确做法是先用老账号密码登录，再去「安全中心 → 第三方账号绑定」手动关联。',
  secondaryCta: '我知道了，先用邮箱密码登录',
};

function prefersJsonResponse(c: Context): boolean {
  const accept = (c.req.header('accept') ?? '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

function setOAuthSessionCookie(
  c: Context,
  rawToken: string,
  config: AppConfig,
): void {
  setCookie(c, SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttpsRequest(c, config),
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

function setOAuthNonceCookie(
  c: Context,
  rawNonce: string,
  config: AppConfig,
): void {
  setCookie(c, OAUTH_NONCE_COOKIE_NAME, rawNonce, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttpsRequest(c, config),
    path: OAUTH_NONCE_COOKIE_PATH,
    maxAge: OAUTH_NONCE_MAX_AGE_SEC,
  });
}

function clearOAuthNonceCookie(c: Context, config: AppConfig): void {
  setCookie(c, OAUTH_NONCE_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttpsRequest(c, config),
    path: OAUTH_NONCE_COOKIE_PATH,
    maxAge: 0,
  });
}

function isInviteRedeemError(err: unknown): boolean {
  return (
    err instanceof RedeemNotFoundError ||
    err instanceof RedeemGoneError ||
    err instanceof RedeemValidationError ||
    err instanceof RedeemConflictError
  );
}

function pickUniqueUsername(
  identity: IdentityRepository,
  provider: OAuthProviderId,
  rawCandidate: string,
): string {
  const cleaned = rawCandidate
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 24);
  const base = cleaned.length >= 2 ? cleaned : `${provider}_user`;
  if (!identity.getUserByUsername(base)) {
    return base;
  }
  const prefixed = `${provider}_${base}`.slice(0, 28);
  if (!identity.getUserByUsername(prefixed)) {
    return prefixed;
  }
  for (let i = 0; i < 8; i += 1) {
    const suffix = crypto.randomBytes(3).toString('hex');
    const candidate = `${base.slice(0, 24)}_${suffix}`;
    if (!identity.getUserByUsername(candidate)) {
      return candidate;
    }
  }
  return `${provider}_${crypto.randomBytes(5).toString('hex')}`;
}

function pickUniqueWalletName(repo: FlashRepository, baseName: string): string {
  const clean = baseName.trim().slice(0, 60) || '个人钱包';
  if (!repo.getMemberByName(clean)) {
    return clean;
  }
  let suffix = 2;
  while (repo.getMemberByName(`${clean}-${suffix}`)) {
    suffix += 1;
  }
  return `${clean}-${suffix}`;
}

function respondOAuthFailure(
  c: Context,
  status: 400 | 401 | 403 | 409 | 502,
  errorCode: string,
  message: string,
  options?: {
    redirectBase?: string;
    provider?: string;
  },
): Response {
  if (prefersJsonResponse(c)) {
    return c.json(
      {
        error: errorCode,
        message,
        ...(options?.provider ? { provider: options.provider } : {}),
      },
      status,
    );
  }
  const target = appendQueryParamsToPath(
    options?.redirectBase ?? '/app/overview',
    {
      oauth_error: errorCode,
      provider: options?.provider,
    },
  );
  return c.redirect(target, 302);
}

export function createOAuthRoutes(deps: OAuthRouteDeps): Hono {
  const router = new Hono();
  const oauthRepo = deps.oauthRepo ?? new OAuthReferralRepository(deps.db);

  router.get('/providers', (c) => {
    const providers = resolveOAuthProviders(deps.providerOverrides);
    return c.json({
      providers: listPublicOAuthProviders(providers),
      securityHandshakeNote: OAUTH_SECURITY_HANDSHAKE_NOTE,
      noEmailAutoMergeWarning: NO_EMAIL_AUTO_MERGE_WARNING,
    });
  });

  router.get('/:provider/start', (c) => {
    const rawProvider = c.req.param('provider').trim().toLowerCase();
    if (!isOAuthProviderId(rawProvider)) {
      return c.json(
        { error: 'unknown_oauth_provider', message: '不支持的第三方登录提供商' },
        404,
      );
    }

    const providers = resolveOAuthProviders(deps.providerOverrides);
    const providerCfg = providers[rawProvider];
    if (!providerCfg.enabled) {
      return c.json(
        {
          error: 'oauth_provider_disabled',
          message: `${providerCfg.displayName} 第三方登录尚未启用`,
        },
        503,
      );
    }

    const rawMode = (c.req.query('mode') ?? 'login').trim().toLowerCase();
    const mode = rawMode === 'bind' ? 'bind' : 'login';
    const currentUser = c.get('user');
    if (mode === 'bind' && !currentUser) {
      return c.json(
        { error: 'unauthorized', message: '请先登录原账号后再手动绑定第三方账号' },
        401,
      );
    }

    const defaultRedirect =
      mode === 'bind' ? '/app/user/settings' : '/app/overview';
    const redirectTo = sanitizeRedirectPath(
      c.req.query('redirect'),
      defaultRedirect,
    );
    const referralCode = c.req.query('ref')?.trim().slice(0, 64) || null;
    const inviteCode =
      (c.req.query('inviteCode') ?? c.req.query('invite_code'))
        ?.trim()
        .slice(0, 64) || null;

    const rawState = generateOAuthState();
    const rawNonce = generateOAuthNonce();
    const nonceHash = hashOAuthNonce(rawNonce);
    const pkce = generatePkcePair();
    oauthRepo.createAuthState({
      rawState,
      provider: rawProvider,
      codeVerifier: pkce.codeVerifier,
      mode,
      userId: mode === 'bind' ? currentUser!.id : null,
      redirectTo,
      referralCode,
      nonceHash,
      inviteCode,
    });

    setOAuthNonceCookie(c, rawNonce, deps.config);

    const origin = resolveOAuthPublicOrigin(c, deps.config);
    const redirectUri = `${origin}/api/auth/oauth/${rawProvider}/callback`;
    const authorizeUrl = buildOAuthAuthorizeUrl(providerCfg, {
      state: rawState,
      codeChallenge: pkce.codeChallenge,
      redirectUri,
    });

    c.header('Cache-Control', 'no-store');
    return c.redirect(authorizeUrl, 302);
  });

  router.get('/:provider/callback', async (c) => {
    c.header('Cache-Control', 'no-store');
    const rawNonce = getCookie(c, OAUTH_NONCE_COOKIE_NAME);
    clearOAuthNonceCookie(c, deps.config);

    const rawProvider = c.req.param('provider').trim().toLowerCase();
    if (!isOAuthProviderId(rawProvider)) {
      return respondOAuthFailure(
        c,
        400,
        'unknown_oauth_provider',
        '不支持的第三方登录提供商',
      );
    }

    const providers = resolveOAuthProviders(deps.providerOverrides);
    const providerCfg = providers[rawProvider];
    if (!providerCfg.enabled) {
      return respondOAuthFailure(
        c,
        400,
        'oauth_provider_disabled',
        `${providerCfg.displayName} 第三方登录尚未启用`,
        { provider: rawProvider },
      );
    }

    const providerErr = c.req.query('error')?.trim();
    if (providerErr) {
      return respondOAuthFailure(
        c,
        400,
        'oauth_provider_denied',
        `第三方授权已取消或被拒绝（${providerErr}）`,
        { provider: rawProvider },
      );
    }

    const rawState = c.req.query('state')?.trim() ?? '';
    const code = c.req.query('code')?.trim() ?? '';
    if (!rawState || !code) {
      return respondOAuthFailure(
        c,
        400,
        'oauth_missing_params',
        '回调缺少 state 或 code 参数',
        { provider: rawProvider },
      );
    }

    const now = Date.now();
    const stateRow = oauthRepo.consumeAuthState(rawState, rawProvider, now);
    if (!stateRow) {
      return respondOAuthFailure(
        c,
        400,
        'oauth_invalid_or_expired_state',
        'OAuth state 校验失败、已过期或已被重复使用，请重新发起登录。',
        { provider: rawProvider },
      );
    }

    if (!verifyOAuthNonceHash(rawNonce, stateRow.nonceHash)) {
      deps.db.recordSecurityAudit({
        actorUserId: null,
        action: 'oauth_csrf_mismatch',
        targetType: 'oauth',
        targetId: rawProvider,
        details: {
          provider: rawProvider,
          hasCookie: Boolean(rawNonce),
          ip: getClientIp(c, deps.config),
        },
      });
      return respondOAuthFailure(
        c,
        403,
        'oauth_csrf_mismatch',
        'OAuth 安全校验失败（跨站防伪令牌缺失或不匹配），请重新发起登录。',
        { redirectBase: stateRow.redirectTo, provider: rawProvider },
      );
    }

    const origin = resolveOAuthPublicOrigin(c, deps.config);
    const redirectUri = `${origin}/api/auth/oauth/${rawProvider}/callback`;
    let profile;
    try {
      profile = await exchangeOAuthCodeForProfile(providerCfg, {
        code,
        codeVerifier: stateRow.codeVerifier,
        redirectUri,
      });
    } catch (err) {
      const msg =
        err instanceof OAuthProviderError
          ? err.message
          : '第三方授权换取用户信息失败';
      return respondOAuthFailure(c, 502, 'oauth_exchange_failed', msg, {
        redirectBase: stateRow.redirectTo,
        provider: rawProvider,
      });
    }

    const clientIp = getClientIp(c, deps.config);
    const userAgent = c.req.header('user-agent') ?? '';

    // --- Flow A: Manual Bind for already authenticated user ---
    if (stateRow.mode === 'bind') {
      const currentUser = c.get('user');
      if (!currentUser || !stateRow.userId || currentUser.id !== stateRow.userId) {
        return respondOAuthFailure(
          c,
          403,
          'oauth_bind_session_mismatch',
          '当前登录会话与发起绑定时的账号不一致，请重新登录后重试。',
          { redirectBase: '/app/user/settings', provider: rawProvider },
        );
      }

      let grantCredits = 0;
      try {
        deps.db.withSavepoint('sp_oauth_manual_bind', () => {
          oauthRepo.bindIdentityInTransaction({
            userId: currentUser.id,
            profile,
            now,
          });
          const evaluation = evaluateOAuthWelcomeGrant(
            {
              provider: profile.provider,
              trustLevel: profile.trustLevel,
              accountCreatedAt: profile.accountCreatedAt,
            },
            now,
          );
          const grantRes = oauthRepo.applyWelcomeGrantInTransaction({
            userId: currentUser.id,
            walletMemberId: currentUser.walletMemberId,
            profile,
            evaluation,
            clientIp,
            repo: deps.repo,
            now,
          });
          grantCredits = grantRes.granted ? grantRes.grantCredits : 0;
        });
      } catch (err) {
        if (err instanceof OAuthSubjectConflictError) {
          return respondOAuthFailure(
            c,
            409,
            'oauth_subject_already_bound',
            err.message,
            { redirectBase: stateRow.redirectTo, provider: rawProvider },
          );
        }
        throw err;
      }

      deps.db.recordSecurityAudit({
        actorUserId: currentUser.id,
        action: 'oauth_identity_bound',
        targetType: 'user',
        targetId: currentUser.id,
        details: {
          provider: rawProvider,
          subjectId: profile.subjectId,
          grantCredits,
          ip: clientIp,
        },
      });

      if (prefersJsonResponse(c)) {
        return c.json({
          ok: true,
          mode: 'bind',
          provider: rawProvider,
          subjectId: profile.subjectId,
          grantCredits,
        });
      }
      return c.redirect(
        appendQueryParamsToPath(stateRow.redirectTo, {
          oauth_bound: rawProvider,
          oauth_grant_credits: grantCredits > 0 ? grantCredits : undefined,
        }),
        302,
      );
    }

    // --- Flow B: Login or Register via (provider, provider_subject_id) ---
    const existingBinding = oauthRepo.findIdentityBySubject(
      rawProvider,
      profile.subjectId,
    );

    if (existingBinding) {
      const userRecord = deps.identity.getUserById(existingBinding.userId);
      if (!userRecord || userRecord.status !== 'active') {
        return respondOAuthFailure(
          c,
          403,
          'account_disabled',
          '该第三方账号绑定的主账号已被停用或不存在。',
          { redirectBase: '/app/overview', provider: rawProvider },
        );
      }

      // Refresh metadata safely
      deps.db.withSavepoint('sp_oauth_login_touch', () => {
        oauthRepo.bindIdentityInTransaction({
          userId: userRecord.id,
          profile,
          now,
        });
      });

      // Enforce TOTP 2FA before issuing any login session cookie
      if (isTotpEnabled(deps.db, userRecord.id)) {
        const totpChallengeStore = getOrCreateTotpChallengeStore(deps.db);
        const challenge = totpChallengeStore.issue(userRecord.id, now);
        deps.db.recordSecurityAudit({
          actorUserId: userRecord.id,
          action: 'oauth_login_totp_required',
          targetType: 'user',
          targetId: userRecord.id,
          details: {
            provider: rawProvider,
            subjectId: profile.subjectId,
            ip: clientIp,
          },
        });
        if (prefersJsonResponse(c)) {
          return c.json({
            ok: false,
            need2fa: true,
            challengeId: challenge.id,
            mode: 'login',
            provider: rawProvider,
          });
        }
        return c.redirect(
          appendQueryParamsToPath(sanitizeRedirectPath(stateRow.redirectTo), {
            oauth_2fa: '1',
            challenge_id: challenge.id,
            provider: rawProvider,
          }),
          302,
        );
      }

      deps.identity.touchUserLastLogin(userRecord.id, now);

      const session = deps.identity.createSession({
        userId: userRecord.id,
        ttlMs: SESSION_TTL_MS,
        ip: clientIp,
        userAgent,
        now,
      });
      setOAuthSessionCookie(c, session.rawToken, deps.config);

      deps.db.recordSecurityAudit({
        actorUserId: userRecord.id,
        action: 'oauth_login_success',
        targetType: 'user',
        targetId: userRecord.id,
        details: {
          provider: rawProvider,
          subjectId: profile.subjectId,
          ip: clientIp,
        },
      });

      if (prefersJsonResponse(c)) {
        return c.json({
          ok: true,
          mode: 'login',
          isNewUser: false,
          user: buildAuthenticatedUser(deps.identity, userRecord),
        });
      }
      return c.redirect(sanitizeRedirectPath(stateRow.redirectTo), 302);
    }

    const verifiedEmail =
      profile.email && profile.emailVerified ? profile.email : null;

    // ABSOLUTE SECURITY REDLINE: NEVER auto-merge by email!
    if (verifiedEmail) {
      const existingEmailUser = deps.identity.getUserByEmail(verifiedEmail);
      if (existingEmailUser) {
        deps.db.recordSecurityAudit({
          actorUserId: null,
          action: 'oauth_email_conflict_blocked',
          targetType: 'user',
          targetId: existingEmailUser.id,
          details: {
            provider: rawProvider,
            subjectId: profile.subjectId,
            ip: clientIp,
          },
        });
        return respondOAuthFailure(
          c,
          409,
          'oauth_email_conflict_manual_bind_required',
          '检测到该第三方账号的邮箱已存在站内老账号。为守住资金与账户归属安全，系统严禁按邮箱自动合并，请先使用原账号密码登录，再前往「安全中心 → 第三方账号绑定」手动关联。',
          { redirectBase: '/app/overview', provider: rawProvider },
        );
      }
    }

    const sysSettings = deps.db.getSystemSettings();
    if (sysSettings.registrationMode === 'closed') {
      return respondOAuthFailure(
        c,
        403,
        'oauth_registration_closed',
        '当前站点已关闭新用户注册。若您已有站内账号，请先登录后在安全中心手动绑定第三方账号。',
        { redirectBase: '/app/overview', provider: rawProvider },
      );
    }

    const redeemRepo = deps.redeem ?? new RedeemRepository(deps.db);
    if (sysSettings.registrationMode === 'invite') {
      if (!stateRow.inviteCode) {
        return respondOAuthFailure(
          c,
          403,
          'invite_code_required',
          '当前站点仅限凭邀请码注册，请先填写有效的注册邀请码后再通过第三方账号注册。',
          { redirectBase: '/app/overview', provider: rawProvider },
        );
      }
      try {
        redeemRepo.validateInviteCodePrecheck(stateRow.inviteCode, now);
      } catch (err) {
        if (isInviteRedeemError(err)) {
          return respondOAuthFailure(
            c,
            403,
            'invalid_invite_code',
            err instanceof Error ? err.message : '注册邀请码无效或已失效',
            { redirectBase: '/app/overview', provider: rawProvider },
          );
        }
        throw err;
      }
    }

    const evaluation = evaluateOAuthWelcomeGrant(
      {
        provider: profile.provider,
        trustLevel: profile.trustLevel,
        accountCreatedAt: profile.accountCreatedAt,
      },
      now,
    );

    let createdUser!: UserRecord;
    let rawToken = '';
    let grantCredits = 0;
    let grantTierLabel = evaluation.tierLabel;
    let referralBound = false;

    try {
      deps.db.withSavepoint('sp_oauth_register_user', () => {
        const username = pickUniqueUsername(
          deps.identity,
          rawProvider,
          profile.username,
        );
        const displayName = (profile.displayName || username).slice(0, 60);
        const walletName = pickUniqueWalletName(deps.repo, displayName);
        const wallet = deps.repo.createMember({
          name: walletName,
          enabled: true,
          totalCostLimitCny: 0,
          enforceTotalCostLimit: true,
          notes: `OAuth 自助注册个人钱包（${rawProvider}）`,
        });

        createdUser = deps.identity.createUserWithHashSync({
          username,
          displayName,
          passwordHash: '',
          role: 'user',
          status: 'active',
          walletMemberId: wallet.id,
        });

        if (verifiedEmail) {
          deps.identity.setUserEmail(createdUser.id, verifiedEmail, now);
          createdUser = deps.identity.getUserById(createdUser.id)!;
        }

        if (sysSettings.registrationMode === 'invite' && stateRow.inviteCode) {
          redeemRepo.consumeInviteCodeInTransaction({
            code: stateRow.inviteCode,
            userId: createdUser.id,
            walletMemberId: wallet.id,
            repo: deps.repo,
            now,
          });
        }

        oauthRepo.bindIdentityInTransaction({
          userId: createdUser.id,
          profile,
          now,
        });

        oauthRepo.getOrCreateUserReferral(createdUser.id, now);
        if (stateRow.referralCode) {
          try {
            oauthRepo.bindReferrer({
              refereeUserId: createdUser.id,
              referralCode: stateRow.referralCode,
              now,
            });
            referralBound = true;
          } catch (refErr) {
            if (
              !(
                refErr instanceof ReferralValidationError ||
                refErr instanceof ReferralConflictError
              )
            ) {
              throw refErr;
            }
          }
        }

        const grantRes = oauthRepo.applyWelcomeGrantInTransaction({
          userId: createdUser.id,
          walletMemberId: wallet.id,
          profile,
          evaluation,
          clientIp,
          repo: deps.repo,
          now,
        });
        grantCredits = grantRes.granted ? grantRes.grantCredits : 0;
        grantTierLabel = grantRes.tierLabel;

        const session = deps.identity.createSession({
          userId: createdUser.id,
          ttlMs: SESSION_TTL_MS,
          ip: clientIp,
          userAgent,
          now,
        });
        rawToken = session.rawToken;
        deps.identity.touchUserLastLogin(createdUser.id, now);
      });
    } catch (err) {
      deps.repo.invalidateCaches();
      deps.db.invalidateMerchantCache();
      if (isInviteRedeemError(err)) {
        return respondOAuthFailure(
          c,
          403,
          'invalid_invite_code',
          err instanceof Error ? err.message : '注册邀请码无效或已失效',
          { redirectBase: '/app/overview', provider: rawProvider },
        );
      }
      throw err;
    }

    setOAuthSessionCookie(c, rawToken, deps.config);

    deps.db.recordSecurityAudit({
      actorUserId: createdUser.id,
      action: 'oauth_register_success',
      targetType: 'user',
      targetId: createdUser.id,
      details: {
        provider: rawProvider,
        subjectId: profile.subjectId,
        grantCredits,
        grantTierLabel,
        referralBound,
        ip: clientIp,
      },
    });

    if (prefersJsonResponse(c)) {
      return c.json(
        {
          ok: true,
          mode: 'login',
          isNewUser: true,
          user: buildAuthenticatedUser(deps.identity, createdUser),
          welcomeGrant: {
            granted: grantCredits > 0,
            grantCredits,
            tierLabel: grantTierLabel,
            reason: evaluation.reason,
          },
          referralBound,
        },
        201,
      );
    }

    return c.redirect(
      appendQueryParamsToPath(stateRow.redirectTo, {
        oauth_welcome: grantCredits > 0 ? String(grantCredits) : '0',
        provider: rawProvider,
      }),
      302,
    );
  });

  return router;
}

export function createMeOAuthBindingsRoutes(deps: OAuthRouteDeps): Hono {
  const router = new Hono();
  const oauthRepo = deps.oauthRepo ?? new OAuthReferralRepository(deps.db);
  router.use('*', requireAuth());

  router.get('/', (c) => {
    const authUser = c.get('user')!;
    const userRecord = deps.identity.getUserById(authUser.id);
    const hasPassword = Boolean(
      userRecord?.passwordHash && userRecord.passwordHash.trim().length > 0,
    );
    const bindings = oauthRepo.listUserIdentities(authUser.id);
    const providers = resolveOAuthProviders(deps.providerOverrides);

    return c.json({
      hasPassword,
      canUnbind: hasPassword || bindings.length > 1,
      bindings: bindings.map((item) => ({
        id: item.id,
        provider: item.provider,
        providerSubjectId: item.providerSubjectId,
        providerUsername: item.providerUsername,
        providerEmail: item.providerEmail,
        trustLevel: item.trustLevel,
        accountCreatedAt: item.accountCreatedAt,
        createdAt: item.createdAt,
      })),
      providers: listPublicOAuthProviders(providers).map((p) => ({
        ...p,
        bindUrl: `/api/auth/oauth/${p.id}/start?mode=bind&redirect=${encodeURIComponent('/app/user/settings')}`,
      })),
    });
  });

  router.delete('/:provider', (c) => {
    const authUser = c.get('user')!;
    const rawProvider = c.req.param('provider').trim().toLowerCase();
    if (!isOAuthProviderId(rawProvider)) {
      return c.json(
        { error: 'unknown_oauth_provider', message: '不支持的第三方提供商' },
        404,
      );
    }

    try {
      const res = oauthRepo.unbindIdentity({
        userId: authUser.id,
        provider: rawProvider,
        identityRepo: deps.identity,
      });
      if (!res.unbound) {
        return c.json(
          { error: 'not_found', message: '当前账户未绑定该第三方账号' },
          404,
        );
      }

      deps.db.recordSecurityAudit({
        actorUserId: authUser.id,
        action: 'oauth_identity_unbound',
        targetType: 'user',
        targetId: authUser.id,
        details: {
          provider: rawProvider,
          ip: getClientIp(c, deps.config),
        },
      });

      return c.json({ ok: true, provider: rawProvider });
    } catch (err) {
      if (err instanceof OAuthLastAuthMethodError) {
        return c.json(
          {
            error: 'last_auth_method_protected',
            message: err.message,
          },
          400,
        );
      }
      throw err;
    }
  });

  return router;
}
