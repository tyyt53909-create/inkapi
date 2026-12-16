import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { invalidatePublicStatusCache } from '../server/core/public-status.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { generateTotpCode } from '../server/core/totp.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  beginTotpSetup,
  confirmTotpSetup,
} from '../server/db/identity-totp.js';
import {
  OAuthReferralRepository,
  ReferralConflictError,
} from '../server/db/oauth-referral-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { listSchemaMigrations } from '../server/db/sqlite/migrations.js';
import {
  P2A_AUDIT_R1_OAUTH_MIGRATION_ID,
  migrateP2aAuditR1OauthNonceAndIndexes,
  probeP2aAuditR1OauthMigrationApplied,
} from '../server/db/sqlite/migrations-p2a-oauth-referral.js';
import { LoginView } from '../web/src/components/LoginView';
import { OAuthButtons } from '../web/src/components/oauth/OAuthButtons';

const DAY_MS = 24 * 60 * 60 * 1000;
const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2a-audit-r1-'));
  tempDirs.push(dir);
  return dir;
}

function getSetCookies(resp: Response): string[] {
  const anyHeaders = resp.headers as unknown as {
    getSetCookie?: () => string[];
  };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const combined = resp.headers.get('set-cookie');
  return combined ? [combined] : [];
}

function extractCookiePair(resp: Response, name: string): string {
  const pattern = new RegExp(`${name}=[^;]+`);
  for (const header of getSetCookies(resp)) {
    const match = header.match(pattern);
    if (match) return match[0];
  }
  return '';
}

function findSetCookieHeader(resp: Response, name: string): string {
  return (
    getSetCookies(resp).find((h) => h.startsWith(`${name}=`)) ?? ''
  );
}

interface MockOAuthServerState {
  profile: Record<string, unknown>;
  emails: Array<{ email: string; primary: boolean; verified: boolean }>;
  emailsHitCount: number;
}

async function startMockOAuthServer(
  initialProfile: Record<string, unknown>,
  initialEmails: Array<{ email: string; primary: boolean; verified: boolean }> = [],
): Promise<{
  baseUrl: string;
  state: MockOAuthServerState;
}> {
  const state: MockOAuthServerState = {
    profile: initialProfile,
    emails: initialEmails,
    emailsHitCount: 0,
  };
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'POST' && urlPath === '/token') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'mock_token_abc' }));
      });
      return;
    }
    if (req.method === 'GET' && urlPath === '/user') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.profile));
      return;
    }
    if (req.method === 'GET' && urlPath === '/user/emails') {
      state.emailsHitCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.emails));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to start mock OAuth server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, state };
}

function createTestEnv(options?: {
  registrationMode?: 'closed' | 'invite' | 'open';
  trustProxy?: boolean;
  oauthProviderOverrides?: Parameters<typeof createApp>[0]['oauthProviderOverrides'];
}) {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash-audit-r1.db');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    registrationMode: options?.registrationMode ?? 'open',
    auth: {
      ...db.getSystemSettings().auth,
      requireLogin: true,
      allowPublicRegister: (options?.registrationMode ?? 'open') !== 'closed',
    },
  });
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'p2a-audit-r1-test-secret-0123456789abcdef',
    allowInProcessLoopback: false,
    trustProxy: options?.trustProxy ?? false,
    envAdminPassword: 'OperatorAdminPassword123!',
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const redeem = new RedeemRepository(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    redeem,
    oauthProviderOverrides: options?.oauthProviderOverrides,
    startedAt: Date.now(),
  });
  return { dataDir, dbPath, db, config, repo, identity, redeem, app };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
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

