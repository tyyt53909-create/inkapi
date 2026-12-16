import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import type { Mailer, MailMessage } from '../server/core/mailer.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { OAuthReferralRepository } from '../server/db/oauth-referral-repo.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const ADMIN_PASSWORD = 'admin-pass-9f3k';

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-email-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class CapturingMailer implements Mailer {
  public readonly messages: MailMessage[] = [];

  async send(message: MailMessage): Promise<void> {
    this.messages.push(message);
  }

  public lastCode(): string {
    const message = this.messages[this.messages.length - 1];
    if (!message) throw new Error('No mail captured');
    const match = message.text.match(/\b(\d{6})\b/);
    if (!match) throw new Error('No 6-digit code found in mail');
    return match[1]!;
  }
}

async function setupApp() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: false,
    envAdminPassword: ADMIN_PASSWORD,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const identity = new IdentityRepository(db);
  const mailer = new CapturingMailer();
  const app = createApp({ config, db, identity, mailer, startedAt: Date.now() });
  return { app, db, identity, mailer };
}

function jsonRequest(
  app: ReturnType<typeof createApp>,
  pathname: string,
  payload: unknown,
  cookie?: string,
) {
  return app.request(`http://127.0.0.1:3456${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(payload),
  });
}

async function login(
  app: ReturnType<typeof createApp>,
  username: string,
  password: string,
): Promise<{ status: number; cookie: string }> {
  const res = await jsonRequest(app, '/api/auth/login', {
    username,
    password,
  });
  const setCookie = res.headers.get('set-cookie') ?? '';
  return { status: res.status, cookie: setCookie.split(';')[0] ?? '' };
}

describe('Email verification and email-based account recovery', () => {
  it('binds a verified email to a signed-in account and exposes it via /api/auth/me', async () => {
    const { app, identity, mailer } = await setupApp();
    await identity.createUser({
      username: 'alice',
      password: 'alice-pass-1',
      role: 'user',
    });
    const session = await login(app, 'alice', 'alice-pass-1');
    expect(session.status).toBe(200);
    expect(session.cookie).toContain('flash_studio_session=');

    const start = await jsonRequest(
      app,
      '/api/auth/email/start',
      { email: 'Alice@Example.com', purpose: 'bind' },
      session.cookie,
    );
    expect(start.status).toBe(200);
    expect(mailer.messages).toHaveLength(1);
    expect(mailer.messages[0]!.to).toBe('alice@example.com');

    const code = mailer.lastCode();
    const wrongCode = code === '000000' ? '111111' : '000000';
    const rejected = await jsonRequest(
      app,
      '/api/auth/email/confirm',
      { email: 'alice@example.com', code: wrongCode, purpose: 'bind' },
      session.cookie,
    );
    expect(rejected.status).toBe(400);

    const confirmed = await jsonRequest(
      app,
      '/api/auth/email/confirm',
      { email: 'alice@example.com', code, purpose: 'bind' },
      session.cookie,
    );
    expect(confirmed.status).toBe(200);

    const me = await app.request('http://127.0.0.1:3456/api/auth/me', {
      headers: { cookie: session.cookie },
    });
    const meBody = (await me.json()) as {
      user: { email: string | null; emailVerified: boolean };
    };
    expect(meBody.user.email).toBe('alice@example.com');
    expect(meBody.user.emailVerified).toBe(true);
  });

  it('resets a password through email code, revokes sessions and allows email login', async () => {
    const { app, identity, mailer } = await setupApp();
    const bob = await identity.createUser({
      username: 'bob',
      password: 'bob-old-pass',
      role: 'user',
    });
    identity.setUserEmail(bob.id, 'bob@example.com', Date.now());

    const oldSession = await login(app, 'bob', 'bob-old-pass');
    expect(oldSession.status).toBe(200);

    const start = await jsonRequest(app, '/api/auth/email/start', {
      email: 'bob@example.com',
      purpose: 'reset',
    });
    expect(start.status).toBe(200);
    const code = mailer.lastCode();

    const confirm = await jsonRequest(app, '/api/auth/email/confirm', {
      email: 'bob@example.com',
      code,
      purpose: 'reset',
    });
    expect(confirm.status).toBe(200);
    const { resetToken } = (await confirm.json()) as { resetToken: string };
    expect(resetToken.length).toBeGreaterThan(20);

    const reset = await jsonRequest(app, '/api/auth/password/reset', {
      email: 'bob@example.com',
      resetToken,
      newPassword: 'bob-new-pass',
    });
    expect(reset.status).toBe(200);

    const oldLogin = await login(app, 'bob', 'bob-old-pass');
    expect(oldLogin.status).toBe(401);

    const emailLogin = await login(app, 'bob@example.com', 'bob-new-pass');
    expect(emailLogin.status).toBe(200);

    const revokedSession = await app.request(
      'http://127.0.0.1:3456/api/auth/me',
      { headers: { cookie: oldSession.cookie } },
    );
    const revokedBody = (await revokedSession.json()) as {
      authenticated: boolean;
      user: unknown;
    };
    expect(revokedBody.authenticated).toBe(false);
    expect(revokedBody.user).toBeNull();
  });

  it('burns the code after repeated wrong attempts', async () => {
    const { app, identity, mailer } = await setupApp();
    const carol = await identity.createUser({
      username: 'carol',
      password: 'carol-pass-1',
      role: 'user',
    });
    identity.setUserEmail(carol.id, 'carol@example.com', Date.now());

    const start = await jsonRequest(app, '/api/auth/email/start', {
      email: 'carol@example.com',
      purpose: 'reset',
    });
    expect(start.status).toBe(200);
    const code = mailer.lastCode();
    const wrongCode = code === '000000' ? '111111' : '000000';

    for (let i = 0; i < 5; i += 1) {
      const attempt = await jsonRequest(app, '/api/auth/email/confirm', {
        email: 'carol@example.com',
        code: wrongCode,
        purpose: 'reset',
      });
      expect(attempt.status).toBe(400);
    }

    const burned = await jsonRequest(app, '/api/auth/email/confirm', {
      email: 'carol@example.com',
      code,
      purpose: 'reset',
    });
    expect(burned.status).toBe(400);
  });

  it('does not reveal whether an unregistered email exists', async () => {
    const { app, mailer } = await setupApp();
    const res = await jsonRequest(app, '/api/auth/email/start', {
      email: 'nobody@example.com',
      purpose: 'reset',
    });
    expect(res.status).toBe(200);
    expect(mailer.messages).toHaveLength(0);
  });

  it('refuses email login until the email is verified', async () => {
    const { app, identity } = await setupApp();
    const dave = await identity.createUser({
      username: 'dave',
      password: 'dave-pass-1',
      role: 'user',
    });
    identity.setUserEmail(dave.id, 'dave@example.com', null);

    const res = await login(app, 'dave@example.com', 'dave-pass-1');
    expect(res.status).toBe(401);
  });

  it('registers a new account only after verifying the emailed code', async () => {
    const { app, db, identity, mailer } = await setupApp();
    db.updateSystemSettings({ registrationMode: 'open' });

    const start = await jsonRequest(app, '/api/auth/register/start', {
      username: 'newbie',
      email: 'Newbie@Example.com',
      displayName: 'Newbie',
    });
    expect(start.status).toBe(200);
    expect(mailer.messages).toHaveLength(1);
    expect(mailer.messages[0]!.to).toBe('newbie@example.com');
    expect(mailer.messages[0]!.subject).toContain('注册账号');

    const code = mailer.lastCode();
    const wrongCode = code === '000000' ? '111111' : '000000';
    const rejected = await jsonRequest(app, '/api/auth/register', {
      username: 'newbie',
      email: 'newbie@example.com',
      code: wrongCode,
      password: 'newbie-pass-1',
    });
    expect(rejected.status).toBe(400);
    expect(identity.getUserByUsername('newbie')).toBeUndefined();

    const created = await jsonRequest(app, '/api/auth/register', {
      username: 'newbie',
      displayName: 'Newbie',
      email: 'newbie@example.com',
      code,
      password: 'newbie-pass-1',
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      user: { email: string | null; emailVerified: boolean };
    };
    expect(createdBody.user.email).toBe('newbie@example.com');
    expect(createdBody.user.emailVerified).toBe(true);

    const emailLogin = await login(app, 'newbie@example.com', 'newbie-pass-1');
    expect(emailLogin.status).toBe(200);
  });

  it('binds an optional referral invite code during password registration', async () => {
    const { app, db, identity, mailer } = await setupApp();
    db.updateSystemSettings({ registrationMode: 'open' });
    const inviter = await identity.createUser({
      username: 'inviter',
      password: 'inviter-pass-1',
      role: 'user',
    });
    const referralRepo = new OAuthReferralRepository(db);
    const referralCode = referralRepo.getOrCreateUserReferral(
      inviter.id,
    ).referralCode;

    const unknownReferral = await jsonRequest(
      app,
      '/api/auth/register/start',
      {
        username: 'invitee',
        email: 'invitee@example.com',
        referralCode: 'NOSUCHCODE',
      },
    );
    expect(unknownReferral.status).toBe(400);

    const start = await jsonRequest(app, '/api/auth/register/start', {
      username: 'invitee',
      email: 'invitee@example.com',
      referralCode,
    });
    expect(start.status).toBe(200);
    const code = mailer.lastCode();

    const created = await jsonRequest(app, '/api/auth/register', {
      username: 'invitee',
      displayName: 'Invitee',
      email: 'invitee@example.com',
      code,
      password: 'invitee-pass-1',
      referralCode,
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { referralBound?: boolean };
    expect(createdBody.referralBound).toBe(true);

    const invitee = identity.getUserByUsername('invitee');
    expect(invitee).toBeDefined();
    const row = db.raw
      .prepare(
        'SELECT referrer_user_id AS referrer FROM user_referrals WHERE user_id = ?',
      )
      .get(invitee!.id) as { referrer?: string | null } | undefined;
    expect(row?.referrer).toBe(inviter.id);
  });
});
