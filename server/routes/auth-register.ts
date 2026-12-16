import type { Hono } from 'hono';
import { z } from 'zod';
import type { AuthDeps } from './auth.js';
import {
  buildAuthenticatedUser,
  getClientIp,
  SESSION_TTL_MS,
  setSessionCookie,
} from './auth.js';
import type { createIpFailureLimiter } from './auth-rate-limit.js';
import {
  hashEmailCode,
  normalizeEmail,
  safeEqualHex,
} from './auth-email.js';
import { hashPassword } from '../db/crypto.js';
import { EmailVerificationRepository } from '../db/email-verification-repo.js';
import {
  IdentityConflictError,
  IdentityRepository,
  IdentityValidationError,
  type UserRecord,
} from '../db/identity-repo.js';
import {
  OAuthReferralRepository,
  ReferralConflictError,
  ReferralValidationError,
} from '../db/oauth-referral-repo.js';
import {
  RedeemConflictError,
  RedeemGoneError,
  RedeemNotFoundError,
  RedeemRepository,
  RedeemValidationError,
} from '../db/redeem-repo.js';
import { BOOTSTRAP_ADMIN_USERNAME } from '../db/sqlite.js';
import type { FlashRepository } from '../db/repositories.js';

const registerSchema = z
  .object({
    username: z
      .string()
      .trim()
      .min(2, '用户名长度至少为 2 位')
      .max(32, '用户名长度不能超过 32 位')
      .regex(
        /^[a-zA-Z0-9_.-]+$/,
        '用户名仅支持字母、数字、下划线、点与连字符',
      ),
    displayName: z.string().trim().max(60).optional(),
    email: z.string().trim().max(254).optional(),
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, '验证码为 6 位数字')
      .optional(),
    password: z.string().min(6, '密码长度至少为 6 位').max(128),
    inviteCode: z.string().trim().max(64).optional(),
    referralCode: z.string().trim().max(64).optional(),
  })
  .superRefine((data, ctx) => {
    const hasEmail = Boolean(data.email && data.email.trim());
    if (hasEmail && !data.code) {
      ctx.addIssue({
        code: 'custom',
        path: ['code'],
        message: '请输入邮箱验证码',
      });
    }
    if (!hasEmail && data.code) {
      ctx.addIssue({
        code: 'custom',
        path: ['email'],
        message: '请先填写邮箱',
      });
    }
  });

class RegistrationEmailCodeError extends Error {}

