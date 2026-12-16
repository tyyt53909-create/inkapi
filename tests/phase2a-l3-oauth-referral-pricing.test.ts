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
import { evaluateOAuthWelcomeGrant } from '../server/core/oauth/anti-abuse.js';
import {
  computePkceChallengeS256,
  sanitizeRedirectPath,
} from '../server/core/oauth/pkce.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  OAuthReferralRepository,
  recordReferralRewardForPaidOrder,
  reverseReferralRewardForOrder,
  settleDueReferralRewards,
} from '../server/db/oauth-referral-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { listSchemaMigrations } from '../server/db/sqlite/migrations.js';
import {
  P2A_OAUTH_REFERRAL_MIGRATION_ID,
  migrateP2aOauthAndReferralRewards,
  probeP2aOauthReferralMigrationApplied,
} from '../server/db/sqlite/migrations-p2a-oauth-referral.js';
import {
  PricingPage,
  computeCodingSavingsEstimate,
} from '../web/src/pages/PricingPage';
import { OAuthButtons } from '../web/src/components/oauth/OAuthButtons';
import { OAuthBindingsCard } from '../web/src/components/oauth/OAuthBindingsCard';
import { ReferralDashboardCard } from '../web/src/components/referrals/ReferralDashboardCard';

const DAY_MS = 24 * 60 * 60 * 1000;
const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2a-l3-'));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

function extractOAuthNonceCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/fs_oauth_nonce=[^;]+/);
  return match ? match[0] : '';
}

interface MockOAuthServerState {
  lastTokenBody: URLSearchParams | null;
  profile: Record<string, unknown>;
  emails?: Array<{ email: string; primary: boolean; verified: boolean }>;
}

async function startMockOAuthServer(initialProfile: Record<string, unknown>): Promise<{
  baseUrl: string;
  state: MockOAuthServerState;
}> {
  const state: MockOAuthServerState = {
    lastTokenBody: null,
    profile: initialProfile,
  };
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'POST' && urlPath === '/token') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        state.lastTokenBody = new URLSearchParams(bodyText);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'mock_oauth_access_token' }));
      });
      return;
    }
    if (req.method === 'GET' && urlPath === '/user') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.profile));
      return;
    }
    if (req.method === 'GET' && urlPath === '/user/emails') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.emails ?? []));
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

function createTestEnv(
  oauthProviderOverrides?: Parameters<typeof createApp>[0]['oauthProviderOverrides'],
) {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash-p2a-l3.db');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    registrationMode: 'open',
    auth: {
      ...db.getSystemSettings().auth,
      requireLogin: true,
      allowPublicRegister: true,
    },
  });
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'p2a-l3-test-secret-0123456789abcdef',
    allowInProcessLoopback: false,
    envAdminPassword: 'OperatorAdminPassword123!',
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    oauthProviderOverrides,
    startedAt: Date.now(),
  });
  return { dataDir, dbPath, db, config, repo, identity, app };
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

