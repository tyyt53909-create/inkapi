import crypto from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { createMailer } from '../core/mailer.js';
import { hashToken } from '../db/crypto.js';
import {
  EmailVerificationRepository,
  type EmailCodePurpose,
} from '../db/email-verification-repo.js';
import {
  IdentityConflictError,
  type IdentityRepository,
  type UserRecord,
} from '../db/identity-repo.js';
import { OAuthReferralRepository } from '../db/oauth-referral-repo.js';
import {
  RedeemGoneError,
  RedeemNotFoundError,
  RedeemRepository,
  RedeemValidationError,
} from '../db/redeem-repo.js';
import {
  createIpFailureLimiter,
  getClientIp,
  type AuthDeps,
} from './auth.js';

const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
const MAX_TRACKED_LOGIN_IPS = 2000;

export const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
export const EMAIL_CODE_RESEND_COOLDOWN_MS = 60 * 1000;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
const EMAIL_CODE_SEND_WINDOW_MS = 60 * 60 * 1000;
const EMAIL_CODE_MAX_SENDS_PER_EMAIL = 5;
const EMAIL_CODE_MAX_SENDS_PER_IP = 10;
const EMAIL_CONFIRM_MAX_FAILURES = 20;
const EMAIL_RESET_TICKET_TTL_MS = 10 * 60 * 1000;
const EMAIL_MAX_LENGTH = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const emailStartSchema = z.object({
  email: z.string().trim().max(EMAIL_MAX_LENGTH),
  purpose: z.enum(['bind', 'reset']),
});

const emailConfirmSchema = z.object({
  email: z.string().trim().max(EMAIL_MAX_LENGTH),
  code: z.string().trim().regex(/^\d{6}$/, '验证码为 6 位数字'),
  purpose: z.enum(['bind', 'reset']),
});

const emailPasswordResetSchema = z.object({
  email: z.string().trim().max(EMAIL_MAX_LENGTH),
  resetToken: z.string().trim().min(20).max(256),
  newPassword: z.string().min(6, '密码长度至少为 6 位').max(128),
});

const registerStartSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2, '用户名长度至少为 2 位')
    .max(32, '用户名长度不能超过 32 位')
    .regex(
      /^[a-zA-Z0-9_.-]+$/,
      '用户名仅支持字母、数字、下划线、点与连字符',
    ),
  email: z.string().trim().max(EMAIL_MAX_LENGTH),
  displayName: z.string().trim().max(60).optional(),
  inviteCode: z.string().trim().max(64).optional(),
  referralCode: z.string().trim().max(64).optional(),
});

export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!email || email.length > EMAIL_MAX_LENGTH || !EMAIL_RE.test(email)) {
    return '';
  }
  return email;
}

function generateEmailCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function hashEmailCode(
  secret: string,
  purpose: EmailCodePurpose,
  email: string,
  code: string,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`email-code:v1:${purpose}:${email}:${code}`, 'utf8')
    .digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function buildEmailMessage(
  purpose: 'bind' | 'reset' | 'register',
  code: string,
): { subject: string; text: string; html: string } {
  const action =
    purpose === 'bind'
      ? '绑定邮箱'
      : purpose === 'register'
        ? '注册账号'
        : '重置登录密码';
  const subject = `【Flash Studio】${action}验证码`;
  const text = [
    `你正在进行${action}，验证码为：${code}`,
    '',
    '验证码 10 分钟内有效，仅可使用一次。',
    '如果这不是你本人的操作，请忽略此邮件，不要将验证码泄露给任何人。',
  ].join('\n');
  const html = [
    `<p>你正在进行${action}，验证码为：</p>`,
    `<p style="font-size:24px;font-weight:700;letter-spacing:4px">${code}</p>`,
    '<p>验证码 10 分钟内有效，仅可使用一次。</p>',
    '<p style="color:#666">如果这不是你本人的操作，请忽略此邮件，不要将验证码泄露给任何人。</p>',
  ].join('');
  return { subject, text, html };
}