function pickUniqueRegisterWalletName(
  repo: FlashRepository,
  baseName: string,
): string {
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

export function registerPasswordAuthRoutes(
  router: Hono,
  deps: AuthDeps,
  identity: IdentityRepository,
  registerLimiter: ReturnType<typeof createIpFailureLimiter>,
): void {
  const emailVerificationRepo = new EmailVerificationRepository(deps.db);
  const oauthReferralRepo = new OAuthReferralRepository(deps.db);

  router.post('/register', async (c) => {
    const mode = deps.db.getSystemSettings().registrationMode;
    if (mode === 'closed') {
      return c.json(
        {
          error: 'registration_closed',
          message: '当前站点未开放自助注册，请联系管理员',
        },
        403,
      );
    }

    if (!deps.repo) {
      return c.json(
        { error: 'service_unavailable', message: '注册服务未初始化' },
        503,
      );
    }
    const redeemRepo = deps.redeem ?? new RedeemRepository(deps.db);

    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limitState = registerLimiter.checkAndBegin(clientIp, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `注册尝试过于频繁，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    let username = '';
    let displayName = '';
    let email = '';
    let emailCodeId = '';
    let inviteCode = '';
    let referralCode = '';
    let passwordHash = '';
    try {
      const body = await c.req.json().catch(() => null);
      const parsed = registerSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '注册参数无效',
          },
          400,
        );
      }

      username = parsed.data.username;
      displayName = parsed.data.displayName?.trim() || username;
      inviteCode = parsed.data.inviteCode?.trim() || '';
      referralCode = parsed.data.referralCode?.trim() || '';

      if (parsed.data.email && parsed.data.email.trim()) {
        email = normalizeEmail(parsed.data.email);
        if (!email) {
          return c.json(
            { error: 'invalid_email', message: '请输入有效的邮箱地址' },
            400,
          );
        }
        if (identity.getUserByEmail(email)) {
          return c.json(
            { error: 'email_taken', message: '该邮箱已绑定其他账号' },
            409,
          );
        }
      }

      if (
        username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME ||
        identity.getUserByUsername(username)
      ) {
        return c.json(
          { error: 'conflict', message: `用户名「${username}」已被占用` },
          409,
        );
      }

      if (mode === 'invite') {
        if (!inviteCode) {
          return c.json(
            {
              error: 'invite_code_required',
              message: '当前站点仅限凭邀请码注册，请输入注册邀请码',
            },
            400,
          );
        }
        try {
          redeemRepo.validateInviteCodePrecheck(inviteCode, now);
        } catch (err) {
          registerLimiter.recordFailure(clientIp, Date.now());
          if (err instanceof RedeemNotFoundError) {
            return c.json(
              { error: 'invalid_invite_code', message: err.message },
              404,
            );
          }
          if (err instanceof RedeemGoneError) {
            return c.json(
              { error: 'invite_code_gone', message: err.message },
              410,
            );
          }
          if (err instanceof RedeemValidationError) {
            return c.json(
              { error: 'invalid_request', message: err.message },
              400,
            );
          }
          throw err;
        }
      }

      if (referralCode) {
        if (!oauthReferralRepo.getUserReferralByCode(referralCode)) {
          return c.json(
            { error: 'invalid_referral', message: '邀请码无效或不存在' },
            400,
          );
        }
      }

      if (email) {
        const codeRow = emailVerificationRepo.getLatestActiveCode(
          email,
          'register',
          now,
        );
        if (!codeRow) {
          registerLimiter.recordFailure(clientIp, Date.now());
          return c.json(
            { error: 'invalid_code', message: '验证码无效或已过期' },
            400,
          );
        }
        const expected = codeRow.codeHash;
        const actual = hashEmailCode(
          deps.config.secret,
          'register',
          email,
          parsed.data.code!.trim(),
        );
        if (!safeEqualHex(expected, actual)) {
          const attempts = emailVerificationRepo.recordFailedAttempt(
            codeRow.id,
          );
          if (attempts >= codeRow.maxAttempts) {
            emailVerificationRepo.tryConsume(codeRow.id, now);
          }
          registerLimiter.recordFailure(clientIp, Date.now());
          return c.json(
            { error: 'invalid_code', message: '验证码无效或已过期' },
            400,
          );
        }
        emailCodeId = codeRow.id;
      }

      passwordHash = await hashPassword(parsed.data.password);
    } finally {
      limitState.release();
    }

    const repo = deps.repo;
    let createdUser!: UserRecord;
    let grantedCreditCny = 0;
    let referralBound = false;
    let rawToken = '';
    const userAgent = c.req.header('user-agent') ?? '';

    try {
      deps.db.withSavepoint('sp_register_user', () => {
        const walletName = pickUniqueRegisterWalletName(repo, displayName);
        const wallet = repo.createMember({
          name: walletName,
          totalCostLimitCny: 0,
          enforceTotalCostLimit: true,
          notes: mode === 'invite' ? '邀请码注册自动创建' : '自助注册自动创建',
        });

        createdUser = identity.createUserWithHashSync({
          username,
          displayName,
          passwordHash,
          role: 'user',
          status: 'active',
          walletMemberId: wallet.id,
          mustChangePassword: false,
        });

        if (email) {
          if (
            !emailCodeId ||
            !emailVerificationRepo.tryConsume(emailCodeId, now)
          ) {
            throw new RegistrationEmailCodeError('验证码无效或已过期');
          }
          identity.setUserEmail(createdUser.id, email, now);
          createdUser = identity.getUserById(createdUser.id)!;
        }

        if (mode === 'invite') {
          const consumed = redeemRepo.consumeInviteCodeInTransaction({
            code: inviteCode,
            userId: createdUser.id,
            walletMemberId: wallet.id,
            repo,
            now,
          });
          grantedCreditCny = consumed.creditCny;
        }

        if (referralCode) {
          oauthReferralRepo.bindReferrer({
            refereeUserId: createdUser.id,
            referralCode,
            now,
          });
          referralBound = true;
        }

        const session = identity.createSession({
          userId: createdUser.id,
          ttlMs: SESSION_TTL_MS,
          ip: clientIp,
          userAgent,
          now,
        });
        rawToken = session.rawToken;
        identity.touchUserLastLogin(createdUser.id, now);
      });
    } catch (err) {
      deps.repo.invalidateCaches();
      deps.db.invalidateMerchantCache();

      if (err instanceof RegistrationEmailCodeError) {
        registerLimiter.recordFailure(clientIp, Date.now());
        return c.json(
          { error: 'invalid_code', message: err.message },
          400,
        );
      }
      if (err instanceof ReferralValidationError) {
        return c.json(
          { error: 'invalid_referral', message: err.message },
          400,
        );
      }
      if (err instanceof ReferralConflictError) {
        return c.json(
          { error: 'referral_conflict', message: err.message },
          409,
        );
      }
      if (err instanceof IdentityConflictError) {
        return c.json(
          { error: 'conflict', message: `用户名「${username}」或邮箱已被占用` },
          409,
        );
      }
      if (err instanceof IdentityValidationError) {
        return c.json({ error: 'invalid_request', message: err.message }, 400);
      }
      if (
        err instanceof RedeemNotFoundError ||
        err instanceof RedeemGoneError ||
        err instanceof RedeemValidationError ||
        err instanceof RedeemConflictError
      ) {
        registerLimiter.recordFailure(clientIp, Date.now());
        const status =
          err instanceof RedeemNotFoundError
            ? 404
            : err instanceof RedeemGoneError
              ? 410
              : err instanceof RedeemConflictError
                ? 409
                : 400;
        return c.json({ error: 'invite_code_error', message: err.message }, status);
      }
      throw err;
    }

    // Count completed open/invite registrations against per-IP window to prevent bot account floods
    registerLimiter.recordFailure(clientIp, Date.now());
    setSessionCookie(c, rawToken, deps.config);

    return c.json(
      {
        ok: true,
        user: buildAuthenticatedUser(identity, createdUser),
        grantedCreditCny,
        referralBound,
      },
      201,
    );
  });

}
