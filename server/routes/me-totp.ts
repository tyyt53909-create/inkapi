import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import {
  beginTotpSetup,
  confirmTotpSetup,
  consumeBackupCode,
  disableTotp,
  getTotpStatus,
  verifyTotpForLogin,
} from '../db/identity-totp.js';
import { IdentityValidationError } from '../db/identity-repo.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { getClientIp } from './auth.js';

const totpCodeSchema = z.object({
  code: z.string().trim().min(4).max(32),
});

const totpDisableSchema = z.object({
  password: z.string().min(1).max(200),
  code: z.string().trim().min(4).max(32),
});

export interface MeTotpLimiter {
  checkAndBegin(
    key: string,
    now: number,
  ):
    | { blocked: true; retryAfterSec: number }
    | { blocked: false; release(): void };
  recordFailure(key: string, now?: number): void;
  clear(key: string): void;
}

export function mountMeTotpRoutes(
  router: Hono,
  opts: {
    db: FlashDatabase;
    config: AppConfig;
    totpSensitiveLimiter: MeTotpLimiter;
    verifySessionUserPassword: (
      userId: string,
      password: string,
    ) => Promise<boolean>;
  },
): void {
  const { db, config, totpSensitiveLimiter, verifySessionUserPassword } = opts;

  router.get('/totp/status', (c) => {
    const sessionUser = c.get('user')!;
    const status = getTotpStatus(db, sessionUser.id);
    if (!status) {
      return c.json({ error: 'not_found', message: '账号不存在' }, 404);
    }
    return c.json(status);
  });

  router.post('/totp/setup', async (c) => {
    const sessionUser = c.get('user')!;
    try {
      const setup = beginTotpSetup(
        db,
        config.secret,
        sessionUser.id,
        sessionUser.username,
      );
      db.flushGroupCommit({ rethrow: true });
      return c.json({ ok: true, ...setup });
    } catch (err) {
      if (err instanceof IdentityValidationError) {
        const status = err.message.includes('already enabled') ? 400 : 404;
        return c.json(
          {
            error: status === 400 ? 'totp_already_enabled' : 'not_found',
            message: err.message,
          },
          status,
        );
      }
      throw err;
    }
  });

  router.post('/totp/confirm', async (c) => {
    const sessionUser = c.get('user')!;
    const limiterKey = `totp-confirm|${getClientIp(c, config)}|${sessionUser.id}`;
    const limitState = totpSensitiveLimiter.checkAndBegin(
      limiterKey,
      Date.now(),
    );
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `验证失败次数过多，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }
    try {
      const body = await c.req.json().catch(() => null);
      const parsed = totpCodeSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }
      try {
        const res = confirmTotpSetup(
          db,
          sessionUser.id,
          parsed.data.code,
          config.secret,
        );
        if (!res) {
          totpSensitiveLimiter.recordFailure(limiterKey, Date.now());
          return c.json(
            { error: 'invalid_2fa_code', message: '两步验证码不正确' },
            401,
          );
        }
        totpSensitiveLimiter.clear(limiterKey);
        db.recordSecurityAudit({
          actorUserId: sessionUser.id,
          action: 'totp.enable',
          targetType: 'user',
          targetId: sessionUser.id,
          details: { username: sessionUser.username },
        });
        db.flushGroupCommit({ rethrow: true });
        return c.json({ ok: true, backupCodes: res.backupCodes });
      } catch (err) {
        if (err instanceof IdentityValidationError) {
          return c.json(
            { error: 'totp_already_enabled', message: err.message },
            400,
          );
        }
        throw err;
      }
    } finally {
      limitState.release();
    }
  });

  router.post('/totp/disable', async (c) => {
    const sessionUser = c.get('user')!;
    const limiterKey = `totp-disable|${getClientIp(c, config)}|${sessionUser.id}`;
    const limitState = totpSensitiveLimiter.checkAndBegin(
      limiterKey,
      Date.now(),
    );
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `验证失败次数过多，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }
    try {
      const body = await c.req.json().catch(() => null);
      const parsed = totpDisableSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? '参数无效',
          },
          400,
        );
      }

      const passwordOk = await verifySessionUserPassword(
        sessionUser.id,
        parsed.data.password,
      );
      if (!passwordOk) {
        totpSensitiveLimiter.recordFailure(limiterKey, Date.now());
        return c.json(
          { error: 'invalid_credentials', message: '登录密码不正确' },
          401,
        );
      }

      const totpOk = verifyTotpForLogin(
        db,
        config.secret,
        sessionUser.id,
        parsed.data.code,
      );
      const backupOk = !totpOk
        ? consumeBackupCode(db, sessionUser.id, parsed.data.code)
        : false;
      if (!totpOk && !backupOk) {
        totpSensitiveLimiter.recordFailure(limiterKey, Date.now());
        return c.json(
          { error: 'invalid_2fa_code', message: '两步验证码不正确' },
          401,
        );
      }

      if (!disableTotp(db, sessionUser.id)) {
        return c.json({ error: 'not_found', message: '账号不存在' }, 404);
      }
      totpSensitiveLimiter.clear(limiterKey);
      db.recordSecurityAudit({
        actorUserId: sessionUser.id,
        action: 'totp.disable',
        targetType: 'user',
        targetId: sessionUser.id,
        details: { username: sessionUser.username },
      });
      db.flushGroupCommit({ rethrow: true });
      return c.json({ ok: true });
    } finally {
      limitState.release();
    }
  });
}
