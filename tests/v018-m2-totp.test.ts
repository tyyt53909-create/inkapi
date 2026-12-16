import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { generateTotpCode } from '../server/core/totp.js';
import {
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    buf: Buffer,
  ) => void,
): Promise<{ baseUrl: string }> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

function assertLedgerZeroSum(db: FlashDatabase) {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  expect(Object.is(row.sum_micro, -0) ? 0 : row.sum_micro).toBe(0);
}

function setupApp(opts?: { envAdminPassword?: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v018-m2-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'm2.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    modelPricing: [
      ...MAINSTREAM_RELAY_PRICING_PRESETS,
      ...DEFAULT_MODEL_PRICING,
    ],
  });

  const config = loadConfig({
    dataDir: dir,
    dbPath,
    secret: 'test-secret-for-v018-m1-admin-keys-0123456789',
    envAdminPassword: opts?.envAdminPassword ?? 'test-admin-password-v018-m1',
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const runtime = new RuntimeState(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    merchantPortal,
    startedAt: Date.now(),
  });

  const admin = identity.getUserByUsername('admin')!;
  const { rawToken: adminTok } = identity.createSession({ userId: admin.id });
  const cookie = `flash_studio_session=${adminTok}`;
  const baseHeaders = {
    Cookie: cookie,
    host: 'localhost:3456',
    origin: 'http://localhost:3456',
    'content-type': 'application/json',
  };
  return { db, repo, identity, app, cookie, baseHeaders };
}

function auditCount(db: FlashDatabase, action: string): number {
  const row = db.raw
    .prepare('SELECT COUNT(*) AS cnt FROM security_audit_logs WHERE action = ?')
    .get(action) as { cnt: number };
  return Number(row?.cnt ?? 0);
}

function anonHeaders() {
  return {
    host: 'localhost:3456',
    origin: 'http://localhost:3456',
    'content-type': 'application/json',
  };
}