export function registerEmailAuthRoutes(
  router: Hono,
  deps: AuthDeps,
  identity: IdentityRepository,
): void {
  const mailer = deps.mailer ?? createMailer(deps.config);
  const emailRepo = new EmailVerificationRepository(deps.db);

  const emailSendLimiter = createIpFailureLimiter(
    EMAIL_CODE_SEND_WINDOW_MS,
    EMAIL_CODE_MAX_SENDS_PER_IP,
    MAX_TRACKED_LOGIN_IPS,
  );
  const emailTargetSendLimiter = createIpFailureLimiter(
    EMAIL_CODE_SEND_WINDOW_MS,
    EMAIL_CODE_MAX_SENDS_PER_EMAIL,
    5000,
  );
  const emailConfirmLimiter = createIpFailureLimiter(
    LOGIN_RATE_WINDOW_MS,
    EMAIL_CONFIRM_MAX_FAILURES,
    MAX_TRACKED_LOGIN_IPS,
  );
  const emailPasswordResetLimiter = createIpFailureLimiter(
    LOGIN_RATE_WINDOW_MS,
    LOGIN_MAX_FAILURES,
    MAX_TRACKED_LOGIN_IPS,
  );

  router.post('/register/start', async (c) => {
    const settings = deps.db.getSystemSettings();
    if (settings.registrationMode === 'closed') {
      return c.json(
        {
          error: 'registration_closed',
          message: '当前站点未开放自助注册，请联系管理员',
        },
        403,
      );
    }

    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const ipBlocked = emailSendLimiter.checkBlocked(clientIp, now);
    if (ipBlocked.blocked) {
      c.header('retry-after', String(ipBlocked.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `验证码发送过于频繁，请 ${ipBlocked.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    const body = await c.req.json().catch(() => null);
    const parsed = registerStartSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '注册参数无效',
        },
        400,
      );
    }

    const email = normalizeEmail(parsed.data.email);
    if (!email) {
      return c.json(
        { error: 'invalid_email', message: '请输入有效的邮箱地址' },
        400,
      );
    }

    const username = parsed.data.username;
    if (
      username.toLowerCase() === 'admin' ||
      identity.getUserByUsername(username)
    ) {
      return c.json(
        { error: 'conflict', message: `用户名「${username}」已被占用` },
        409,
      );
    }
    if (identity.getUserByEmail(email)) {
      return c.json(
        { error: 'email_taken', message: '该邮箱已绑定其他账号' },
        409,
      );
    }

    const inviteCode = parsed.data.inviteCode?.trim() || '';
    if (settings.registrationMode === 'invite') {
      if (!inviteCode) {
        return c.json(
          {
            error: 'invite_code_required',
            message: '当前站点仅限凭邀请码注册，请输入注册邀请码',
          },
          400,
        );
      }
      const redeemRepo = deps.redeem ?? new RedeemRepository(deps.db);
      try {
        redeemRepo.validateInviteCodePrecheck(inviteCode, now);
      } catch (err) {
        if (err instanceof RedeemNotFoundError) {
          return c.json(
            { error: 'invalid_invite_code', message: err.message },
            404,
          );
        }
        if (err instanceof RedeemGoneError) {
          return c.json({ error: 'invite_code_gone', message: err.message }, 410);
        }
        if (err instanceof RedeemValidationError) {
          return c.json({ error: 'invalid_request', message: err.message }, 400);
        }
        throw err;
      }
    }

    const referralCode = parsed.data.referralCode?.trim() || '';
    if (referralCode) {
      const referralRepo = new OAuthReferralRepository(deps.db);
      if (!referralRepo.getUserReferralByCode(referralCode)) {
        return c.json(
          { error: 'invalid_referral', message: '邀请码无效或不存在' },
          400,
        );
      }
    }

    const emailBlocked = emailTargetSendLimiter.checkBlocked(email, now);
    if (emailBlocked.blocked) {
      c.header('retry-after', String(emailBlocked.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `该邮箱验证码发送过于频繁，请 ${emailBlocked.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    const lastSentAt = emailRepo.getLastCodeAt(email, 'register');
    if (
      lastSentAt !== null &&
      now - lastSentAt < EMAIL_CODE_RESEND_COOLDOWN_MS
    ) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil(
          (EMAIL_CODE_RESEND_COOLDOWN_MS - (now - lastSentAt)) / 1000,
        ),
      );
      c.header('retry-after', String(retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `请 ${retryAfterSec} 秒后再发送验证码`,
        },
        429,
      );
    }

    const code = generateEmailCode();
    const codeHash = hashEmailCode(deps.config.secret, 'register', email, code);
    emailRepo.invalidateActiveCodes(email, 'register', now);
    emailRepo.createCode({
      userId: '',
      email,
      purpose: 'register',
      codeHash,
      ttlMs: EMAIL_CODE_TTL_MS,
      now,
      ip: clientIp,
      maxAttempts: EMAIL_CODE_MAX_ATTEMPTS,
    });
    emailSendLimiter.recordFailure(clientIp, now);
    emailTargetSendLimiter.recordFailure(email, now);

    try {
      await mailer.send({
        to: email,
        ...buildEmailMessage('register', code),
      });
    } catch (err) {
      console.error(
        '[auth] failed to send registration verification email:',
        err instanceof Error ? err.message : err,
      );
      return c.json(
        {
          error: 'email_send_failed',
          message: '验证码邮件发送失败，请稍后重试或检查邮件配置',
        },
        502,
      );
    }

    return c.json({
      ok: true,
      expiresInSec: Math.floor(EMAIL_CODE_TTL_MS / 1000),
      resendAfterSec: Math.floor(EMAIL_CODE_RESEND_COOLDOWN_MS / 1000),
    });
  });

  router.post('/email/start', async (c) => {
    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const ipBlocked = emailSendLimiter.checkBlocked(clientIp, now);
    if (ipBlocked.blocked) {
      c.header('retry-after', String(ipBlocked.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `验证码发送过于频繁，请 ${ipBlocked.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }

    const body = await c.req.json().catch(() => null);
    const parsed = emailStartSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    const email = normalizeEmail(parsed.data.email);
    if (!email) {
      return c.json(
        { error: 'invalid_email', message: '请输入有效的邮箱地址' },
        400,
      );
    }
    const purpose = parsed.data.purpose;
    const genericOk = {
      ok: true,
      expiresInSec: Math.floor(EMAIL_CODE_TTL_MS / 1000),
    };

    let targetUser: UserRecord | undefined;
    if (purpose === 'bind') {
      const currentUser = c.get('user');
      if (!currentUser) {
        return c.json({ error: 'unauthorized', message: '请先登录' }, 401);
      }
      const record = identity.getUserById(currentUser.id);
      if (!record) {
        return c.json(
          {
            error: 'email_bind_unsupported',
            message: '当前免密会话不支持绑定邮箱，请使用账号密码登录后再试',
          },
          400,
        );
      }
      const conflict = identity.getUserByEmail(email);
      if (conflict && conflict.id !== record.id) {
        return c.json(
          { error: 'email_taken', message: '该邮箱已绑定其他账号' },
          409,
        );
      }
      if (record.email === email && record.emailVerifiedAt !== null) {
        return c.json({ ok: true, alreadyVerified: true });
      }
      targetUser = record;
    } else {
      targetUser = identity.getUserByEmail(email);
    }

    const emailBlocked = emailTargetSendLimiter.checkBlocked(email, now);
    if (emailBlocked.blocked || !targetUser) {
      if (purpose === 'bind') {
        c.header(
          'retry-after',
          String(emailBlocked.blocked ? emailBlocked.retryAfterSec : 60),
        );
        return c.json(
          { error: 'too_many_attempts', message: '该邮箱验证码发送过于频繁' },
          429,
        );
      }
      // Never reveal whether an account exists for password reset.
      return c.json(genericOk);
    }

    const lastSentAt = emailRepo.getLastCodeAt(email, purpose);
    if (
      lastSentAt !== null &&
      now - lastSentAt < EMAIL_CODE_RESEND_COOLDOWN_MS
    ) {
      if (purpose === 'bind') {
        const retryAfterSec = Math.max(
          1,
          Math.ceil(
            (EMAIL_CODE_RESEND_COOLDOWN_MS - (now - lastSentAt)) / 1000,
          ),
        );
        c.header('retry-after', String(retryAfterSec));
        return c.json(
          {
            error: 'too_many_attempts',
            message: `请 ${retryAfterSec} 秒后再发送验证码`,
          },
          429,
        );
      }
      return c.json(genericOk);
    }

    if (purpose === 'reset' && targetUser.emailVerifiedAt === null) {
      return c.json(genericOk);
    }

    const code = generateEmailCode();
    const codeHash = hashEmailCode(
      deps.config.secret,
      purpose,
      email,
      code,
    );
    emailRepo.invalidateActiveCodes(email, purpose, now);
    emailRepo.createCode({
      userId: targetUser.id,
      email,
      purpose,
      codeHash,
      ttlMs: EMAIL_CODE_TTL_MS,
      now,
      ip: clientIp,
      maxAttempts: EMAIL_CODE_MAX_ATTEMPTS,
    });
    emailSendLimiter.recordFailure(clientIp, now);
    emailTargetSendLimiter.recordFailure(email, now);

    const message = buildEmailMessage(purpose, code);
    try {
      await mailer.send({ to: email, ...message });
    } catch (err) {
      console.error(
        '[auth] failed to send verification email:',
        err instanceof Error ? err.message : err,
      );
      if (purpose === 'bind') {
        return c.json(
          {
            error: 'email_send_failed',
            message: '验证码邮件发送失败，请稍后重试或检查邮件配置',
          },
          502,
        );
      }
      return c.json(genericOk);
    }

    return c.json({
      ...genericOk,
      resendAfterSec: Math.floor(EMAIL_CODE_RESEND_COOLDOWN_MS / 1000),
    });
  });

  router.post('/email/confirm', async (c) => {
    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limitState = emailConfirmLimiter.checkAndBegin(clientIp, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: '验证码尝试过于频繁，请稍后重试',
        },
        429,
      );
    }

    try {
      const body = await c.req.json().catch(() => null);
      const parsed = emailConfirmSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }
      const email = normalizeEmail(parsed.data.email);
      if (!email) {
        return c.json(
          { error: 'invalid_email', message: '请输入有效的邮箱地址' },
          400,
        );
      }
      const purpose = parsed.data.purpose;
      const currentUser = c.get('user');
      if (purpose === 'bind') {
        if (!currentUser) {
          return c.json({ error: 'unauthorized', message: '请先登录' }, 401);
        }
        if (!identity.getUserById(currentUser.id)) {
          return c.json(
            {
              error: 'email_bind_unsupported',
              message: '当前免密会话不支持绑定邮箱，请使用账号密码登录后再试',
            },
            400,
          );
        }
      }

      const codeRow = emailRepo.getLatestActiveCode(email, purpose, now);
      if (!codeRow) {
        emailConfirmLimiter.recordFailure(clientIp, now);
        return c.json(
          { error: 'invalid_code', message: '验证码无效或已过期' },
          400,
        );
      }
      const expected = codeRow.codeHash;
      const actual = hashEmailCode(
        deps.config.secret,
        purpose,
        email,
        parsed.data.code,
      );
      if (!safeEqualHex(expected, actual)) {
        const attempts = emailRepo.recordFailedAttempt(codeRow.id);
        if (attempts >= codeRow.maxAttempts) {
          emailRepo.tryConsume(codeRow.id, now);
        }
        emailConfirmLimiter.recordFailure(clientIp, now);
        return c.json(
          { error: 'invalid_code', message: '验证码无效或已过期' },
          400,
        );
      }
      if (!emailRepo.tryConsume(codeRow.id, now)) {
        return c.json(
          { error: 'invalid_code', message: '验证码无效或已过期' },
          400,
        );
      }
      emailConfirmLimiter.clear(clientIp);

      if (purpose === 'bind') {
        const user = currentUser!;
        const conflict = identity.getUserByEmail(email);
        if (conflict && conflict.id !== user.id) {
          return c.json(
            { error: 'email_taken', message: '该邮箱已绑定其他账号' },
            409,
          );
        }
        try {
          identity.setUserEmail(user.id, email, now);
        } catch (err) {
          if (err instanceof IdentityConflictError) {
            return c.json(
              { error: 'email_taken', message: '该邮箱已绑定其他账号' },
              409,
            );
          }
          throw err;
        }
        deps.db.recordSecurityAudit({
          actorUserId: user.id,
          action: 'email_bound',
          targetType: 'user',
          targetId: user.id,
          details: { email },
          now,
        });
        return c.json({ ok: true, email });
      }

      const target = identity.getUserByEmail(email);
      if (!target || target.emailVerifiedAt === null) {
        return c.json(
          { error: 'invalid_code', message: '验证码无效或已过期' },
          400,
        );
      }
      const resetToken = crypto.randomBytes(32).toString('base64url');
      emailRepo.invalidateActiveCodes(email, 'reset_ticket', now);
      emailRepo.createTicket({
        userId: target.id,
        email,
        tokenHash: hashToken(resetToken),
        ttlMs: EMAIL_RESET_TICKET_TTL_MS,
        now,
        ip: clientIp,
      });
      return c.json({
        ok: true,
        resetToken,
        expiresInSec: Math.floor(EMAIL_RESET_TICKET_TTL_MS / 1000),
      });
    } finally {
      limitState.release();
    }
  });

  router.post('/password/reset', async (c) => {
    const now = Date.now();
    const clientIp = getClientIp(c, deps.config);
    const limitState = emailPasswordResetLimiter.checkAndBegin(clientIp, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: '重置尝试过于频繁，请稍后重试',
        },
        429,
      );
    }

    let email = '';
    let newPassword = '';
    try {
      const body = await c.req.json().catch(() => null);
      const parsed = emailPasswordResetSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }
      email = normalizeEmail(parsed.data.email);
      if (!email) {
        return c.json(
          { error: 'invalid_request', message: '请输入有效的邮箱地址' },
          400,
        );
      }
      const target = identity.getUserByEmail(email);
      if (!target || target.emailVerifiedAt === null) {
        emailPasswordResetLimiter.recordFailure(clientIp, now);
        return c.json(
          { error: 'invalid_token', message: '重置凭证无效或已过期' },
          400,
        );
      }
      const ticket = emailRepo.findTicket(
        email,
        hashToken(parsed.data.resetToken),
        now,
      );
      if (!ticket || !emailRepo.tryConsume(ticket.id, now)) {
        emailPasswordResetLimiter.recordFailure(clientIp, now);
        return c.json(
          { error: 'invalid_token', message: '重置凭证无效或已过期' },
          400,
        );
      }
      newPassword = parsed.data.newPassword;
    } finally {
      limitState.release();
    }

    const target = identity.getUserByEmail(email);
    if (!target) {
      return c.json(
        { error: 'invalid_token', message: '重置凭证无效或已过期' },
        400,
      );
    }
    emailPasswordResetLimiter.clear(clientIp);
    await identity.setUserPassword(target.id, newPassword, {
      mustChangePassword: false,
      revokeSessions: true,
    });
    emailRepo.invalidateActiveCodes(email, 'reset');
    emailRepo.invalidateActiveCodes(email, 'reset_ticket');
    deps.db.recordSecurityAudit({
      actorUserId: target.id,
      action: 'password_reset_via_email',
      targetType: 'user',
      targetId: target.id,
      details: { email, ip: clientIp },
      now,
    });
    return c.json({ ok: true });
  });
}
