import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import { FlashRepository, getWalletSpendable } from '../server/db/repositories.js';
import { FlashDatabase, LATEST_SCHEMA_VERSION } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const activeMaintenances: BackgroundMaintenance[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p3-sec-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (activeMaintenances.length > 0) {
    activeMaintenances.pop()!.stop();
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

describe('Phase 3 P1 Security, Restart Resilience, Presets Auth & Migration Clarity', () => {
  it('1. [R2-1 / QA-005] blocks cross-port loopback CSRF origins (e.g. http://127.0.0.1:9999 -> 127.0.0.1:3456) by default', async () => {
    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const app = createApp({ config, db, startedAt: Date.now() });

    const crossPortRes = await app.request('http://127.0.0.1:3456/api/settings', {
      method: 'PATCH',
      headers: {
        host: '127.0.0.1:3456',
        origin: 'http://127.0.0.1:9999',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ stickyTtlSeconds: 999 }),
    });
    expect(crossPortRes.status).toBe(403);
    expect(((await crossPortRes.json()) as { error: string }).error).toBe(
      'csrf_blocked',
    );
  });

  it('2. [R2-2] refuses X-Forwarded-For spoofing from loopback socket when trustProxy=false, and takes rightmost XFF hop when trustProxy=true', async () => {
    const dataDir = createTempDir();
    const config = loadConfig({
      dataDir,
      trustProxy: false,
      envAdminPassword: 'admin-p3-strong-pass',
    });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const app = createApp({ config, db, startedAt: Date.now() });

    const loopbackSocketEnv = {
      incoming: { socket: { remoteAddress: '127.0.0.1' } },
    } as never;

    for (let i = 0; i < 8; i += 1) {
      const r = await app.request(
        'http://127.0.0.1:3456/api/auth/login',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `203.0.113.${i + 1}`,
          },
          body: JSON.stringify({ password: 'wrong-password' }),
        },
        loopbackSocketEnv,
      );
      expect(r.status).toBe(401);
    }

    const ninthRes = await app.request(
      'http://127.0.0.1:3456/api/auth/login',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.250',
        },
        body: JSON.stringify({ password: 'admin-p3-strong-pass' }),
      },
      loopbackSocketEnv,
    );
    expect(ninthRes.status).toBe(429);

    // When trustProxy=true, client-prepended X-Forwarded-For (`spoofed, realClientIp`) uses rightmost proxy-appended IP!
    const trustedConfig = loadConfig({
      dataDir,
      trustProxy: true,
      envAdminPassword: 'admin-p3-strong-pass',
    });
    const trustedApp = createApp({
      config: trustedConfig,
      db,
      startedAt: Date.now(),
    });
    for (let i = 0; i < 8; i += 1) {
      const r = await trustedApp.request(
        'http://127.0.0.1:3456/api/auth/login',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.88`,
          },
          body: JSON.stringify({ password: 'wrong-password' }),
        },
        loopbackSocketEnv,
      );
      expect(r.status).toBe(401);
    }
    const ninthTrusted = await trustedApp.request(
      'http://127.0.0.1:3456/api/auth/login',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.254, 203.0.113.88',
        },
        body: JSON.stringify({ password: 'admin-p3-strong-pass' }),
      },
      loopbackSocketEnv,
    );
    expect(ninthTrusted.status).toBe(429);
  });

  it('3. [R2-3 / QA-006] blocks /setup/:client Host header injection (never embeds attacker domain in FLASH_ORIGIN)', async () => {
    const dataDir = createTempDir();
    const config = loadConfig({
      dataDir,
      port: 3456,
      host: '0.0.0.0',
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const app = createApp({ config, db, startedAt: Date.now() });

    const poisonedRes = await app.request(
      'http://127.0.0.1:3456/setup/claude-code',
      {
        headers: {
          host: 'steal-keys.attacker.example:8443',
          'x-forwarded-proto': 'https',
        },
      },
    );
    const text = await poisonedRes.text();
    expect(text).not.toContain('steal-keys.attacker.example');
    expect(poisonedRes.status).toBe(200);
    expect(text).toContain("export FLASH_ORIGIN='http://127.0.0.1:3456'");

    const pubConfig = loadConfig({
      dataDir,
      publicBaseUrl: 'https://gateway.team.example.com',
    } as Parameters<typeof loadConfig>[0]);
    const pubApp = createApp({ config: pubConfig, db, startedAt: Date.now() });
    const pubRes = await pubApp.request(
      'http://127.0.0.1:3456/setup/opencode',
      {
        headers: { host: 'evil.attacker.example' },
      },
    );
    expect(pubRes.status).toBe(200);
    expect(await pubRes.text()).toContain(
      "export FLASH_ORIGIN='https://gateway.team.example.com'",
    );
  });

  it('4. [R3 / QA-008] closes concurrent redeemLimiter race on /api/me/redeem and /api/me/channel-invites/redeem via checkAndBegin', async () => {
    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const redeem = new RedeemRepository(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      redeem,
      startedAt: Date.now(),
    });

    const wallet = repo.createMember({
      name: 'Redeem Race Wallet',
      totalCostLimitCny: 0,
    });
    const user = await identity.createUser({
      username: 'redeem_racer',
      passwordHash: 'hash',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const { rawToken } = identity.createSession({ userId: user.id });

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        app.request('http://127.0.0.1:3456/api/me/redeem', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3456',
            origin: 'http://127.0.0.1:3456',
            cookie: `flash_studio_session=${rawToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ code: `BAD-GUESS-${idx}` }),
        }),
      ),
    );
    expect(responses.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(
      10,
    );

    const invResponses = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        app.request('http://127.0.0.1:3456/api/me/channel-invites/redeem', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3456',
            origin: 'http://127.0.0.1:3456',
            cookie: `flash_studio_session=${rawToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            code: `CH-BAD0-${String(idx).padStart(4, '0')}`,
          }),
        }),
      ),
    );
    expect(
      invResponses.filter((r) => r.status === 429).length,
    ).toBeGreaterThanOrEqual(10);
  });

  it('5. [R4 / QA-009 / QA-010 / QA-011] injects CSP, X-Content-Type-Options, Referrer-Policy, X-Frame-Options headers, allows authenticated /api/presets, and honors CH- invite grants on team channels', async () => {
    const dataDir = createTempDir();
    const config = loadConfig({
      dataDir,
      envAdminPassword: 'admin-p3-password',
    });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    db.updateSystemSettings({
      merchantOnboarding: 'approval',
      featureFlags: {
        multiHopResale: true,
        merchantSelfService: true,
        fraudArbitration3x: true,
        publicMarket: true,
      },
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const merchantPortal = new MerchantPortalRepository(db, identity);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      merchantPortal,
      startedAt: Date.now(),
    });

    const healthRes = await app.request('http://127.0.0.1:3456/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(healthRes.headers.get('referrer-policy')).toBe(
      'strict-origin-when-cross-origin',
    );
    expect(healthRes.headers.get('x-frame-options')).toBe('DENY');
    const csp = healthRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");

    const unauthPresets = await app.request('http://127.0.0.1:3456/api/presets');
    expect(unauthPresets.status).toBe(401);

    const wBuyer = repo.createMember({
      name: 'Presets & Team Invite Buyer',
      totalCostLimitCny: 20,
    });
    const mUser = await identity.createUser({
      username: 'merchant_presets_reader',
      passwordHash: 'hash',
      role: 'user',
      walletMemberId: wBuyer.id,
    });
    const { rawToken } = identity.createSession({ userId: mUser.id });
    const userPresets = await app.request('http://127.0.0.1:3456/api/presets', {
      headers: { cookie: `flash_studio_session=${rawToken}` },
    });
    expect(userPresets.status).toBe(200);

    // QA-011: Redeeming a CH- invite minted on a `visibility: 'team'` channel grants real model access!
    const sellerUser = await identity.createUser({
      username: 'team_inv_seller',
      passwordHash: 'hash',
      role: 'user',
    });
    const sellerMch = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Team Inv Shop',
      requiredDepositCny: 0,
    });
    const teamCh = repo.createChannel({
      name: 'Team With Invite Ch',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-team',
      upstreamModel: 'team-exclusive-model',
      modelPatterns: ['team-exclusive-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: sellerMch.id,
      visibility: 'team',
    });
    const [inv] = merchantPortal.createChannelInvites(teamCh.id, sellerMch.id, {
      count: 1,
      maxUses: 3,
    });
    const buyerApiKey = repo.createApiKey({
      name: 'buyer-team-inv-key',
      memberId: wBuyer.id,
      ownerUserId: mUser.id,
    }).plaintextKey;

    const redeemRes = await app.request(
      'http://127.0.0.1:3456/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: 'http://127.0.0.1:3456',
          cookie: `flash_studio_session=${rawToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ code: inv!.code }),
      },
    );
    expect(redeemRes.status).toBe(200);

    const modelsRes = await app.request('http://127.0.0.1:3456/v1/models', {
      headers: { authorization: `Bearer ${buyerApiKey}` },
    });
    const modelsJson = (await modelsRes.json()) as {
      data: Array<{ id: string }>;
    };
    expect(modelsJson.data.map((m) => m.id)).toContain('team-exclusive-model');
  });

  it('6. [M6] persists and rehydrates in-flight cost & probe reservations across crash/restart, and runs settleDueHolds immediately at startup', async () => {
    const dataDir = createTempDir();
    const dbPath = path.join(dataDir, 'restart-resilience.db');
    const db1 = new FlashDatabase(dbPath);
    openDbs.push(db1);
    expect(db1.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const repo1 = new FlashRepository(db1, 'secret-1234567890abcdef');
    const identity1 = new IdentityRepository(db1);
    const runtime1 = new RuntimeState(db1);
    const settlement1 = new SettlementService(db1, repo1, identity1, runtime1);
    void settlement1;

    const wallet = repo1.createMember({
      name: 'Crash Safe Wallet',
      totalCostLimitCny: 25,
      enforceTotalCostLimit: true,
    });
    const key = repo1.createApiKey({
      name: 'crash-key',
      memberId: wallet.id,
      totalCostLimitCny: 25,
      enforceTotalCostLimit: true,
    });
    const resId = runtime1.reservePendingCost(key.record.id, wallet.id, 12.5);
    expect(resId).toBeTruthy();

    const sellerWallet = repo1.createMember({
      name: 'Overdue Hold Seller Wallet',
      totalCostLimitCny: 10,
    });
    const now = Date.now();
    const sellerUser = await identity1.createUser({
      username: 'p3_seller',
      passwordHash: 'h',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = identity1.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Overdue T+7 Shop',
      settlementDelayDays: 7,
      requiredDepositCny: 0,
    });
    const ch = repo1.createChannel({
      name: 'Overdue Ch',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk',
      upstreamModel: 'm',
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
    });
    repo1.insertRequestLog({
      apiKeyId: key.record.id,
      channelId: ch.id,
      requestModel: 'm',
      upstreamModel: 'm',
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      costCny: 4,
      errorSummary: '',
      attemptTrace: [],
    });
    // Backdate settlement_holds.matures_at so it matured while the process was offline
    db1.raw
      .prepare('UPDATE settlement_holds SET matures_at = ?')
      .run(now - 60_000);

    const shopper1 = new MysteryShopperEngine(db1, repo1);
    const releaseProbe = (
      shopper1 as unknown as {
        reserveInFlightProbeBudget: (
          probeId: string,
          channelId: string,
          costCny: number,
        ) => () => void;
      }
    ).reserveInFlightProbeBudget('probe_crash_1', ch.id, 3.5);
    void releaseProbe;

    // Simulate abrupt process crash (close DB without releasing runtime1 or shopper1!)
    db1.close();
    openDbs.pop();

    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    const repo2 = new FlashRepository(db2, 'secret-1234567890abcdef');
    const runtime2 = new RuntimeState(db2);
    const shopper2 = new MysteryShopperEngine(db2, repo2);

    expect(runtime2.getMemberPendingCost(wallet.id)).toBe(12.5);
    expect(runtime2.getKeyPendingCost(key.record.id)).toBe(12.5);
    expect(
      (
        shopper2 as unknown as { getInFlightProbeReserveCny: () => number }
      ).getInFlightProbeReserveCny(),
    ).toBe(3.5);

    runtime2.releasePendingCost(resId);
    expect(runtime2.getMemberPendingCost(wallet.id)).toBe(0);

    const maint = new BackgroundMaintenance(db2, repo2, runtime2);
    activeMaintenances.push(maint);
    maint.start();

    const sellerAfterStartup = repo2.getMemberById(sellerWallet.id)!;
    expect(sellerAfterStartup.earnedCny).toBeGreaterThan(0);
    expect(getWalletSpendable(sellerAfterStartup)!).toBeGreaterThan(10);
  });
});