async function loginStep1(
  app: ReturnType<typeof setupApp>['app'],
  username: string,
  password: string,
) {
  const res = await app.request('http://localhost:3456/api/auth/login', {
    method: 'POST',
    headers: anonHeaders(),
    body: JSON.stringify({ username, password }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { res, body };
}

async function verifyTotp(
  app: ReturnType<typeof setupApp>['app'],
  challengeId: string,
  totpCode: string,
) {
  const res = await app.request(
    'http://localhost:3456/api/auth/login/verify-totp',
    {
      method: 'POST',
      headers: anonHeaders(),
      body: JSON.stringify({ challengeId, totpCode }),
    },
  );
  const body = (await res.json()) as Record<string, unknown>;
  return { res, body };
}

describe('v0.18.0 M2: TOTP 2FA', () => {
  it('未绑定时直接登录拿 Cookie', async () => {
    const { db, identity, app } = setupApp();
    const user = await identity.createUser({
      username: 'totp-alice',
      password: 'alice-pass-1',
      role: 'user',
    });

    const { res, body } = await loginStep1(app, 'totp-alice', 'alice-pass-1');
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.need2fa).toBeUndefined();
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('flash_studio_session=');
    void user;
    assertLedgerZeroSum(db);
  });

  it('绑定后第一步返回 need2fa 且无 Set-Cookie', async () => {
    const { db, identity, app, baseHeaders } = setupApp();
    const user = await identity.createUser({
      username: 'totp-bob',
      password: 'bob-pass-22',
      role: 'user',
    });

    const { res: loginRes } = await loginStep1(app, 'totp-bob', 'bob-pass-22');
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = { ...baseHeaders, Cookie: sessionCookie };

    const setupRes = await app.request('http://localhost:3456/api/me/totp/setup', {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({}),
    });
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as {
      ok: boolean;
      secret: string;
      otpauthUrl: string;
    };
    expect(setup.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.otpauthUrl.startsWith('otpauth://totp/')).toBe(true);

    const confirmRes = await app.request(
      'http://localhost:3456/api/me/totp/confirm',
      {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const confirmed = (await confirmRes.json()) as {
      ok: boolean;
      backupCodes: string[];
    };
    expect(confirmed.backupCodes).toHaveLength(10);
    expect(auditCount(db, 'totp.enable')).toBe(1);

    const { res, body } = await loginStep1(app, 'totp-bob', 'bob-pass-22');
    expect(res.status).toBe(200);
    expect(body.need2fa).toBe(true);
    expect(typeof body.challengeId).toBe('string');
    expect(res.headers.get('set-cookie')).toBeNull();
    void user;
    assertLedgerZeroSum(db);
  });

  it('正确码第二步发 Cookie 且 challenge 单用一次', async () => {
    const { db, identity, app, baseHeaders } = setupApp();
    await identity.createUser({
      username: 'totp-carol',
      password: 'carol-pass-3',
      role: 'user',
    });
    const { res: loginRes } = await loginStep1(
      app,
      'totp-carol',
      'carol-pass-3',
    );
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = { ...baseHeaders, Cookie: sessionCookie };
    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };
    const confirm = (await (
      await app.request('http://localhost:3456/api/me/totp/confirm', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
      })
    ).json()) as { backupCodes: string[] };
    expect(confirm.backupCodes).toHaveLength(10);

    const step1 = await loginStep1(app, 'totp-carol', 'carol-pass-3');
    expect(step1.body.need2fa).toBe(true);
    const challengeId = String(step1.body.challengeId);

    const step2 = await verifyTotp(
      app,
      challengeId,
      generateTotpCode(setup.secret, Date.now() + 30_000),
    );
    expect(step2.res.status).toBe(200);
    expect(step2.body.ok).toBe(true);
    const cookie2 = step2.res.headers.get('set-cookie') ?? '';
    expect(cookie2).toContain('flash_studio_session=');

    const meRes = await app.request('http://localhost:3456/api/me', {
      headers: {
        Cookie: cookie2.split(';')[0]!,
        host: 'localhost:3456',
        origin: 'http://localhost:3456',
      },
    });
    expect(meRes.status).toBe(200);

    const replay = await verifyTotp(
      app,
      challengeId,
      generateTotpCode(setup.secret),
    );
    expect(replay.res.status).toBe(401);
    expect(replay.body.error).toBe('invalid_challenge');
    assertLedgerZeroSum(db);
  });

  it('同一 challenge 错码一次后正确码仍可登录；已用 TOTP 时间步不可重放', async () => {
    const { db, identity, app, baseHeaders } = setupApp();
    await identity.createUser({
      username: 'totp-carmen',
      password: '{{SECRET_crmn2fa}}',
      role: 'user',
    });
    const { res: loginRes } = await loginStep1(
      app,
      'totp-carmen',
      '{{SECRET_crmn2fa}}',
    );
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = { ...baseHeaders, Cookie: sessionCookie };
    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };
    await app.request('http://localhost:3456/api/me/totp/confirm', {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
    });

    const code = generateTotpCode(setup.secret, Date.now() + 30_000);
    const step1 = await loginStep1(app, 'totp-carmen', '{{SECRET_crmn2fa}}');
    const challengeId = String(step1.body.challengeId);

    // A single typo keeps the challenge alive (bounded retries).
    const wrong = await verifyTotp(app, challengeId, '000000');
    expect(wrong.res.status).toBe(401);
    expect(wrong.body.error).toBe('invalid_2fa_code');
    const retried = await verifyTotp(app, challengeId, code);
    expect(retried.res.status).toBe(200);

    // Same 30s time-step cannot be replayed on a fresh challenge.
    const step1b = await loginStep1(app, 'totp-carmen', '{{SECRET_crmn2fa}}');
    const replay = await verifyTotp(
      app,
      String(step1b.body.challengeId),
      code,
    );
    expect(replay.res.status).toBe(401);
    expect(replay.body.error).toBe('invalid_2fa_code');
    assertLedgerZeroSum(db);
  });

  it('confirm 使用过的验证码不能在同一时间窗内重放登录', async () => {
    const { db, identity, app, baseHeaders } = setupApp();
    await identity.createUser({
      username: 'totp-replay',
      password: '{{SECRET_r3play}}',
      role: 'user',
    });
    const { res: loginRes } = await loginStep1(
      app,
      'totp-replay',
      '{{SECRET_r3play}}',
    );
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = { ...baseHeaders, Cookie: sessionCookie };
    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };

    const confirmCode = generateTotpCode(setup.secret);
    const confirmRes = await app.request(
      'http://localhost:3456/api/me/totp/confirm',
      {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({ code: confirmCode }),
      },
    );
    expect(confirmRes.status).toBe(200);

    // The code that enabled 2FA already proved possession; it must not be
    // immediately replayable on the login endpoint inside the same 30s step.
    const step1 = await loginStep1(app, 'totp-replay', '{{SECRET_r3play}}');
    const replay = await verifyTotp(
      app,
      String(step1.body.challengeId),
      confirmCode,
    );
    expect(replay.res.status).toBe(401);
    expect(replay.body.error).toBe('invalid_2fa_code');

    // The next time-step is still accepted immediately.
    const step1b = await loginStep1(app, 'totp-replay', '{{SECRET_r3play}}');
    const next = await verifyTotp(
      app,
      String(step1b.body.challengeId),
      generateTotpCode(setup.secret, Date.now() + 30_000),
    );
    expect(next.res.status).toBe(200);
    assertLedgerZeroSum(db);
  });

  it('备份码一次性消费：第二次用同一码失败', async () => {
    const { db, identity, app, baseHeaders } = setupApp();
    await identity.createUser({
      username: 'totp-dave',
      password: 'dave-pass-44',
      role: 'user',
    });
    const { res: loginRes } = await loginStep1(app, 'totp-dave', 'dave-pass-44');
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = { ...baseHeaders, Cookie: sessionCookie };
    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };
    const confirm = (await (
      await app.request('http://localhost:3456/api/me/totp/confirm', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
      })
    ).json()) as { backupCodes: string[] };
    const backup = confirm.backupCodes[0]!;

    const step1a = await loginStep1(app, 'totp-dave', 'dave-pass-44');
    const first = await verifyTotp(app, String(step1a.body.challengeId), backup);
    expect(first.res.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.viaBackupCode).toBe(true);

    const step1b = await loginStep1(app, 'totp-dave', 'dave-pass-44');
    const second = await verifyTotp(app, String(step1b.body.challengeId), backup);
    expect(second.res.status).toBe(401);
    expect(second.body.error).toBe('invalid_2fa_code');
    assertLedgerZeroSum(db);
  });

  it('改密后旧会话吊销、新 2FA 仍有效', async () => {
    const { db, identity, app, baseHeaders } = setupApp();
    await identity.createUser({
      username: 'totp-erin',
      password: 'erin-pass-55',
      role: 'user',
    });
    const { res: loginRes } = await loginStep1(app, 'totp-erin', 'erin-pass-55');
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = { ...baseHeaders, Cookie: sessionCookie };
    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };
    const confirmRes = await app.request(
      'http://localhost:3456/api/me/totp/confirm',
      {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const { backupCodes } = (await confirmRes.json()) as {
      backupCodes: string[];
    };

    async function fullLogin(code: string): Promise<string> {
      const s1 = await loginStep1(app, 'totp-erin', 'erin-pass-55');
      const s2 = await verifyTotp(app, String(s1.body.challengeId), code);
      expect(s2.res.status).toBe(200);
      return String(s2.res.headers.get('set-cookie') ?? '')
        .split(';')[0]!
        .trim();
    }

    // Confirm consumed the current step; the next step is still inside the
    // ±30s window. The second session uses a one-time backup code so this test
    // does not have to wait for the clock to advance again.
    const cookieA = await fullLogin(
      generateTotpCode(setup.secret, Date.now() + 30_000),
    );
    const cookieB = await fullLogin(backupCodes[0]!);

    const changeRes = await app.request(
      'http://localhost:3456/api/auth/change-password',
      {
        method: 'POST',
        headers: { ...anonHeaders(), Cookie: cookieA },
        body: JSON.stringify({
          currentPassword: 'erin-pass-55',
          newPassword: 'erin-pass-66',
        }),
      },
    );
    expect(changeRes.status).toBe(200);

    const meOld = await app.request('http://localhost:3456/api/me', {
      headers: { Cookie: cookieB },
    });
    expect(meOld.status).toBe(401);
    const meCurrent = await app.request('http://localhost:3456/api/me', {
      headers: { Cookie: cookieA },
    });
    expect(meCurrent.status).toBe(200);

    const afterChange = await loginStep1(app, 'totp-erin', 'erin-pass-66');
    expect(afterChange.res.status).toBe(200);
    expect(afterChange.body.need2fa).toBe(true);
    const afterVerify = await verifyTotp(
      app,
      String(afterChange.body.challengeId),
      backupCodes[1]!,
    );
    expect(afterVerify.res.status).toBe(200);
    assertLedgerZeroSum(db);
  });

  it('运营重置后 totp_enabled=0 且可直接登录', async () => {
    const { db, identity, app, cookie } = setupApp();
    const user = await identity.createUser({
      username: 'totp-frank',
      password: 'frank-pass-7',
      role: 'user',
    });
    const { res: loginRes } = await loginStep1(
      app,
      'totp-frank',
      'frank-pass-7',
    );
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = {
      ...anonHeaders(),
      Cookie: sessionCookie,
    };
    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };
    await app.request('http://localhost:3456/api/me/totp/confirm', {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
    });

    const need2fa = await loginStep1(app, 'totp-frank', 'frank-pass-7');
    expect(need2fa.body.need2fa).toBe(true);

    const resetRes = await app.request(
      `http://localhost:3456/api/users/${user.id}/reset-totp`,
      {
        method: 'POST',
        headers: {
          ...anonHeaders(),
          Cookie: cookie,
        },
        body: JSON.stringify({}),
      },
    );
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as Record<string, unknown>;
    expect(resetBody.ok).toBe(true);
    expect(resetBody.wasEnabled).toBe(true);
    expect(auditCount(db, 'totp.reset')).toBe(1);

    const row = db.raw
      .prepare(
        'SELECT totp_enabled, totp_secret_enc, totp_backup_codes_json FROM users WHERE id = ?',
      )
      .get(user.id) as {
      totp_enabled: number;
      totp_secret_enc: string;
      totp_backup_codes_json: string;
    };
    expect(row.totp_enabled).toBe(0);
    expect(row.totp_secret_enc).toBe('');
    expect(row.totp_backup_codes_json).toBe('[]');

    const direct = await loginStep1(app, 'totp-frank', 'frank-pass-7');
    expect(direct.res.status).toBe(200);
    expect(direct.body.ok).toBe(true);
    expect(direct.body.need2fa).toBeUndefined();
    expect(direct.res.headers.get('set-cookie')).toContain(
      'flash_studio_session=',
    );
    assertLedgerZeroSum(db);
  });

  it('错码多次后限流 429', async () => {
    const { identity, app } = setupApp();
    await identity.createUser({
      username: 'totp-grace',
      password: 'grace-pass-8',
      role: 'user',
    });
    const { res: loginRes } = await loginStep1(
      app,
      'totp-grace',
      'grace-pass-8',
    );
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = { ...anonHeaders(), Cookie: sessionCookie };
    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };
    const confirmRes = await app.request(
      'http://localhost:3456/api/me/totp/confirm',
      {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
      },
    );
    expect(confirmRes.status).toBe(200);

    let lastStatus = 0;
    let lastBody: Record<string, unknown> = {};
    for (let i = 0; i < 9; i += 1) {
      const s1 = await loginStep1(app, 'totp-grace', 'grace-pass-8');
      expect(s1.body.need2fa).toBe(true);
      const attempt = await verifyTotp(
        app,
        String(s1.body.challengeId),
        '000000',
      );
      lastStatus = attempt.res.status;
      lastBody = attempt.body;
      if (i < 8) {
        expect(lastStatus).toBe(401);
      }
    }
    expect(lastStatus).toBe(429);
    expect(lastBody.error).toBe('too_many_attempts');
  });

  it('解绑后可直接登录且审计落盘', async () => {
    const { db, identity, app } = setupApp();
    await identity.createUser({
      username: 'totp-heidi',
      password: 'heidi-pass-9',
      role: 'user',
    });
    const { res: loginRes } = await loginStep1(
      app,
      'totp-heidi',
      'heidi-pass-9',
    );
    const sessionCookie = `flash_studio_session=${String(
      (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authed = { ...anonHeaders(), Cookie: sessionCookie };
    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };
    await app.request('http://localhost:3456/api/me/totp/confirm', {
      method: 'POST',
      headers: authed,
      body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
    });

    const disableRes = await app.request(
      'http://localhost:3456/api/me/totp/disable',
      {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({
          password: 'heidi-pass-9',
          code: generateTotpCode(setup.secret, Date.now() + 30_000),
        }),
      },
    );
    expect(disableRes.status).toBe(200);
    expect(auditCount(db, 'totp.disable')).toBe(1);

    const direct = await loginStep1(app, 'totp-heidi', 'heidi-pass-9');
    expect(direct.body.ok).toBe(true);
    expect(direct.body.need2fa).toBeUndefined();
    assertLedgerZeroSum(db);
  });

  it('设置页改密后的 admin 可用新密码关闭 TOTP（统一密码源）', async () => {
    // No env password: the settings-table hash is the only source, exactly
    // like an operator who set the password from the UI.
    const { db, app, cookie } = setupApp({ envAdminPassword: '' });
    const authed = { ...anonHeaders(), Cookie: cookie };

    const changeRes = await app.request(
      'http://localhost:3456/api/auth/password',
      {
        method: 'POST',
        headers: authed,
        body: JSON.stringify({
          newPassword: '{{SECRET_n3wadm1n}}',
        }),
      },
    );
    expect(changeRes.status).toBe(200);
    // A password change revokes existing sessions and re-issues one.
    const rotatedCookie = `flash_studio_session=${String(
      (changeRes.headers.get('set-cookie') ?? '').split(';')[0]!.split('=')[1]!,
    )}`;
    const authedAfter = { ...anonHeaders(), Cookie: rotatedCookie };

    const setup = (await (
      await app.request('http://localhost:3456/api/me/totp/setup', {
        method: 'POST',
        headers: authedAfter,
        body: JSON.stringify({}),
      })
    ).json()) as { secret: string };
    const confirmRes = await app.request(
      'http://localhost:3456/api/me/totp/confirm',
      {
        method: 'POST',
        headers: authedAfter,
        body: JSON.stringify({ code: generateTotpCode(setup.secret) }),
      },
    );
    expect(confirmRes.status).toBe(200);

    // The UI password change stores ADMIN_PASSWORD_SETTING_KEY and clears the
    // env source; disable must accept the settings-table hash.
    const disableRes = await app.request(
      'http://localhost:3456/api/me/totp/disable',
      {
        method: 'POST',
        headers: authedAfter,
        body: JSON.stringify({
          password: '{{SECRET_n3wadm1n}}',
          code: generateTotpCode(setup.secret, Date.now() + 30_000),
        }),
      },
    );
    expect(disableRes.status).toBe(200);
    expect(auditCount(db, 'totp.disable')).toBe(1);
    assertLedgerZeroSum(db);
  });
});