describe('Phase 2A Line 3: OAuth, Referral Rewards, Public Pricing & All API Hub', () => {
  it('1. OAuth state + PKCE S256 full loop, replay/forged state block, strict NO email auto-merge, manual bind, and last-auth-method unbind guard', async () => {
    const now = Date.now();
    const githubMock = await startMockOAuthServer({
      id: 987654321,
      login: 'octo_dev',
      name: 'Octo Dev',
      email: 'legacy@example.com',
      created_at: new Date(now - 400 * DAY_MS).toISOString(),
    });
    githubMock.state.emails = [
      { email: 'legacy@example.com', primary: true, verified: true },
    ];
    const linuxdoMock = await startMockOAuthServer({
      id: 55123,
      username: 'ldo_veteran',
      name: 'LinuxDO Veteran',
      email: 'veteran@linux.do',
      trust_level: 3,
      active: true,
      created_at: new Date(now - 200 * DAY_MS).toISOString(),
    });

    const { db, identity, repo, app } = createTestEnv({
      github: {
        enabled: true,
        clientId: 'gh_client_123',
        clientSecret: 'gh_super_secret_never_leak',
        authorizeUrl: `${githubMock.baseUrl}/authorize`,
        tokenUrl: `${githubMock.baseUrl}/token`,
        userinfoUrl: `${githubMock.baseUrl}/user`,
        emailsUrl: `${githubMock.baseUrl}/user/emails`,
      },
      linuxdo: {
        enabled: true,
        clientId: 'ldo_client_456',
        clientSecret: 'ldo_super_secret_never_leak',
        authorizeUrl: `${linuxdoMock.baseUrl}/authorize`,
        tokenUrl: `${linuxdoMock.baseUrl}/token`,
        userinfoUrl: `${linuxdoMock.baseUrl}/user`,
      },
    });

    // 1a. GET /api/auth/oauth/providers never leaks clientSecret
    const provRes = await app.request('http://127.0.0.1/api/auth/oauth/providers');
    expect(provRes.status).toBe(200);
    const provText = await provRes.text();
    expect(provText).not.toContain('gh_super_secret_never_leak');
    expect(provText).not.toContain('ldo_super_secret_never_leak');
    const provJson = JSON.parse(provText) as {
      providers: Array<{ id: string; enabled: boolean }>;
    };
    expect(provJson.providers.find((p) => p.id === 'github')?.enabled).toBe(true);
    expect(provJson.providers.find((p) => p.id === 'linuxdo')?.enabled).toBe(true);

    // 1b. Open-redirect sanitization check
    expect(sanitizeRedirectPath('https://evil.example.com/phish')).toBe('/app/overview');
    expect(sanitizeRedirectPath('//evil.example.com/phish')).toBe('/app/overview');
    expect(sanitizeRedirectPath('/app/user/settings?tab=security')).toBe(
      '/app/user/settings?tab=security',
    );

    // 1c. Seed an existing password user with email `legacy@example.com`
    const legacyWallet = repo.createMember({
      name: 'legacy-wallet',
      totalCostLimitCny: 88,
      enforceTotalCostLimit: true,
    });
    const legacyUser = await identity.createUser({
      username: 'legacy_alice',
      password: 'LegacyPassword123!',
      role: 'user',
      walletMemberId: legacyWallet.id,
    });
    identity.setUserEmail(legacyUser.id, 'legacy@example.com', now);

    // 1d. Start GitHub OAuth -> verify PKCE S256 challenge & state persisted
    const startGh = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login&redirect=https://evil.com/steal',
    );
    expect(startGh.status).toBe(302);
    const ghLocation = new URL(startGh.headers.get('location')!);
    const ghState = ghLocation.searchParams.get('state')!;
    const ghChallenge = ghLocation.searchParams.get('code_challenge')!;
    const ghNonceCookie = extractOAuthNonceCookie(startGh);
    expect(ghState.length).toBeGreaterThanOrEqual(32);
    expect(ghLocation.searchParams.get('code_challenge_method')).toBe('S256');
    expect(ghNonceCookie).toContain('fs_oauth_nonce=');

    // Callback with GitHub account whose email matches legacy_alice -> MUST BLOCK auto-merge (409)!
    const conflictRes = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=gh_code_1&state=${encodeURIComponent(ghState)}`,
      { headers: { accept: 'application/json', cookie: ghNonceCookie } },
    );
    expect(conflictRes.status).toBe(409);
    const conflictJson = (await conflictRes.json()) as { error: string };
    expect(conflictJson.error).toBe('oauth_email_conflict_manual_bind_required');
    // Verify PKCE code_verifier was sent to token endpoint and matches S256 challenge
    const sentVerifier = githubMock.state.lastTokenBody?.get('code_verifier') ?? '';
    expect(sentVerifier.length).toBeGreaterThanOrEqual(43);
    expect(computePkceChallengeS256(sentVerifier)).toBe(ghChallenge);
    // Verify NO session cookie was issued and NO identity was auto-linked
    expect(extractSessionCookie(conflictRes)).toBe('');
    const oauthRepo = new OAuthReferralRepository(db);
    expect(oauthRepo.findIdentityBySubject('github', '987654321')).toBeUndefined();

    // 1e. Replaying the same state must fail with 400 (single-use CAS)
    const replayRes = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=gh_code_1&state=${encodeURIComponent(ghState)}`,
      { headers: { accept: 'application/json' } },
    );
    expect(replayRes.status).toBe(400);
    expect(((await replayRes.json()) as { error: string }).error).toBe(
      'oauth_invalid_or_expired_state',
    );

    // 1f. Forged state must fail with 400
    const forgedRes = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/callback?code=fake&state=forged_state_token_123456',
      { headers: { accept: 'application/json' } },
    );
    expect(forgedRes.status).toBe(400);

    // 1g. Legacy user logs in with password, then manually binds GitHub in Security Center
    const loginLegacy = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'legacy_alice',
        password: 'LegacyPassword123!',
      }),
    });
    expect(loginLegacy.status).toBe(200);
    const legacyCookie = extractSessionCookie(loginLegacy);

    const startBind = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=bind&redirect=/app/user/settings',
      { headers: { cookie: legacyCookie } },
    );
    expect(startBind.status).toBe(302);
    const bindState = new URL(startBind.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const bindNonceCookie = extractOAuthNonceCookie(startBind);
    const bindCb = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=gh_bind_ok&state=${encodeURIComponent(bindState)}`,
      {
        headers: {
          cookie: `${legacyCookie}; ${bindNonceCookie}`,
          accept: 'application/json',
        },
      },
    );
    expect(bindCb.status).toBe(200);
    const bindJson = (await bindCb.json()) as {
      ok: boolean;
      mode: string;
      grantCredits: number;
    };
    expect(bindJson.ok).toBe(true);
    expect(bindJson.mode).toBe('bind');
    // GitHub account is 400 days old -> 300 credits welcome grant awarded once!
    expect(bindJson.grantCredits).toBe(300);

    // Now legacy user can log in directly via GitHub (subject match)
    const startLogin2 = await app.request(
      'http://127.0.0.1/api/auth/oauth/github/start?mode=login',
    );
    const state2 = new URL(startLogin2.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const login2NonceCookie = extractOAuthNonceCookie(startLogin2);
    const login2Cb = await app.request(
      `http://127.0.0.1/api/auth/oauth/github/callback?code=gh_login_2&state=${encodeURIComponent(state2)}`,
      { headers: { accept: 'application/json', cookie: login2NonceCookie } },
    );
    expect(login2Cb.status).toBe(200);
    const login2Json = (await login2Cb.json()) as {
      isNewUser: boolean;
      user: { id: string };
    };
    expect(login2Json.isNewUser).toBe(false);
    expect(login2Json.user.id).toBe(legacyUser.id);

    // 1h. New user registers via LinuxDO (TL3 -> 500 credits grant), has NO password -> unbinding only OAuth must be blocked!
    const startLdo = await app.request(
      'http://127.0.0.1/api/auth/oauth/linuxdo/start?mode=login',
    );
    const ldoState = new URL(startLdo.headers.get('location')!).searchParams.get(
      'state',
    )!;
    const ldoNonceCookie = extractOAuthNonceCookie(startLdo);
    const ldoCb = await app.request(
      `http://127.0.0.1/api/auth/oauth/linuxdo/callback?code=ldo_code_1&state=${encodeURIComponent(ldoState)}`,
      { headers: { accept: 'application/json', cookie: ldoNonceCookie } },
    );
    expect(ldoCb.status).toBe(201);
    const ldoCookie = extractSessionCookie(ldoCb);
    expect(ldoCookie).toContain('flash_studio_session=');
    const ldoJson = (await ldoCb.json()) as {
      isNewUser: boolean;
      user: { id: string; walletMemberId: string };
      welcomeGrant: { granted: boolean; grantCredits: number };
    };
    expect(ldoJson.isNewUser).toBe(true);
    expect(ldoJson.welcomeGrant.granted).toBe(true);
    expect(ldoJson.welcomeGrant.grantCredits).toBe(500);

    // Check wallet actually received ¥5.00 (500 credits)
    const ldoWallet = repo.getMemberById(ldoJson.user.walletMemberId)!;
    expect(ldoWallet.totalCostLimitCny).toBe(5);

    // Attempting to unbind LinuxDO without a password must fail (400 last_auth_method_protected)
    const unbindBlocked = await app.request(
      'http://127.0.0.1/api/me/oauth-bindings/linuxdo',
      {
        method: 'DELETE',
        headers: { cookie: ldoCookie, origin: 'http://127.0.0.1' },
      },
    );
    expect(unbindBlocked.status).toBe(400);
    expect(((await unbindBlocked.json()) as { error: string }).error).toBe(
      'last_auth_method_protected',
    );

    // Legacy user HAS password -> unbinding GitHub succeeds
    const unbindOk = await app.request(
      'http://127.0.0.1/api/me/oauth-bindings/github',
      {
        method: 'DELETE',
        headers: { cookie: legacyCookie, origin: 'http://127.0.0.1' },
      },
    );
    expect(unbindOk.status).toBe(200);
  });

  it('2. anti-abuse welcome grant evaluation matches LinuxDO TL & GitHub age tiers strictly', () => {
    const now = Date.UTC(2026, 11, 9, 0, 0, 0);

    // LinuxDO tiers
    expect(
      evaluateOAuthWelcomeGrant({ provider: 'linuxdo', trustLevel: 0 }, now)
        .grantCredits,
    ).toBe(0);
    expect(
      evaluateOAuthWelcomeGrant(
        {
          provider: 'linuxdo',
          trustLevel: 1,
          accountCreatedAt: now - 3 * DAY_MS, // < 7 days -> blocked
        },
        now,
      ).grantCredits,
    ).toBe(0);
    expect(
      evaluateOAuthWelcomeGrant(
        {
          provider: 'linuxdo',
          trustLevel: 1,
          accountCreatedAt: now - 10 * DAY_MS,
        },
        now,
      ).grantCredits,
    ).toBe(50);
    expect(
      evaluateOAuthWelcomeGrant({ provider: 'linuxdo', trustLevel: 2 }, now)
        .grantCredits,
    ).toBe(200);
    expect(
      evaluateOAuthWelcomeGrant({ provider: 'linuxdo', trustLevel: 3 }, now)
        .grantCredits,
    ).toBe(500);
    expect(
      evaluateOAuthWelcomeGrant({ provider: 'linuxdo', trustLevel: 4 }, now)
        .grantCredits,
    ).toBe(500);

    // GitHub tiers
    expect(
      evaluateOAuthWelcomeGrant(
        { provider: 'github', accountCreatedAt: now - 15 * DAY_MS },
        now,
      ).grantCredits,
    ).toBe(0);
    expect(
      evaluateOAuthWelcomeGrant(
        { provider: 'github', accountCreatedAt: now - 90 * DAY_MS },
        now,
      ).grantCredits,
    ).toBe(50);
    expect(
      evaluateOAuthWelcomeGrant(
        { provider: 'github', accountCreatedAt: now - 220 * DAY_MS },
        now,
      ).grantCredits,
    ).toBe(150);
    expect(
      evaluateOAuthWelcomeGrant(
        { provider: 'github', accountCreatedAt: now - 400 * DAY_MS },
        now,
      ).grantCredits,
    ).toBe(300);

    // Google always 0
    expect(
      evaluateOAuthWelcomeGrant({ provider: 'google' }, now).grantCredits,
    ).toBe(0);
  });

  it('3. independent referral_rewards (8% cash, 0% card_key/bonus, anti-self-referral, T+7 EPay, T+14~30 Stripe, zero-sum ledger settlement & atomic reversal, ZERO merchants pollution)', async () => {
    const { db, identity, repo } = createTestEnv();
    const oauthRepo = new OAuthReferralRepository(db);
    const now = Date.UTC(2026, 11, 9, 0, 0, 0);

    const inviterWallet = repo.createMember({
      name: 'inviter-wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const inviter = await identity.createUser({
      username: 'inviter_bob',
      password: 'Password123!',
      role: 'user',
      walletMemberId: inviterWallet.id,
    });
    const refereeWallet = repo.createMember({
      name: 'referee-wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const referee = await identity.createUser({
      username: 'referee_carol',
      password: 'Password123!',
      role: 'user',
      walletMemberId: refereeWallet.id,
    });

    const inviterRef = oauthRepo.getOrCreateUserReferral(inviter.id, now);

    // Self-referral must be rejected
    expect(() =>
      oauthRepo.bindReferrer({
        refereeUserId: inviter.id,
        referralCode: inviterRef.referralCode,
        now,
      }),
    ).toThrow(/自邀|自己/);

    // Bind referee -> inviter once
    const bound = oauthRepo.bindReferrer({
      refereeUserId: referee.id,
      referralCode: inviterRef.referralCode,
      now,
    });
    expect(bound.referrerUserId).toBe(inviter.id);

    // Cannot re-bind or form a cycle (inviter -> referee)
    expect(() =>
      oauthRepo.bindReferrer({
        refereeUserId: inviter.id,
        referralCode: oauthRepo.getOrCreateUserReferral(referee.id, now)
          .referralCode,
        now,
      }),
    ).toThrow(/循环/);

    // Snapshot merchants table before all referral operations
    const merchantsBefore = db.raw
      .prepare('SELECT id, earned_total_cny, pending_earning_cny FROM merchants ORDER BY id')
      .all();

    // 3a. Card key & bonus grants MUST yield 0 referral reward!
    const cardRes = recordReferralRewardForPaidOrder(db, {
      refereeUserId: referee.id,
      sourceOrderId: 'ord_card_1',
      provider: 'card_key',
      paidMicroCny: 100_000_000,
      now,
    });
    expect(cardRes.created).toBe(false);
    expect(cardRes.reason).toBe('ineligible_source');

    const bonusRes = recordReferralRewardForPaidOrder(db, {
      refereeUserId: referee.id,
      sourceOrderId: 'ord_bonus_1',
      provider: 'bonus_credits',
      paidMicroCny: 25_000_000,
      now,
    });
    expect(bonusRes.created).toBe(false);
    expect(bonusRes.reason).toBe('ineligible_source');

    // 3b. EPay ¥100 real paid order -> 8% = ¥8 (8,000,000 micro_cny), T+7 hold
    const epayRes = recordReferralRewardForPaidOrder(db, {
      refereeUserId: referee.id,
      sourceOrderId: 'ord_epay_100',
      provider: 'epay',
      paidMicroCny: 100_000_000,
      now,
    });
    expect(epayRes.created).toBe(true);
    expect(epayRes.reward!.rewardRateBps).toBe(800);
    expect(epayRes.reward!.rewardMicroCny).toBe(8_000_000);
    expect(epayRes.reward!.status).toBe('pending_hold');
    expect(epayRes.reward!.unlockAt).toBe(now + 7 * DAY_MS);
    expect(epayRes.reward!.withdrawable).toBe(false);

    // Duplicate order idempotency
    const epayDup = recordReferralRewardForPaidOrder(db, {
      refereeUserId: referee.id,
      sourceOrderId: 'ord_epay_100',
      provider: 'epay',
      paidMicroCny: 100_000_000,
      now,
    });
    expect(epayDup.created).toBe(false);
    expect(epayDup.reason).toBe('duplicate_order');

    // 3c. Stripe ¥500 real paid order (base only; bonus excluded by caller) -> 8% = ¥40 (40,000,000 micro_cny), T+14~30 clamped, non-withdrawable
    const stripeRes = recordReferralRewardForPaidOrder(db, {
      refereeUserId: referee.id,
      sourceOrderId: 'ord_stripe_500',
      provider: 'stripe',
      paidMicroCny: 500_000_000,
      holdDays: 5, // Below minimum -> clamped to 14 days!
      withdrawable: true, // Forced false for Stripe!
      now,
    });
    expect(stripeRes.created).toBe(true);
    expect(stripeRes.reward!.rewardMicroCny).toBe(40_000_000);
    expect(stripeRes.reward!.unlockAt).toBe(now + 14 * DAY_MS);
    expect(stripeRes.reward!.withdrawable).toBe(false);

    // 3d. Before T+7: nothing settles
    const earlySettle = settleDueReferralRewards(db, repo, {
      now: now + 6 * DAY_MS,
    });
    expect(earlySettle.settledCount).toBe(0);

    // 3e. At T+7: EPay reward settles into inviter wallet via zero-sum double-entry ledger; Stripe still pending!
    const t7Settle = settleDueReferralRewards(db, repo, {
      now: now + 7 * DAY_MS,
    });
    expect(t7Settle.settledCount).toBe(1);
    expect(t7Settle.settledMicroCny).toBe(8_000_000);
    expect(repo.getMemberById(inviterWallet.id)!.totalCostLimitCny).toBe(18);

    // Verify ledger net sum === 0 (strict zero-sum invariant!)
    const ledgerSumAfterSettle = db.raw
      .prepare('SELECT COALESCE(SUM(amount_cny), 0) AS net FROM ledger_entries')
      .get() as { net: number };
    expect(Math.abs(ledgerSumAfterSettle.net)).toBeLessThan(1e-9);

    // 3f. Reversal of pending Stripe order (dispute before T+14) -> canceled with 0 wallet movement
    const cancelStripe = reverseReferralRewardForOrder(db, repo, {
      sourceOrderId: 'ord_stripe_500',
      reason: 'stripe_dispute_chargeback',
      now: now + 10 * DAY_MS,
    });
    expect(cancelStripe.reversed).toBe(true);
    expect(cancelStripe.action).toBe('canceled_pending_hold');
    expect(cancelStripe.reward!.status).toBe('canceled');
    expect(repo.getMemberById(inviterWallet.id)!.totalCostLimitCny).toBe(18);

    // 3g. Reversal of ALREADY SETTLED EPay order (refund after T+7) -> atomic wallet clawback + zero-sum ledger!
    const reverseEpay = reverseReferralRewardForOrder(db, repo, {
      sourceOrderId: 'ord_epay_100',
      reason: 'full_refund',
      now: now + 11 * DAY_MS,
    });
    expect(reverseEpay.reversed).toBe(true);
    expect(reverseEpay.action).toBe('reversed_settled_wallet');
    expect(reverseEpay.clawedBackMicroCny).toBe(8_000_000);
    expect(reverseEpay.reward!.status).toBe('reversed');
    expect(repo.getMemberById(inviterWallet.id)!.totalCostLimitCny).toBe(10);

    // Zero-sum invariant still holds after reversal!
    const ledgerSumAfterReverse = db.raw
      .prepare('SELECT COALESCE(SUM(amount_cny), 0) AS net FROM ledger_entries')
      .get() as { net: number };
    expect(Math.abs(ledgerSumAfterReverse.net)).toBeLessThan(1e-9);

    // ZERO pollution of merchants table!
    const merchantsAfter = db.raw
      .prepare('SELECT id, earned_total_cny, pending_earning_cny FROM merchants ORDER BY id')
      .all();
    expect(merchantsAfter).toEqual(merchantsBefore);
  });

  it('4. GET /api/public/pricing, All API Hub read-only endpoints auth + mustChangePassword + zero sensitive leak, and PricingPage SSR smoke', async () => {
    const { db, identity, repo, app } = createTestEnv();

    // Seed a channel with sensitive upstream URL & secret API key
    repo.createChannel({
      name: 'Secret Internal Upstream Channel',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://secret-upstream-host.internal.example/v1',
      apiKey: 'sk-upstream-super-secret-value-9999',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      visibility: 'public',
      enabled: true,
    });

    // 4a. GET /api/public/pricing works without login & leaks zero secrets
    const pricingRes = await app.request('http://127.0.0.1/api/public/pricing');
    expect(pricingRes.status).toBe(200);
    const pricingText = await pricingRes.text();
    expect(pricingText).not.toContain('sk-upstream-super-secret-value-9999');
    expect(pricingText).not.toContain('secret-upstream-host.internal.example');
    const pricingJson = JSON.parse(pricingText) as {
      currencyAndUnits: { creditsPerCny: number };
      codingMonthlyPlans: { plans: Array<{ priceCny: number }> };
      liveModelPricing: Array<{ pattern: string }>;
    };
    expect(pricingJson.currencyAndUnits.creditsPerCny).toBe(100);
    expect(pricingJson.codingMonthlyPlans.plans.map((p) => p.priceCny)).toEqual([
      59, 149, 299,
    ]);
    expect(pricingJson.liveModelPricing.length).toBeGreaterThan(0);

    // 4b. All API Hub endpoints require auth (401 unauthenticated)
    const unauthSelf = await app.request('http://127.0.0.1/api/user/self');
    expect(unauthSelf.status).toBe(401);
    const unauthToken = await app.request('http://127.0.0.1/api/usage/token');
    expect(unauthToken.status).toBe(401);

    // Create two users for tenant isolation + mustChangePassword check
    const aliceWallet = repo.createMember({
      name: 'alice-hub-wallet',
      totalCostLimitCny: 42.5,
      enforceTotalCostLimit: true,
    });
    const alice = await identity.createUser({
      username: 'hub_alice',
      password: 'Password123!',
      role: 'user',
      walletMemberId: aliceWallet.id,
    });
    const aliceKey = repo.createApiKey({
      name: 'alice-hub-key',
      memberId: aliceWallet.id,
      ownerUserId: alice.id,
    });

    const forcedWallet = repo.createMember({
      name: 'forced-pwd-wallet',
      totalCostLimitCny: 99,
      enforceTotalCostLimit: true,
    });
    const forcedUser = await identity.createUser({
      username: 'hub_forced',
      password: 'Password123!',
      role: 'user',
      walletMemberId: forcedWallet.id,
      mustChangePassword: true,
    });
    const forcedKey = repo.createApiKey({
      name: 'forced-key',
      memberId: forcedWallet.id,
      ownerUserId: forcedUser.id,
    });

    // Alice queries /api/user/self with sub-key (even trying ?user_id=forcedUser.id -> still isolated to Alice!)
    const aliceSelfRes = await app.request(
      `http://127.0.0.1/api/user/self?user_id=${forcedUser.id}`,
      { headers: { authorization: `Bearer ${aliceKey.plaintextKey}` } },
    );
    expect(aliceSelfRes.status).toBe(200);
    const aliceSelfText = await aliceSelfRes.text();
    expect(aliceSelfText).not.toContain('sk-upstream-super-secret-value-9999');
    expect(aliceSelfText).not.toContain('secret-upstream-host.internal.example');
    expect(aliceSelfText).not.toContain('hub_forced');
    const aliceSelfJson = JSON.parse(aliceSelfText) as {
      success: boolean;
      data: {
        id: string;
        username: string;
        flash_credits: { spendable_cny: number; spendable_credits: number };
      };
    };
    expect(aliceSelfJson.success).toBe(true);
    expect(aliceSelfJson.data.id).toBe(alice.id);
    expect(aliceSelfJson.data.flash_credits.spendable_cny).toBe(42.5);
    expect(aliceSelfJson.data.flash_credits.spendable_credits).toBe(4250);

    // Alice queries /api/usage/token with sub-key
    const aliceUsageRes = await app.request('http://127.0.0.1/api/usage/token', {
      headers: { authorization: `Bearer ${aliceKey.plaintextKey}` },
    });
    expect(aliceUsageRes.status).toBe(200);
    const aliceUsageText = await aliceUsageRes.text();
    expect(aliceUsageText).not.toContain('sk-upstream-super-secret-value-9999');
    expect(aliceUsageText).not.toContain('Secret Internal Upstream Channel');
    const aliceUsageJson = JSON.parse(aliceUsageText) as {
      code: boolean;
      data: { name: string; spendable_cny: number };
    };
    expect(aliceUsageJson.code).toBe(true);
    expect(aliceUsageJson.data.name).toBe('alice-hub-key');
    expect(aliceUsageJson.data.spendable_cny).toBe(42.5);

    // mustChangePassword user blocked on BOTH sub-key and session auth!
    const forcedKeyRes = await app.request('http://127.0.0.1/api/user/self', {
      headers: { authorization: `Bearer ${forcedKey.plaintextKey}` },
    });
    expect(forcedKeyRes.status).toBe(403);
    expect(((await forcedKeyRes.json()) as { error: string }).error).toBe(
      'password_change_required',
    );

    const forcedLogin = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'hub_forced',
        password: 'Password123!',
      }),
    });
    const forcedCookie = extractSessionCookie(forcedLogin);
    const forcedSessionRes = await app.request('http://127.0.0.1/api/usage/token', {
      headers: { cookie: forcedCookie },
    });
    expect(forcedSessionRes.status).toBe(403);

    // Public models endpoint leaks zero upstream metadata
    const publicModelsRes = await app.request(
      'http://127.0.0.1/api/models/public',
    );
    expect(publicModelsRes.status).toBe(200);
    const publicModelsText = await publicModelsRes.text();
    expect(publicModelsText).not.toContain('sk-upstream-super-secret-value-9999');
    expect(publicModelsText).not.toContain('secret-upstream-host.internal.example');
    expect(publicModelsText).not.toContain('Secret Internal Upstream Channel');

    // 4c. PricingPage + OAuth + Referral components SSR smoke & estimator math
    const pricingHtml = renderToStaticMarkup(React.createElement(PricingPage));
    expect(pricingHtml).toContain('Coding Agent 日耗省钱估算器');
    expect(pricingHtml).toContain('Coding Lite 月卡');
    expect(pricingHtml).toContain('Coding Pro 月卡');
    expect(pricingHtml).toContain('Coding Max 月卡');
    expect(pricingHtml).toContain('¥59');
    expect(pricingHtml).toContain('¥149');
    expect(pricingHtml).toContain('¥299');
    expect(pricingHtml).toContain('100 积分 = ¥1');

    const est = computeCodingSavingsEstimate(
      {
        dailyTurns: 150,
        activeDaysPerMonth: 24,
        avgInputTokens: 35_000,
        avgOutputTokens: 1200,
        cacheHitRate: 0.85,
        offPeakShare: 0.15,
        cacheReadMultiplier: 0.1,
      },
      {
        modelId: 'claude-sonnet-4',
        displayLabel: 'Sonnet',
        inputCreditsPer1M: 2160,
        outputCreditsPer1M: 10_800,
        cacheReadMultiplier: 0.1,
        deepKvCacheReadMultiplier: 0.02,
        cacheWriteMultiplier: 1.25,
        stickySessionAmortizedWriteRatio: 0.05,
        bpeShieldAdditionalNote: '',
      },
      [
        {
          id: 'plan_coding_pro',
          name: 'Coding Pro 月卡',
          badge: '主力推荐',
          priceCny: 149,
          priceCredits: 14_900,
          priceMicroCny: 149_000_000,
          durationDays: 30,
          quotas: {
            window5hCredits: 1200,
            window5hMicroCny: 12_000_000,
            dailyCredits: 2500,
            dailyMicroCny: 25_000_000,
            monthlyCapCredits: 32_000,
            monthlyCapMicroCny: 320_000_000,
          },
          valueLeverage: '2.15x',
          guardrails: { maxConcurrency: 6, rpmLimit: 60 },
          targetUsers: '',
        },
      ],
    );
    expect(est.directUncachedCny).toBeCloseTo(3188.16, 1);
    expect(est.savingsCny).toBeGreaterThan(2000);

    const oauthButtonsHtml = renderToStaticMarkup(
      React.createElement(OAuthButtons, {
        initialData: {
          providers: [
            {
              id: 'github',
              displayName: 'GitHub',
              buttonLabel: '使用 GitHub 登录',
              shortHint: '按注册年龄分级体验金',
              enabled: true,
              startUrl: '/api/auth/oauth/github/start',
            },
          ],
          securityHandshakeNote: 'PKCE',
          noEmailAutoMergeWarning: {
            badge: '红线',
            title: '请勿邮箱自动合并',
            body: '先登录再手动绑定',
            secondaryCta: '知道了',
          },
        },
      }),
    );
    expect(oauthButtonsHtml).toContain('使用 GitHub 登录');

    const bindingsHtml = renderToStaticMarkup(
      React.createElement(OAuthBindingsCard, {
        onToast: () => {},
        initialData: {
          hasPassword: true,
          canUnbind: true,
          bindings: [],
          providers: [],
        },
      }),
    );
    expect(bindingsHtml).toContain('第三方账号绑定');

    const refCardHtml = renderToStaticMarkup(
      React.createElement(ReferralDashboardCard, {
        onToast: () => {},
        initialData: {
          referralCode: 'FSABCDEF12',
          referrerUserId: null,
          boundAt: null,
          referredUserCount: 2,
          pendingMicroCny: 8_000_000,
          settledMicroCny: 16_000_000,
          reversedMicroCny: 0,
          canceledMicroCny: 0,
          totalEarnedMicroCny: 24_000_000,
          rewards: [],
          invitePath: '/app/overview?ref=FSABCDEF12',
          policy: {
            rewardRateBps: 800,
            epayHoldDays: 7,
            stripeHoldDaysMin: 14,
            stripeHoldDaysMax: 30,
            stripeHoldDaysDefault: 21,
            withdrawable: false,
            excludedSources: ['card_key'],
          },
        },
      }),
    );
    expect(refCardHtml).toContain('FSABCDEF12');
    expect(
      listSchemaMigrations(db.raw).some(
        (m) => m.id === P2A_OAUTH_REFERRAL_MIGRATION_ID,
      ),
    ).toBe(true);
  });

  it('5. migration 0015 is idempotent on both fresh empty DB and upgraded v12 DB', () => {
    // 5a. Fresh DB includes 0015_p2a_oauth_and_referral_rewards
    const dir = createTempDir();
    const freshPath = path.join(dir, 'fresh.db');
    const freshDb = new FlashDatabase(freshPath);
    openDbs.push(freshDb);
    expect(probeP2aOauthReferralMigrationApplied(freshDb.raw)).toBe(true);
    expect(
      listSchemaMigrations(freshDb.raw).some(
        (m) => m.id === P2A_OAUTH_REFERRAL_MIGRATION_ID,
      ),
    ).toBe(true);

    // Running migration function twice is idempotent
    expect(() => migrateP2aOauthAndReferralRewards(freshDb.raw)).not.toThrow();

    // 5b. Simulated pre-0015 v12 DB (drop 0015 tables & remove 0015 migration record, reopen FlashDatabase)
    const v12Path = path.join(dir, 'v12-upgrade.db');
    const prepDb = new FlashDatabase(v12Path);
    prepDb.close();

    const rawSqlite = new DatabaseSync(v12Path);
    rawSqlite.exec(`
      DROP TABLE IF EXISTS user_oauth_identities;
      DROP TABLE IF EXISTS oauth_auth_states;
      DROP TABLE IF EXISTS oauth_welcome_grants;
      DROP TABLE IF EXISTS user_referrals;
      DROP TABLE IF EXISTS referral_rewards;
      DELETE FROM schema_migrations WHERE id = '${P2A_OAUTH_REFERRAL_MIGRATION_ID}';
      PRAGMA user_version = 12;
    `);
    expect(probeP2aOauthReferralMigrationApplied(rawSqlite)).toBe(false);
    rawSqlite.close();

    // Reopening via FlashDatabase must apply 0015 cleanly on top of v12!
    const upgraded = new FlashDatabase(v12Path);
    openDbs.push(upgraded);
    expect(probeP2aOauthReferralMigrationApplied(upgraded.raw)).toBe(true);
    expect(
      listSchemaMigrations(upgraded.raw).some(
        (m) => m.id === P2A_OAUTH_REFERRAL_MIGRATION_ID,
      ),
    ).toBe(true);
    // Reopening a second time remains idempotent
    upgraded.close();
    openDbs.pop();
    const reopened = new FlashDatabase(v12Path);
    openDbs.push(reopened);
    expect(probeP2aOauthReferralMigrationApplied(reopened.raw)).toBe(true);
  });
});