describe('Phase 2A Audit R1 (R4): OAuth Security, Referral Anti-Arbitrage, Hub & Public Boundaries', () => {
  it('P1-7: blocks OAuth Login CSRF when fs_oauth_nonce cookie is missing or mismatched, sets Secure on HTTPS, and clears cookie on every callback', async () => {
    const mock = await startMockOAuthServer(
      {
        id: 10001,
        login: 'csrf_tester',
        name: 'CSRF Tester',
        created_at: new Date(Date.now() - 120 * DAY_MS).toISOString(),
      },
      [{ email: 'csrf@example.com', primary: true, verified: true }],
    );

    const { app } = createTestEnv({
      trustProxy: true,
      oauthProviderOverrides: {
        github: {
          enabled: true,
          clientId: 'gh_id',
          clientSecret: 'gh_secret',
          authorizeUrl: `${mock.baseUrl}/authorize`,
          tokenUrl: `${mock.baseUrl}/token`,
          userinfoUrl: `${mock.baseUrl}/user`,
          emailsUrl: `${mock.baseUrl}/user/emails`,
        },
      },
    });

    // 1. HTTPS start sets HttpOnly; SameSite=Lax; Path=/api/auth/oauth; Max-Age=600; Secure
    const httpsStart = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login',
      { headers: { 'x-forwarded-proto': 'https' } },
    );
    expect(httpsStart.status).toBe(302);
    const httpsCookieHeader = findSetCookieHeader(httpsStart, 'fs_oauth_nonce');
    expect(httpsCookieHeader).toContain('HttpOnly');
    expect(httpsCookieHeader).toContain('SameSite=Lax');
    expect(httpsCookieHeader).toContain('Path=/api/auth/oauth');
    expect(httpsCookieHeader).toContain('Max-Age=600');
    expect(httpsCookieHeader).toContain('Secure');

    // 2. Callback WITHOUT fs_oauth_nonce cookie -> 403 oauth_csrf_mismatch + clears cookie + no session
    const stateMissing = new URL(
      httpsStart.headers.get('location')!,
    ).searchParams.get('state')!;
    const missingCookieRes = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c1&state=${encodeURIComponent(stateMissing)}`,
      { headers: { accept: 'application/json' } },
    );
    expect(missingCookieRes.status).toBe(403);
    expect(((await missingCookieRes.json()) as { error: string }).error).toBe(
      'oauth_csrf_mismatch',
    );
    expect(extractCookiePair(missingCookieRes, 'flash_studio_session')).toBe('');
    expect(findSetCookieHeader(missingCookieRes, 'fs_oauth_nonce')).toContain(
      'Max-Age=0',
    );

    // 3. Callback WITH forged/mismatched fs_oauth_nonce cookie -> 403 oauth_csrf_mismatch
    const start2 = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login',
    );
    const stateWrong = new URL(start2.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const wrongCookieRes = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c2&state=${encodeURIComponent(stateWrong)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: 'fs_oauth_nonce=attacker_forged_nonce_value',
        },
      },
    );
    expect(wrongCookieRes.status).toBe(403);
    expect(((await wrongCookieRes.json()) as { error: string }).error).toBe(
      'oauth_csrf_mismatch',
    );
    expect(extractCookiePair(wrongCookieRes, 'flash_studio_session')).toBe('');
    expect(findSetCookieHeader(wrongCookieRes, 'fs_oauth_nonce')).toContain(
      'Max-Age=0',
    );

    // 4. Valid matching cookie succeeds once and clears fs_oauth_nonce immediately
    const start3 = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login',
    );
    const stateOk = new URL(start3.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const nonceCookieOk = extractCookiePair(start3, 'fs_oauth_nonce');
    const okRes = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c3&state=${encodeURIComponent(stateOk)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: nonceCookieOk,
        },
      },
    );
    expect(okRes.status).toBe(201);
    expect(extractCookiePair(okRes, 'flash_studio_session')).toContain(
      'flash_studio_session=',
    );
    expect(findSetCookieHeader(okRes, 'fs_oauth_nonce')).toContain('Max-Age=0');

    // Replaying same state + cookie fails (single-use CAS)
    const replayRes = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c3&state=${encodeURIComponent(stateOk)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: nonceCookieOk,
        },
      },
    );
    expect(replayRes.status).toBe(400);
  });

  it('P1-8: enforces TOTP 2FA on OAuth login (no session cookie until verify-totp succeeds) and renders LoginView 2FA step', async () => {
    const now = Date.now();
    const mock = await startMockOAuthServer(
      {
        id: 20002,
        login: 'totp_owner',
        name: 'TOTP Owner',
        created_at: new Date(now - 300 * DAY_MS).toISOString(),
      },
      [{ email: 'totp@example.com', primary: true, verified: true }],
    );

    const { db, config, repo, identity, app } = createTestEnv({
      oauthProviderOverrides: {
        github: {
          enabled: true,
          clientId: 'gh_id',
          clientSecret: 'gh_secret',
          authorizeUrl: `${mock.baseUrl}/authorize`,
          tokenUrl: `${mock.baseUrl}/token`,
          userinfoUrl: `${mock.baseUrl}/user`,
          emailsUrl: `${mock.baseUrl}/user/emails`,
        },
      },
    });

    const wallet = repo.createMember({
      name: 'totp-wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const user = await identity.createUser({
      username: 'totp_alice',
      password: 'StrongPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const oauthRepo = new OAuthReferralRepository(db);
    oauthRepo.bindIdentityInTransaction({
      userId: user.id,
      profile: {
        provider: 'github',
        subjectId: '20002',
        username: 'totp_owner',
        displayName: 'TOTP Owner',
        email: 'totp@example.com',
        emailVerified: true,
        trustLevel: null,
        accountCreatedAt: now - 300 * DAY_MS,
      },
      now,
    });

    // Enable TOTP 2FA on user (confirm with T-30s step so current T+0s step is strictly newer)
    const setup = beginTotpSetup(db, config.secret, user.id, user.username);
    const secret = setup.secret;
    const confirmed = confirmTotpSetup(
      db,
      user.id,
      generateTotpCode(secret, Date.now() - 30_000),
      config.secret,
    );
    expect(confirmed).not.toBeNull();

    // 1. JSON mode OAuth login -> returns need2fa + challengeId and ZERO session cookie!
    const start1 = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login',
    );
    const state1 = new URL(start1.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const nonce1 = extractCookiePair(start1, 'fs_oauth_nonce');
    const cbJsonRes = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c_totp_1&state=${encodeURIComponent(state1)}`,
      { headers: { accept: 'application/json', cookie: nonce1 } },
    );
    expect(cbJsonRes.status).toBe(200);
    expect(extractCookiePair(cbJsonRes, 'flash_studio_session')).toBe('');
    const cbJson = (await cbJsonRes.json()) as {
      need2fa: boolean;
      challengeId: string;
    };
    expect(cbJson.need2fa).toBe(true);
    expect(cbJson.challengeId).toMatch(/^totp_/);

    // 2. Browser redirect mode -> redirects with oauth_2fa=1&challenge_id=... and ZERO session cookie!
    const start2 = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login&redirect=/app/overview',
    );
    const state2 = new URL(start2.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const nonce2 = extractCookiePair(start2, 'fs_oauth_nonce');
    const cbRedirectRes = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c_totp_2&state=${encodeURIComponent(state2)}`,
      { headers: { accept: 'text/html', cookie: nonce2 } },
    );
    expect(cbRedirectRes.status).toBe(302);
    expect(extractCookiePair(cbRedirectRes, 'flash_studio_session')).toBe('');
    const loc = new URL(
      cbRedirectRes.headers.get('location')!,
      'http://127.0.0.1',
    );
    expect(loc.searchParams.get('oauth_2fa')).toBe('1');
    const redirectChallengeId = loc.searchParams.get('challenge_id')!;
    expect(redirectChallengeId).toMatch(/^totp_/);

    // 3. Complete verify-totp using the OAuth-issued challengeId -> receives session cookie!
    const totpCode = generateTotpCode(secret, Date.now());
    const verifyRes = await app.request(
      'http://127.0.0.1/api/auth/login/verify-totp',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
        body: JSON.stringify({
          challengeId: redirectChallengeId,
          totpCode,
        }),
      },
    );
    expect(verifyRes.status).toBe(200);
    const sessionCookie = extractCookiePair(verifyRes, 'flash_studio_session');
    expect(sessionCookie).toContain('flash_studio_session=');

    const meRes = await app.request('http://127.0.0.1/api/auth/me', {
      headers: { cookie: sessionCookie },
    });
    const meJson = (await meRes.json()) as {
      authenticated: boolean;
      user: { id: string } | null;
    };
    expect(meJson.authenticated).toBe(true);
    expect(meJson.user?.id).toBe(user.id);

    // 4. LoginView renders TOTP 2FA input automatically when challenge_id is provided
    const login2faHtml = renderToStaticMarkup(
      React.createElement(LoginView, {
        auth: {
          passwordConfigured: true,
          isLoopback: false,
          registrationMode: 'open',
        },
        initialOAuthChallengeId: cbJson.challengeId,
      }),
    );
    expect(login2faHtml).toContain('两步验证码');
    expect(login2faHtml).toContain('验证并登录');
  });

  it('P1-9: blocks OAuth self-registration without valid invite code in invite mode and atomically consumes single-use invite codes', async () => {
    const mock = await startMockOAuthServer(
      {
        id: 30001,
        login: 'invite_newbie',
        name: 'Invite Newbie',
        created_at: new Date(Date.now() - 10 * DAY_MS).toISOString(),
      },
      [{ email: 'invite1@example.com', primary: true, verified: true }],
    );

    const { app, redeem, identity, repo } = createTestEnv({
      registrationMode: 'invite',
      oauthProviderOverrides: {
        github: {
          enabled: true,
          clientId: 'gh_id',
          clientSecret: 'gh_secret',
          authorizeUrl: `${mock.baseUrl}/authorize`,
          tokenUrl: `${mock.baseUrl}/token`,
          userinfoUrl: `${mock.baseUrl}/user`,
          emailsUrl: `${mock.baseUrl}/user/emails`,
        },
      },
    });

    // 1. Missing inviteCode -> 403 invite_code_required, zero user created
    const startNoInv = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login',
    );
    const cbNoInv = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c1&state=${encodeURIComponent(new URL(startNoInv.headers.get('location')!).searchParams.get('state')!)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: extractCookiePair(startNoInv, 'fs_oauth_nonce'),
        },
      },
    );
    expect(cbNoInv.status).toBe(403);
    expect(((await cbNoInv.json()) as { error: string }).error).toBe(
      'invite_code_required',
    );
    expect(identity.getUserByEmail('invite1@example.com')).toBeUndefined();

    // 2. Invalid inviteCode -> 403 invalid_invite_code
    const startBadInv = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login&inviteCode=INV-DOES-NOT-EXIST',
    );
    const cbBadInv = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c2&state=${encodeURIComponent(new URL(startBadInv.headers.get('location')!).searchParams.get('state')!)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: extractCookiePair(startBadInv, 'fs_oauth_nonce'),
        },
      },
    );
    expect(cbBadInv.status).toBe(403);
    expect(((await cbBadInv.json()) as { error: string }).error).toBe(
      'invalid_invite_code',
    );

    // 3. Valid single-use invite code (with ¥10 starter credit) -> succeeds (201) & consumes code
    const [inviteRec] = redeem.createCodes({
      kind: 'invite',
      creditCny: 10,
      maxUses: 1,
      prefix: 'INV',
    });
    const startGoodInv = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/start?mode=login&inviteCode=${encodeURIComponent(inviteRec!.code)}`,
    );
    const cbGoodInv = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c3&state=${encodeURIComponent(new URL(startGoodInv.headers.get('location')!).searchParams.get('state')!)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: extractCookiePair(startGoodInv, 'fs_oauth_nonce'),
        },
      },
    );
    expect(cbGoodInv.status).toBe(201);
    const createdJson = (await cbGoodInv.json()) as {
      isNewUser: boolean;
      user: { id: string; walletMemberId: string };
    };
    expect(createdJson.isNewUser).toBe(true);
    expect(
      repo.getMemberById(createdJson.user.walletMemberId)!.totalCostLimitCny,
    ).toBe(10);

    // 4. Reusing the consumed invite code for a DIFFERENT OAuth user MUST FAIL!
    mock.state.profile = {
      id: 30002,
      login: 'invite_second',
      name: 'Second User',
      created_at: new Date(Date.now() - 10 * DAY_MS).toISOString(),
    };
    mock.state.emails = [
      { email: 'invite2@example.com', primary: true, verified: true },
    ];
    const startReuse = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/start?mode=login&inviteCode=${encodeURIComponent(inviteRec!.code)}`,
    );
    const cbReuse = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c4&state=${encodeURIComponent(new URL(startReuse.headers.get('location')!).searchParams.get('state')!)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: extractCookiePair(startReuse, 'fs_oauth_nonce'),
        },
      },
    );
    expect(cbReuse.status).toBe(403);
    expect(((await cbReuse.json()) as { error: string }).error).toBe(
      'invalid_invite_code',
    );
    expect(identity.getUserByEmail('invite2@example.com')).toBeUndefined();

    // 5. OAuthButtons forwards inviteCode into /start href
    const buttonsHtml = renderToStaticMarkup(
      React.createElement(OAuthButtons, {
        inviteCode: 'INV-TEST-1234',
        registrationMode: 'invite',
        initialData: {
          providers: [
            {
              id: 'github',
              displayName: 'GitHub',
              buttonLabel: '使用 GitHub 登录',
              shortHint: '体验金',
              enabled: true,
              startUrl: '/api/auth/oauth/github/start',
            },
          ],
          securityHandshakeNote: 'PKCE',
          noEmailAutoMergeWarning: {
            badge: '红线',
            title: '提示',
            body: '内容',
            secondaryCta: '关闭',
          },
        },
      }),
    );
    expect(buttonsHtml).toContain('inviteCode=INV-TEST-1234');
  });

  it('P1-10: bindReferrer rejects users with paid, refunded, or disputed orders in payment_orders even with empty referral_rewards', async () => {
    const { db, identity, repo } = createTestEnv();
    const oauthRepo = new OAuthReferralRepository(db);
    const now = Date.now();

    const inviter = await identity.createUser({
      username: 'inviter_p110',
      password: 'Password123!',
      role: 'user',
      walletMemberId: repo.createMember({ name: 'w-inv', totalCostLimitCny: 0 }).id,
    });
    const inviterCode = oauthRepo.getOrCreateUserReferral(inviter.id, now).referralCode;

    const insertOrder = (
      userId: string,
      walletId: string,
      orderId: string,
      status: string,
    ) => {
      db.raw
        .prepare(
          `INSERT INTO payment_orders (
            id, user_id, wallet_member_id, provider, channel_method, order_kind,
            status, amount_micro_cny, created_at, updated_at
          ) VALUES (?, ?, ?, 'epay', 'alipay', 'topup', ?, 50000000, ?, ?)`,
        )
        .run(orderId, userId, walletId, status, now, now);
    };

    for (const status of ['paid', 'refunded', 'disputed'] as const) {
      const w = repo.createMember({
        name: `w-${status}`,
        totalCostLimitCny: 0,
      });
      const u = await identity.createUser({
        username: `buyer_${status}`,
        password: 'Password123!',
        role: 'user',
        walletMemberId: w.id,
      });
      insertOrder(u.id, w.id, `ord_${status}_1`, status);

      // Zero rows exist in referral_rewards, yet bindReferrer MUST still reject!
      expect(() =>
        oauthRepo.bindReferrer({
          refereeUserId: u.id,
          referralCode: inviterCode,
          now,
        }),
      ).toThrow(ReferralConflictError);
    }

    // Pending (unpaid) order does NOT block binding
    const pendingWallet = repo.createMember({
      name: 'w-pending',
      totalCostLimitCny: 0,
    });
    const pendingUser = await identity.createUser({
      username: 'buyer_pending',
      password: 'Password123!',
      role: 'user',
      walletMemberId: pendingWallet.id,
    });
    insertOrder(pendingUser.id, pendingWallet.id, 'ord_pending_1', 'pending');
    const bound = oauthRepo.bindReferrer({
      refereeUserId: pendingUser.id,
      referralCode: inviterCode,
      now,
    });
    expect(bound.referrerUserId).toBe(inviter.id);
  });

  it('P2-2: refuses unverified OAuth emails (GitHub always queries /user/emails) and allows pure-OAuth users to set a local password for the first time', async () => {
    const ghMock = await startMockOAuthServer(
      {
        id: 40001,
        login: 'unverified_gh',
        name: 'Unverified GH',
        email: 'spoofed-public-profile@example.com',
        created_at: new Date(Date.now() - 200 * DAY_MS).toISOString(),
      },
      [
        {
          email: 'unverified-primary@example.com',
          primary: true,
          verified: false,
        },
      ],
    );
    const googleMock = await startMockOAuthServer({
      sub: 'goog_sub_unverified_1',
      name: 'Google Unverified',
      email: 'unverified-google@example.com',
      email_verified: false,
    });

    const { app, identity } = createTestEnv({
      oauthProviderOverrides: {
        github: {
          enabled: true,
          clientId: 'gh_id',
          clientSecret: 'gh_secret',
          authorizeUrl: `${ghMock.baseUrl}/authorize`,
          tokenUrl: `${ghMock.baseUrl}/token`,
          userinfoUrl: `${ghMock.baseUrl}/user`,
          emailsUrl: `${ghMock.baseUrl}/user/emails`,
        },
        google: {
          enabled: true,
          clientId: 'g_id',
          clientSecret: 'g_secret',
          authorizeUrl: `${googleMock.baseUrl}/authorize`,
          tokenUrl: `${googleMock.baseUrl}/token`,
          userinfoUrl: `${googleMock.baseUrl}/user`,
        },
      },
    });

    // 1. GitHub always hits /user/emails and refuses unverified emails
    const startGh = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login',
    );
    const cbGh = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=c_gh&state=${encodeURIComponent(new URL(startGh.headers.get('location')!).searchParams.get('state')!)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: extractCookiePair(startGh, 'fs_oauth_nonce'),
        },
      },
    );
    expect(cbGh.status).toBe(201);
    expect(ghMock.state.emailsHitCount).toBe(1);
    const ghSessionCookie = extractCookiePair(cbGh, 'flash_studio_session');
    const ghJson = (await cbGh.json()) as {
      user: { id: string; username: string; email: string | null; emailVerified: boolean };
    };
    expect(ghJson.user.email).toBeNull();
    expect(ghJson.user.emailVerified).toBe(false);
    const ghDbUser = identity.getUserById(ghJson.user.id)!;
    expect(ghDbUser.email).toBeNull();
    expect(ghDbUser.emailVerifiedAt).toBeNull();
    expect(ghDbUser.passwordHash).toBe('');

    // 2. Google with email_verified: false does NOT persist users.email
    const startG = await app.request(
      'http://127.0.0.1/api/auth/oauth/google/start?mode=login',
    );
    const cbG = await app.request(
      `http://127.0.0.1/api/auth/oauth/google/callback?code=c_g&state=${encodeURIComponent(new URL(startG.headers.get('location')!).searchParams.get('state')!)}`,
      {
        headers: {
          accept: 'application/json',
          cookie: extractCookiePair(startG, 'fs_oauth_nonce'),
        },
      },
    );
    expect(cbG.status).toBe(201);
    const gJson = (await cbG.json()) as { user: { id: string; email: string | null } };
    expect(gJson.user.email).toBeNull();
    expect(identity.getUserById(gJson.user.id)!.email).toBeNull();

    // 3. Pure OAuth user (passwordHash === '') can set local password without currentPassword
    // Also create a second session to verify other sessions are revoked upon setting password!
    const otherSession = identity.createSession({ userId: ghJson.user.id });
    const otherCookie = `flash_studio_session=${otherSession.rawToken}`;

    const setPwdRes = await app.request(
      'http://127.0.0.1/api/auth/change-password',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: ghSessionCookie,
        },
        body: JSON.stringify({ newPassword: 'FirstLocalPassword!2026' }),
      },
    );
    expect(setPwdRes.status).toBe(200);

    // Current session stays valid; other session was revoked!
    const meCurrent = await app.request('http://127.0.0.1/api/auth/me', {
      headers: { cookie: ghSessionCookie },
    });
    expect(((await meCurrent.json()) as { authenticated: boolean }).authenticated).toBe(
      true,
    );
    const meOther = await app.request('http://127.0.0.1/api/auth/me', {
      headers: { cookie: otherCookie },
    });
    expect(((await meOther.json()) as { authenticated: boolean }).authenticated).toBe(
      false,
    );

    // Now the user has a password -> attempting change-password WITHOUT currentPassword fails (400)!
    const noCurrentRes = await app.request(
      'http://127.0.0.1/api/auth/change-password',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: ghSessionCookie,
        },
        body: JSON.stringify({ newPassword: 'AnotherPassword!2026' }),
      },
    );
    expect(noCurrentRes.status).toBe(400);

    // And logging in with username + newly set local password succeeds!
    const pwdLoginRes = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: ghJson.user.username,
        password: 'FirstLocalPassword!2026',
      }),
    });
    expect(pwdLoginRes.status).toBe(200);
  });

  it('P2-3: All API Hub sub-key returns min(keyRemaining, walletRemaining) without role/aff_code, and public pricing/models enforce full channel governance', async () => {
    const { db, identity, repo, app } = createTestEnv();

    // Operator account with ¥100 wallet & two sub-keys
    const opWallet = repo.createMember({
      name: 'op-hub-wallet',
      totalCostLimitCny: 100,
      enforceTotalCostLimit: true,
    });
    const opUser = await identity.createUser({
      username: 'secret_operator_name',
      displayName: 'Top Operator Display',
      password: 'Password123!',
      role: 'operator',
      walletMemberId: opWallet.id,
    });
    const subKeyCapped = repo.createApiKey({
      name: 'sub-key-capped-10',
      memberId: opWallet.id,
      ownerUserId: opUser.id,
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    // Record ¥2 spent on subKeyCapped -> keyRemaining = 8, walletRemaining = 100 -> min = 8
    db.raw
      .prepare('UPDATE api_keys SET used_cost_cny = 2, used_requests = 4 WHERE id = ?')
      .run(subKeyCapped.record.id);
    repo.invalidateCaches();

    const selfCappedRes = await app.request('http://127.0.0.1/api/user/self', {
      headers: { authorization: `Bearer ${subKeyCapped.plaintextKey}` },
    });
    expect(selfCappedRes.status).toBe(200);
    const selfCappedText = await selfCappedRes.text();
    expect(selfCappedText).not.toContain('secret_operator_name');
    expect(selfCappedText).not.toContain('Top Operator Display');
    const selfCappedJson = JSON.parse(selfCappedText) as {
      success: boolean;
      data: Record<string, unknown> & {
        username: string;
        request_count: number;
        flash_credits: { spendable_cny: number; used_cny: number };
      };
    };
    expect(selfCappedJson.success).toBe(true);
    expect('role' in selfCappedJson.data).toBe(false);
    expect('aff_code' in selfCappedJson.data).toBe(false);
    expect(selfCappedJson.data.username).toBe('sub-key-capped-10');
    expect(selfCappedJson.data.request_count).toBe(4);
    expect(selfCappedJson.data.flash_credits.spendable_cny).toBe(8);
    expect(selfCappedJson.data.flash_credits.used_cny).toBe(2);

    const tokenCappedRes = await app.request('http://127.0.0.1/api/usage/token', {
      headers: { authorization: `Bearer ${subKeyCapped.plaintextKey}` },
    });
    expect(tokenCappedRes.status).toBe(200);
    const tokenCappedJson = (await tokenCappedRes.json()) as {
      data: { spendable_cny: number; used_cny: number };
    };
    expect(tokenCappedJson.data.spendable_cny).toBe(8);
    expect(tokenCappedJson.data.used_cny).toBe(2);

    // Reverse case: key limit ¥50 > wallet remaining ¥12 -> min(50, 12) = 12
    const smallWallet = repo.createMember({
      name: 'small-wallet-12',
      totalCostLimitCny: 12,
      enforceTotalCostLimit: true,
    });
    const smallKey = repo.createApiKey({
      name: 'sub-key-big-50',
      memberId: smallWallet.id,
      ownerUserId: opUser.id,
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const selfWalletBound = await app.request('http://127.0.0.1/api/user/self', {
      headers: { authorization: `Bearer ${smallKey.plaintextKey}` },
    });
    const selfWalletBoundJson = (await selfWalletBound.json()) as {
      data: { flash_credits: { spendable_cny: number } };
    };
    expect(selfWalletBoundJson.data.flash_credits.spendable_cny).toBe(12);

    // Public pricing & models governance filtering:
    // 1. Valid public platform channel -> MUST be visible
    repo.createChannel({
      name: 'Legit Public Channel',
      providerPreset: 'custom',
      baseUrl: 'https://public-legit.example.com/v1',
      apiKey: 'sk-legit',
      upstreamModel: 'public-legit-model',
      modelPatterns: ['public-legit-model'],
      protocols: ['openai-chat'],
      visibility: 'public',
      enabled: true,
    });
    // 2. Private channel -> MUST NOT leak
    repo.createChannel({
      name: 'Private Channel',
      providerPreset: 'custom',
      baseUrl: 'https://private.example.com/v1',
      apiKey: 'sk-priv',
      upstreamModel: 'internal-private-model',
      modelPatterns: ['internal-private-model'],
      protocols: ['openai-chat'],
      visibility: 'private',
      enabled: true,
    });
    // 3. Disabled public channel -> MUST NOT leak
    repo.createChannel({
      name: 'Disabled Channel',
      providerPreset: 'custom',
      baseUrl: 'https://disabled.example.com/v1',
      apiKey: 'sk-dis',
      upstreamModel: 'disabled-public-model',
      modelPatterns: ['disabled-public-model'],
      protocols: ['openai-chat'],
      visibility: 'public',
      enabled: false,
    });
    // 4. Quarantined public channel -> MUST NOT leak
    const quarantinedCh = repo.createChannel({
      name: 'Quarantined Channel',
      providerPreset: 'custom',
      baseUrl: 'https://quarantined.example.com/v1',
      apiKey: 'sk-quar',
      upstreamModel: 'quarantined-secret-model',
      modelPatterns: ['quarantined-secret-model'],
      protocols: ['openai-chat'],
      visibility: 'public',
      enabled: true,
    });
    repo.quarantineChannel(quarantinedCh.id, 'probe_failed');

    // 5. Banned/suspended merchant channel -> MUST NOT leak
    const bannedOwner = await identity.createUser({
      username: 'banned_merchant_owner',
      password: 'Password123!',
      role: 'user',
    });
    const bannedMerchant = identity.createMerchant({
      name: 'Banned Merchant',
      ownerUserId: bannedOwner.id,
      status: 'suspended',
    });
    repo.createChannel({
      name: 'Banned Merchant Channel',
      providerPreset: 'custom',
      baseUrl: 'https://banned.example.com/v1',
      apiKey: 'sk-ban',
      upstreamModel: 'banned-merchant-model',
      modelPatterns: ['banned-merchant-model'],
      protocols: ['openai-chat'],
      visibility: 'public',
      ownerMerchantId: bannedMerchant.id,
      enabled: true,
    });

    // 6. Active merchant WITHOUT required public market deposit -> MUST NOT leak
    db.updateSystemSettings({
      merchantGovernance: {
        ...db.getSystemSettings().merchantGovernance,
        publicMarketMinDepositCny: 500,
      },
    });
    const unpaidOwner = await identity.createUser({
      username: 'unpaid_deposit_owner',
      password: 'Password123!',
      role: 'user',
    });
    const unpaidMerchant = identity.createMerchant({
      name: 'Unpaid Deposit Merchant',
      ownerUserId: unpaidOwner.id,
      status: 'active',
    });
    repo.createChannel({
      name: 'Unpaid Deposit Channel',
      providerPreset: 'custom',
      baseUrl: 'https://unpaid.example.com/v1',
      apiKey: 'sk-unpaid',
      upstreamModel: 'unpaid-deposit-model',
      modelPatterns: ['unpaid-deposit-model'],
      protocols: ['openai-chat'],
      visibility: 'public',
      ownerMerchantId: unpaidMerchant.id,
      enabled: true,
    });

    const pricingRes = await app.request('http://127.0.0.1/api/public/pricing');
    expect(pricingRes.status).toBe(200);
    const pricingJson = (await pricingRes.json()) as {
      exposedModels: string[];
    };
    expect(pricingJson.exposedModels).toContain('public-legit-model');
    expect(pricingJson.exposedModels).not.toContain('internal-private-model');
    expect(pricingJson.exposedModels).not.toContain('disabled-public-model');
    expect(pricingJson.exposedModels).not.toContain('quarantined-secret-model');
    expect(pricingJson.exposedModels).not.toContain('banned-merchant-model');
    expect(pricingJson.exposedModels).not.toContain('unpaid-deposit-model');

    const modelsPubRes = await app.request(
      'http://127.0.0.1/api/models/public',
    );
    expect(modelsPubRes.status).toBe(200);
    const modelsPubJson = (await modelsPubRes.json()) as {
      data: Array<{ id: string }>;
    };
    const modelIds = modelsPubJson.data.map((m) => m.id);
    expect(modelIds).toContain('public-legit-model');
    expect(modelIds).not.toContain('internal-private-model');
    expect(modelIds).not.toContain('disabled-public-model');
    expect(modelIds).not.toContain('quarantined-secret-model');
    expect(modelIds).not.toContain('banned-merchant-model');
    expect(modelIds).not.toContain('unpaid-deposit-model');
  });

  it('P2-7 & Migration 0017: 30-day BPE status query uses partial covering index, returns accurate bounded stats, and migration 0017 is idempotent on upgraded DBs', async () => {
    const { db, repo, app, dataDir } = createTestEnv();
    const now = Date.now();

    // 1. Verify migration 0017 applied & EXPLAIN QUERY PLAN uses partial covering index!
    expect(probeP2aAuditR1OauthMigrationApplied(db.raw)).toBe(true);
    expect(
      listSchemaMigrations(db.raw).some(
        (m) => m.id === P2A_AUDIT_R1_OAUTH_MIGRATION_ID,
      ),
    ).toBe(true);
    expect(() => migrateP2aAuditR1OauthNonceAndIndexes(db.raw)).not.toThrow();

    const planRows = db.raw
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT
           channel_id,
           input_tokens,
           output_tokens,
           platform_input_tokens,
           platform_output_tokens,
           usage_audit_status
         FROM request_logs
         WHERE usage_audit_status IN ('clamped_drift', 'inflation_flagged')
           AND created_at >= ?
         ORDER BY created_at DESC
         LIMIT 10000`,
      )
      .all(now - 30 * DAY_MS) as Array<{ detail?: string }>;
    const planText = planRows.map((r) => String(r.detail ?? '')).join(' | ');
    expect(planText).toContain('idx_request_logs_bpe_created');
    expect(planText.toUpperCase()).toContain('COVERING INDEX');

    // 2. Verify /api/public/status accurately counts 30d public BPE interceptions (excludes >30d & private)
    const pubCh = repo.createChannel({
      name: 'Public BPE Node',
      providerPreset: 'custom',
      baseUrl: 'https://pub-bpe.example.com/v1',
      apiKey: 'sk-pub-bpe',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: ['deepseek-v4.1-flash'],
      protocols: ['openai-chat'],
      visibility: 'public',
      enabled: true,
    });
    const privCh = repo.createChannel({
      name: 'Private BPE Node',
      providerPreset: 'custom',
      baseUrl: 'https://priv-bpe.example.com/v1',
      apiKey: 'sk-priv-bpe',
      upstreamModel: 'priv-bpe-model',
      modelPatterns: ['priv-bpe-model'],
      protocols: ['openai-chat'],
      visibility: 'private',
      enabled: true,
    });

    const insertLog = (
      channelId: string,
      createdAt: number,
      auditStatus: 'verified_ok' | 'clamped_drift' | 'inflation_flagged',
      inputTokens: number,
      outputTokens: number,
    ) => {
      const logId = repo.insertRequestLog({
        channelId,
        clientProtocol: 'openai-chat',
        upstreamProtocol: 'openai-chat',
        translated: false,
        requestModel: 'deepseek-v4.1-flash',
        upstreamModel: 'deepseek-v4.1-flash',
        stream: false,
        statusCode: 200,
        outcome: 'success',
        attempts: 1,
        stickyHit: false,
        ttftMs: 120,
        durationMs: 240,
        inputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens,
        platformInputTokens: inputTokens,
        platformOutputTokens: outputTokens,
        usageAuditStatus: auditStatus,
      });
      db.raw
        .prepare('UPDATE request_logs SET created_at = ? WHERE id = ?')
        .run(createdAt, logId);
    };

    // Recent public flagged (should be counted)
    insertLog(pubCh.id, now - 2 * DAY_MS, 'clamped_drift', 1000, 500);
    insertLog(pubCh.id, now - 1 * DAY_MS, 'inflation_flagged', 2000, 1000);
    // Normal verified_ok (ignored)
    insertLog(pubCh.id, now - 1 * DAY_MS, 'verified_ok', 1000, 500);
    // Old (>30d) public flagged (ignored)
    insertLog(pubCh.id, now - 40 * DAY_MS, 'inflation_flagged', 5000, 5000);
    // Recent private flagged (ignored)
    insertLog(privCh.id, now - 1 * DAY_MS, 'inflation_flagged', 5000, 5000);

    invalidatePublicStatusCache(db);
    const statusRes = await app.request('http://127.0.0.1/api/public/status');
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      trustMetrics: {
        bpeProtectedRequests30d: number;
        bpeSavedTokens30d: number;
      };
    };
    expect(statusJson.trustMetrics.bpeProtectedRequests30d).toBe(2);
    expect(statusJson.trustMetrics.bpeSavedTokens30d).toBeGreaterThan(0);

    // 3. Simulated pre-0017 v16 DB upgrade idempotency
    const upgradePath = path.join(dataDir, 'pre-0017.db');
    const seedDb = new FlashDatabase(upgradePath);
    seedDb.close();

    const rawSqlite = new DatabaseSync(upgradePath);
    rawSqlite.exec(`
      DROP INDEX IF EXISTS idx_request_logs_bpe_created;
      DROP INDEX IF EXISTS idx_payment_orders_user_status;
      DELETE FROM schema_migrations WHERE id = '${P2A_AUDIT_R1_OAUTH_MIGRATION_ID}';
      PRAGMA user_version = 16;
    `);
    expect(probeP2aAuditR1OauthMigrationApplied(rawSqlite)).toBe(false);
    rawSqlite.close();

    const upgraded = new FlashDatabase(upgradePath);
    openDbs.push(upgraded);
    expect(probeP2aAuditR1OauthMigrationApplied(upgraded.raw)).toBe(true);
    expect(
      listSchemaMigrations(upgraded.raw).some(
        (m) => m.id === P2A_AUDIT_R1_OAUTH_MIGRATION_ID,
      ),
    ).toBe(true);
  });
});
