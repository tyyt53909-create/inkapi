import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const openDbs: FlashDatabase[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v012-m1-'));
  tempDirs.push(dir);
  return dir;
}

function getTableSet(raw: DatabaseSync): Set<string> {
  const rows = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getColumnSet(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function getIndexSet(raw: DatabaseSync): Set<string> {
  const rows = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface TestEnv {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  portal: MerchantPortalRepository;
  app: ReturnType<typeof createApp>;
  adminCookie: string;
  createLoggedInUser: (
    username: string,
    opts?: {
      password?: string;
      initialBalanceCny?: number;
      role?: 'user' | 'operator';
    },
  ) => Promise<{
    userId: string;
    username: string;
    walletId: string;
    cookie: string;
  }>;
}

async function setupEnv(opts?: {
  allowPrivateUpstreamForMerchants?: boolean;
}): Promise<TestEnv> {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'v012-m1.db');
  const config = loadConfig({
    dataDir: dir,
    dbPath,
    secret: 'test-secret-v012-m1-0123456789abcdef',
    envAdminPassword: 'admin-password-123',
    allowInProcessLoopback: true,
    allowPrivateUpstreamForMerchants:
      opts?.allowPrivateUpstreamForMerchants ?? false,
  });
  const db = new FlashDatabase(dbPath);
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
  const portal = new MerchantPortalRepository(db, identity);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    merchantPortal: portal,
    startedAt: Date.now(),
  });

  // Login as operator admin
  const loginRes = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'admin-password-123',
    }),
  });
  expect(loginRes.status).toBe(200);
  const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

  const createLoggedInUser: TestEnv['createLoggedInUser'] = async (
    username,
    uOpts,
  ) => {
    const password = uOpts?.password ?? 'user-pass-123';
    const user = await identity.createUser({
      username,
      displayName: `${username}-disp`,
      password,
      role: uOpts?.role ?? 'user',
    });
    const ensured = identity.ensureUserWallet(user.id);
    if (uOpts?.initialBalanceCny && uOpts.initialBalanceCny > 0) {
      repo.adjustMemberUsage(ensured.walletMemberId, {
        addTotalLimitCny: uOpts.initialBalanceCny,
        note: 'test seed funds',
      });
    }
    repo.invalidateCaches();
    const res = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
    return {
      userId: user.id,
      username,
      walletId: ensured.walletMemberId,
      cookie,
    };
  };

  return { db, repo, identity, portal, app, adminCookie, createLoggedInUser };
}

function authHeaders(cookie: string, extra?: Record<string, string>) {
  return {
    cookie,
    'content-type': 'application/json',
    ...extra,
  };
}

describe('v0.12.0 M1: Schema v5, Merchant Onboarding, Portal APIs, Cross-Merchant Isolation & Governance', () => {
  it('1. migrates idempotently from v4 -> v5 preserving existing channels, merchants, holds, and logs', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'v4-to-v5.db');

    // Create a clean DB and seed a v4-like state, then roll back user_version to 4
    // after dropping v5 tables to simulate a live v0.11.0 database upgrading to v5.
    const dbInit = new FlashDatabase(dbPath);
    const repoInit = new FlashRepository(dbInit, 'secret-v4-migration-0123456789');
    const identityInit = new IdentityRepository(dbInit);

    const legacyMerchant = identityInit.createMerchant({
      ownerUserId: dbInit.raw
        .prepare("SELECT id FROM users WHERE username = 'admin'")
        .get()!['id'] as string,
      name: 'Legacy v4 Merchant',
      requiredDepositCny: 20,
    });
    const legacyChannel = repoInit.createChannel({
      name: 'Legacy v4 Channel',
      providerPreset: 'custom',
      baseUrl: 'https://legacy-v4.example.com',
      apiKey: 'sk-legacy-v4-secret-9999',
      protocols: ['openai-chat'],
      ownerMerchantId: legacyMerchant.id,
      visibility: 'private',
      sourceType: 'official_payg',
    });
    const logId = repoInit.insertRequestLog({
      apiKeyId: null,
      channelId: legacyChannel.id,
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
      durationMs: 350,
      inputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 200,
    });
    dbInit.close();

    // Simulate a live v4 database before v5 tables existed
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS merchant_applications;
      DROP TABLE IF EXISTS channel_team_grants;
      DROP TABLE IF EXISTS channel_invites;
      DROP TABLE IF EXISTS channel_invite_grants;
      PRAGMA user_version = 4;
    `);
    raw.close();

    // Re-open with FlashDatabase -> upgrades v4 -> v5
    const dbUpgraded = new FlashDatabase(dbPath);
    openDbs.push(dbUpgraded);

    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    expect(dbUpgraded.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const tables = getTableSet(dbUpgraded.raw);
    for (const tbl of [
      'merchant_applications',
      'channel_team_grants',
      'channel_invites',
      'channel_invite_grants',
    ]) {
      expect(tables.has(tbl)).toBe(true);
    }

    const indexes = getIndexSet(dbUpgraded.raw);
    for (const idx of [
      'idx_merchant_apps_status_created',
      'idx_merchant_apps_user',
      'idx_channel_team_grants_channel',
      'idx_channel_team_grants_target',
      'idx_channel_invites_channel',
      'idx_channel_invite_grants_user',
      'idx_channel_invite_grants_wallet',
      'idx_channel_invite_grants_channel',
      'idx_channels_upstream',
      'idx_channels_owner_merchant',
    ]) {
      expect(indexes.has(idx)).toBe(true);
    }

    const chCols = getColumnSet(dbUpgraded.raw, 'channels');
    expect(chCols.has('allow_resale')).toBe(true);
    expect(chCols.has('upstream_channel_id')).toBe(true);
    expect(chCols.has('risk_acknowledged_at')).toBe(true);

    const logCols = getColumnSet(dbUpgraded.raw, 'request_logs');
    expect(logCols.has('served_channel_id')).toBe(true);
    expect(logCols.has('underlying_merchant_id')).toBe(true);
    expect(logCols.has('billing_hops_json')).toBe(true);

    // Existing data intact
    const repoAfter = new FlashRepository(
      dbUpgraded,
      'secret-v4-migration-0123456789',
    );
    const chAfter = repoAfter.getChannelById(legacyChannel.id);
    expect(chAfter).toBeDefined();
    expect(chAfter!.name).toBe('Legacy v4 Channel');
    expect(chAfter!.allowResale).toBe(true);
    expect(chAfter!.upstreamChannelId).toBeNull();
    expect(chAfter!.apiKey).toBe('sk-legacy-v4-secret-9999');

    const logRow = dbUpgraded.raw
      .prepare('SELECT id, billing_hops_json FROM request_logs WHERE id = ?')
      .get(logId) as { id: string; billing_hops_json: string } | undefined;
    expect(logRow?.id).toBe(logId);

    // Default merchantOnboarding is 'closed' (Friends-Alpha default)
    expect(dbUpgraded.getSystemSettings().merchantOnboarding).toBe('closed');

    // Re-running migration from user_version = 4 is completely idempotent
    dbUpgraded.raw.exec('PRAGMA user_version = 4;');
    dbUpgraded.close();
    const dbAgain = new FlashDatabase(dbPath);
    openDbs.push(dbAgain);
    expect(dbAgain.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(
      new FlashRepository(
        dbAgain,
        'secret-v4-migration-0123456789',
      ).getChannelById(legacyChannel.id)?.name,
    ).toBe('Legacy v4 Channel');
  });

  it('2. supports merchant onboarding in both approval and open modes with subscription risk-ack enforcement', async () => {
    const env = await setupEnv();
    const alice = await env.createLoggedInUser('alice');
    const bob = await env.createLoggedInUser('bob');

    // Auth status & /api/me expose default merchantOnboarding: 'approval'
    const authStatusRes = await env.app.request(
      'http://127.0.0.1/api/auth/status',
      { headers: { cookie: alice.cookie } },
    );
    expect(authStatusRes.status).toBe(200);
    const authStatus = (await authStatusRes.json()) as {
      merchantOnboarding: string;
    };
    expect(authStatus.merchantOnboarding).toBe('approval');

    // Non-merchant user cannot access /api/merchant/overview
    const noMerchantRes = await env.app.request(
      'http://127.0.0.1/api/merchant/overview',
      { headers: { cookie: alice.cookie } },
    );
    expect(noMerchantRes.status).toBe(403);
    expect(((await noMerchantRes.json()) as { error: string }).error).toBe(
      'merchant_required',
    );

    // Subscription relay planned source without riskAcknowledged -> 400
    const missingRiskRes = await env.app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({
          proposedName: 'Alice AI Shop',
          intro: 'Offering subscription relay',
          plannedSourceTypes: ['subscription_relay'],
          riskAcknowledged: false,
        }),
      },
    );
    expect(missingRiskRes.status).toBe(400);
    expect(((await missingRiskRes.json()) as { error: string }).error).toBe(
      'risk_acknowledgement_required',
    );

    // Submit valid application in 'approval' mode -> 201 pending
    const applyRes = await env.app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({
          proposedName: 'Alice AI Shop',
          intro: 'High quality official + sub nodes',
          plannedSourceTypes: ['official_payg', 'subscription_relay'],
          riskAcknowledged: true,
        }),
      },
    );
    expect(applyRes.status).toBe(201);
    const applyBody = (await applyRes.json()) as {
      application: { id: string; status: string; riskAcknowledged: boolean };
      merchant: unknown;
      autoApproved: boolean;
    };
    expect(applyBody.autoApproved).toBe(false);
    expect(applyBody.merchant).toBeNull();
    expect(applyBody.application.status).toBe('pending');
    expect(applyBody.application.riskAcknowledged).toBe(true);

    // Duplicate pending application -> 409
    const dupApplyRes = await env.app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({ proposedName: 'Alice Shop 2' }),
      },
    );
    expect(dupApplyRes.status).toBe(409);

    // Non-operator cannot view operator applications queue
    const nonOpApps = await env.app.request(
      'http://127.0.0.1/api/merchant-applications',
      { headers: { cookie: alice.cookie } },
    );
    expect(nonOpApps.status).toBe(403);

    // Operator lists pending applications
    const listAppsRes = await env.app.request(
      'http://127.0.0.1/api/merchant-applications?status=pending',
      { headers: { cookie: env.adminCookie } },
    );
    expect(listAppsRes.status).toBe(200);
    const listApps = (await listAppsRes.json()) as {
      items: Array<{
        id: string;
        applicantUsername?: string;
        reviewedByUsername?: string | null;
      }>;
      pendingCount: number;
    };
    expect(listApps.pendingCount).toBe(1);
    expect(listApps.items[0]!.id).toBe(applyBody.application.id);
    expect(listApps.items[0]!.applicantUsername).toBe('alice');
    expect(listApps.items[0]!.reviewedByUsername).toBeNull();

    // Operator rejects Alice's first application
    const rejectRes = await env.app.request(
      `http://127.0.0.1/api/merchant-applications/${applyBody.application.id}/reject`,
      {
        method: 'POST',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({ reviewNote: '请补充算力来源说明' }),
      },
    );
    expect(rejectRes.status).toBe(200);
    const rejectBody = (await rejectRes.json()) as {
      ok: boolean;
      application: { status: string; reviewNote: string };
    };
    expect(rejectBody.ok).toBe(true);
    expect(rejectBody.application.status).toBe('rejected');
    expect(rejectBody.application.reviewNote).toBe('请补充算力来源说明');

    // Alice re-applies and operator approves with custom commissionRate & requiredDepositCny
    const reapplyRes = await env.app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({
          proposedName: 'Alice Verified Studio',
          intro: 'Direct DeepSeek official enterprise account',
          plannedSourceTypes: ['official_payg'],
        }),
      },
    );
    expect(reapplyRes.status).toBe(201);
    const appId2 = (
      (await reapplyRes.json()) as { application: { id: string } }
    ).application.id;

    const approveRes = await env.app.request(
      `http://127.0.0.1/api/merchant-applications/${appId2}/approve`,
      {
        method: 'POST',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({
          commissionRate: 0.08,
          requiredDepositCny: 25,
          reviewNote: '欢迎入驻',
        }),
      },
    );
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as {
      ok: boolean;
      application: {
        status: string;
        createdMerchantId: string;
        applicantUsername?: string;
        reviewedByUsername?: string | null;
      };
      merchant: {
        id: string;
        name: string;
        commissionRate: number;
        requiredDepositCny: number;
      };
    };
    expect(approveBody.ok).toBe(true);
    expect(approveBody.application.status).toBe('approved');
    expect(approveBody.application.applicantUsername).toBe('alice');
    expect(approveBody.application.reviewedByUsername).toBe('admin');
    expect(approveBody.merchant.name).toBe('Alice Verified Studio');
    expect(approveBody.merchant.commissionRate).toBe(0.08);
    expect(approveBody.merchant.requiredDepositCny).toBe(25);
    expect(approveBody.application.createdMerchantId).toBe(
      approveBody.merchant.id,
    );

    // /api/me now includes Alice's merchant and approved application
    const meRes = await env.app.request('http://127.0.0.1/api/me', {
      headers: { cookie: alice.cookie },
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as {
      merchantOnboarding: string;
      merchants: Array<{ id: string; name: string }>;
      merchantApplication: { id: string; status: string };
    };
    expect(meBody.merchantOnboarding).toBe('approval');
    expect(meBody.merchants.some((m) => m.id === approveBody.merchant.id)).toBe(
      true,
    );
    expect(meBody.merchantApplication.status).toBe('approved');

    // Switch merchantOnboarding to 'open' via PUT /api/settings (also verifies PUT + export/import)
    const putSettingsRes = await env.app.request(
      'http://127.0.0.1/api/settings',
      {
        method: 'PUT',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({ merchantOnboarding: 'open' }),
      },
    );
    expect(putSettingsRes.status).toBe(200);
    expect(
      (
        (await putSettingsRes.json()) as {
          settings: { merchantOnboarding: string };
        }
      ).settings.merchantOnboarding,
    ).toBe('open');

    // Export reflects merchantOnboarding: 'open'
    const expRes = await env.app.request(
      'http://127.0.0.1/api/settings/export',
      { headers: { cookie: env.adminCookie } },
    );
    expect(expRes.status).toBe(200);
    const expBody = (await expRes.json()) as {
      settings: { merchantOnboarding: string };
    };
    expect(expBody.settings.merchantOnboarding).toBe('open');

    // Bob applies in 'open' mode -> instant auto-approval + merchant created
    const bobApplyRes = await env.app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(bob.cookie),
        body: JSON.stringify({
          proposedName: 'Bob Instant GPU',
          intro: 'Self-hosted vLLM cluster',
          plannedSourceTypes: ['self_hosted'],
        }),
      },
    );
    expect(bobApplyRes.status).toBe(201);
    const bobBody = (await bobApplyRes.json()) as {
      autoApproved: boolean;
      application: { status: string; createdMerchantId: string };
      merchant: { id: string; name: string };
    };
    expect(bobBody.autoApproved).toBe(true);
    expect(bobBody.application.status).toBe('approved');
    expect(bobBody.merchant.name).toBe('Bob Instant GPU');

    // Bob can immediately open /api/merchant/overview
    const bobOverviewRes = await env.app.request(
      'http://127.0.0.1/api/merchant/overview',
      { headers: { cookie: bob.cookie } },
    );
    expect(bobOverviewRes.status).toBe(200);
    const bobOverview = (await bobOverviewRes.json()) as {
      merchant: { id: string };
      settlement: { withdrawalEnabled: boolean };
    };
    expect(bobOverview.merchant.id).toBe(bobBody.merchant.id);
    expect(bobOverview.settlement.withdrawalEnabled).toBe(false);
  });

  it('3. enforces strict cross-merchant isolation, key/credential secrecy, and buyer privacy masking across ALL /api/merchant/* endpoints', async () => {
    const env = await setupEnv();
    const alice = await env.createLoggedInUser('alice_iso', {
      initialBalanceCny: 200,
    });
    const bob = await env.createLoggedInUser('bob_iso', {
      initialBalanceCny: 200,
    });
    const buyer = await env.createLoggedInUser('carol_buyer', {
      initialBalanceCny: 100,
    });

    const mAlice = env.identity.createMerchant({
      ownerUserId: alice.userId,
      name: 'Merchant A',
      requiredDepositCny: 0,
    });
    const mBob = env.identity.createMerchant({
      ownerUserId: bob.userId,
      name: 'Merchant B',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    // Merchant B creates a direct channel with secret API key
    const chBRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(bob.cookie),
        body: JSON.stringify({
          name: 'Bob Secret Upstream',
          providerPreset: 'custom',
          baseUrl: 'https://bob-upstream.example.com',
          apiKey: 'sk-bob-super-secret-key-9876543210',
          protocols: ['openai-chat'],
          visibility: 'public',
          sourceType: 'official_payg',
          allowResale: true,
        }),
      },
    );
    expect(chBRes.status).toBe(201);
    const chB = (
      (await chBRes.json()) as {
        channel: { id: string; apiKeyMasked: string; hasApiKey: boolean };
      }
    ).channel;
    // Own channel never exposes full API key
    expect(chB.hasApiKey).toBe(true);
    expect(chB.apiKeyMasked).not.toContain('9876543210');
    expect(JSON.stringify(chB)).not.toContain(
      'sk-bob-super-secret-key-9876543210',
    );

    // Merchant B adds a team grant and an invite on chB
    const grantBRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chB.id}/team-grants`,
      {
        method: 'POST',
        headers: authHeaders(bob.cookie),
        body: JSON.stringify({ targetIdentifier: buyer.username }),
      },
    );
    expect(grantBRes.status).toBe(201);
    const grantB = (
      (await grantBRes.json()) as {
        grant: { id: string; targetMasked: string };
      }
    ).grant;
    // Target is masked and never leaks raw username or raw full userId
    expect(grantB.targetMasked).not.toBe(buyer.username);
    expect(grantB.targetMasked).not.toContain(buyer.userId);
    expect(grantB.targetMasked).toContain('***');

    const invBRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chB.id}/invites`,
      {
        method: 'POST',
        headers: authHeaders(bob.cookie),
        body: JSON.stringify({ count: 1, maxUses: 5 }),
      },
    );
    expect(invBRes.status).toBe(201);
    const invB = (
      (await invBRes.json()) as { invites: Array<{ id: string; code: string }> }
    ).invites[0]!;
    expect(invB.code).toMatch(/^CH-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);

    // Seed a verification probe & a complaint on Merchant B's channel
    const now = Date.now();
    env.db.raw
      .prepare(
        `INSERT INTO verification_probes (
          id, created_at, channel_id, merchant_id, trigger_type, suite_mask,
          target_model, verdict, score, input_tokens, output_tokens, probe_cost_cny, evidence_json
        ) VALUES ('prb_bob_1', ?, ?, ?, 'manual', 'P1', 'deepseek-v4.1-flash', 'pass', 95, 10, 10, 0.001, '{}')`,
      )
      .run(now, chB.id, mBob.id);

    env.db.raw
      .prepare(
        `INSERT INTO complaints (
          id, created_at, request_id, complainant_user_id, complainant_wallet_id,
          merchant_id, channel_id, reason_code, user_evidence, request_snapshot_json, status
        ) VALUES ('cmp_bob_1', ?, 'req_bob_1', ?, ?, ?, ?, 'garbled_or_truncated', 'test evidence', '{}', 'open')`,
      )
      .run(now, buyer.userId, buyer.walletId, mBob.id, chB.id);

    // Merchant A creates a resale channel on top of chB
    const resaleARes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({
          name: 'Alice Resale of Bob',
          upstreamChannelId: chB.id,
          merchantMultiplier: 1.25,
          visibility: 'public',
        }),
      },
    );
    expect(resaleARes.status).toBe(201);
    const resaleA = (
      (await resaleARes.json()) as {
        channel: {
          id: string;
          isResale: boolean;
          baseUrl: string;
          hasApiKey: boolean;
          apiKeyMasked: string;
        };
      }
    ).channel;
    expect(resaleA.isResale).toBe(true);
    expect(resaleA.baseUrl).toBe('');
    expect(resaleA.hasApiKey).toBe(false);
    expect(resaleA.apiKeyMasked).toBe('');
    expect(JSON.stringify(resaleA)).not.toContain('bob-upstream.example.com');
    expect(JSON.stringify(resaleA)).not.toContain('sk-bob');

    // === Cross-merchant isolation checks: Merchant A attacking Merchant B ===

    // 1. Passing ?merchantId=<mBob.id> or x-merchant-id header -> 403
    for (const url of [
      `http://127.0.0.1/api/merchant/overview?merchantId=${mBob.id}`,
      `http://127.0.0.1/api/merchant/channels?merchantId=${mBob.id}`,
      `http://127.0.0.1/api/merchant/resale-catalog?merchantId=${mBob.id}`,
      `http://127.0.0.1/api/merchant/probes?merchantId=${mBob.id}`,
      `http://127.0.0.1/api/merchant/complaints?merchantId=${mBob.id}`,
    ]) {
      const res = await env.app.request(url, {
        headers: { cookie: alice.cookie },
      });
      expect(res.status).toBe(403);
    }

    const headerSpoofRes = await env.app.request(
      'http://127.0.0.1/api/merchant/overview',
      {
        headers: { cookie: alice.cookie, 'x-merchant-id': mBob.id },
      },
    );
    expect(headerSpoofRes.status).toBe(403);

    // 2. GET /api/merchant/channels only lists Alice's channels (never Bob's)
    const aliceChListRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      { headers: { cookie: alice.cookie } },
    );
    expect(aliceChListRes.status).toBe(200);
    const aliceChList = (
      (await aliceChListRes.json()) as { channels: Array<{ id: string }> }
    ).channels;
    expect(aliceChList.map((c) => c.id)).toEqual([resaleA.id]);

    // 3. PATCH / DELETE / test / unquarantine on Bob's channel -> 404
    const patchB = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chB.id}`,
      {
        method: 'PATCH',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({ name: 'Hacked Name' }),
      },
    );
    expect(patchB.status).toBe(404);

    const deleteB = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chB.id}`,
      {
        method: 'DELETE',
        headers: authHeaders(alice.cookie),
      },
    );
    expect(deleteB.status).toBe(404);

    const testB = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chB.id}/test`,
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({}),
      },
    );
    expect(testB.status).toBe(404);

    const unqB = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chB.id}/unquarantine`,
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({ runTest: false }),
      },
    );
    expect(unqB.status).toBe(404);

    // 4. probe-models & detect-engine with Bob's channelId -> 404
    const probeB = await env.app.request(
      'http://127.0.0.1/api/merchant/channels/probe-models',
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({
          channelId: chB.id,
          baseUrl: 'https://bob-upstream.example.com',
        }),
      },
    );
    expect(probeB.status).toBe(404);

    const detectB = await env.app.request(
      'http://127.0.0.1/api/merchant/channels/detect-engine',
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({
          channelId: chB.id,
          baseUrl: 'https://bob-upstream.example.com',
        }),
      },
    );
    expect(detectB.status).toBe(404);

    // 5. Team grants & invites endpoints on Bob's channel -> 404
    expect(
      (
        await env.app.request(
          `http://127.0.0.1/api/merchant/channels/${chB.id}/access`,
          { headers: { cookie: alice.cookie } },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await env.app.request(
          `http://127.0.0.1/api/merchant/channels/${chB.id}/team-grants`,
          {
            method: 'POST',
            headers: authHeaders(alice.cookie),
            body: JSON.stringify({ targetIdentifier: alice.username }),
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await env.app.request(
          `http://127.0.0.1/api/merchant/channels/${chB.id}/team-grants/${grantB.id}`,
          { method: 'DELETE', headers: authHeaders(alice.cookie) },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await env.app.request(
          `http://127.0.0.1/api/merchant/channels/${chB.id}/invites`,
          {
            method: 'POST',
            headers: authHeaders(alice.cookie),
            body: JSON.stringify({ count: 1 }),
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await env.app.request(
          `http://127.0.0.1/api/merchant/channels/${chB.id}/invites/${invB.id}`,
          {
            method: 'PATCH',
            headers: authHeaders(alice.cookie),
            body: JSON.stringify({ enabled: false }),
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await env.app.request(
          `http://127.0.0.1/api/merchant/channels/${chB.id}/invites/${invB.id}`,
          { method: 'DELETE', headers: authHeaders(alice.cookie) },
        )
      ).status,
    ).toBe(404);

    // 6. Probes & complaints strictly scoped to own merchant
    const aliceProbesRes = await env.app.request(
      'http://127.0.0.1/api/merchant/probes',
      { headers: { cookie: alice.cookie } },
    );
    expect(aliceProbesRes.status).toBe(200);
    expect(
      ((await aliceProbesRes.json()) as { items: unknown[] }).items,
    ).toHaveLength(0);

    const aliceProbeFilterB = await env.app.request(
      `http://127.0.0.1/api/merchant/probes?channelId=${chB.id}`,
      { headers: { cookie: alice.cookie } },
    );
    expect(aliceProbeFilterB.status).toBe(404);

    const aliceCompRes = await env.app.request(
      'http://127.0.0.1/api/merchant/complaints',
      { headers: { cookie: alice.cookie } },
    );
    expect(aliceCompRes.status).toBe(200);
    expect(
      ((await aliceCompRes.json()) as { items: unknown[] }).items,
    ).toHaveLength(0);

    // 7. Bob's own complaints mask buyer identity (NEVER expose raw userId/username/walletId)
    const bobCompRes = await env.app.request(
      'http://127.0.0.1/api/merchant/complaints',
      { headers: { cookie: bob.cookie } },
    );
    expect(bobCompRes.status).toBe(200);
    const bobCompBody = (await bobCompRes.json()) as {
      items: Array<Record<string, unknown>>;
    };
    expect(bobCompBody.items).toHaveLength(1);
    const comp = bobCompBody.items[0]!;
    expect(String(comp.complainantMasked)).toMatch(/^usr_[0-9a-f]{4}…$/);
    expect(comp.complainantUserId).toBeUndefined();
    expect(comp.complainantUsername).toBeUndefined();
    expect(comp.complainantWalletId).toBeUndefined();
    const rawJson = JSON.stringify(comp);
    expect(rawJson).not.toContain(buyer.userId);
    expect(rawJson).not.toContain(buyer.username);
    expect(rawJson).not.toContain(buyer.walletId);

    // 8. Deleting chB cascades channel_team_grants, channel_invites, channel_invite_grants
    const delOwnB = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chB.id}`,
      { method: 'DELETE', headers: authHeaders(bob.cookie) },
    );
    expect(delOwnB.status).toBe(200);
    expect(
      env.db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM channel_team_grants WHERE channel_id = ?')
        .get(chB.id)!['cnt'],
    ).toBe(0);
    expect(
      env.db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM channel_invites WHERE channel_id = ?')
        .get(chB.id)!['cnt'],
    ).toBe(0);
  });

  it('4. blocks non-operator merchant SSRF to loopback, RFC1918, cloud metadata & IPv6 loopback, and enforces subscription risk ack', async () => {
    const env = await setupEnv({ allowPrivateUpstreamForMerchants: false });
    const mUser = await env.createLoggedInUser('ssrf_merchant');
    env.identity.createMerchant({
      ownerUserId: mUser.userId,
      name: 'SSRF Test Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const forbiddenUrls = [
      'http://127.0.0.1:8000',
      'http://localhost:11434',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.12:8080',
      'http://192.168.1.50:8000',
      'http://[::1]:8000',
    ];

    for (const badUrl of forbiddenUrls) {
      const createRes = await env.app.request(
        'http://127.0.0.1/api/merchant/channels',
        {
          method: 'POST',
          headers: authHeaders(mUser.cookie),
          body: JSON.stringify({
            name: 'Bad SSRF Node',
            baseUrl: badUrl,
            protocols: ['openai-chat'],
            sourceType: 'official_payg',
          }),
        },
      );
      expect(createRes.status).toBe(400);

      const detectRes = await env.app.request(
        'http://127.0.0.1/api/merchant/channels/detect-engine',
        {
          method: 'POST',
          headers: authHeaders(mUser.cookie),
          body: JSON.stringify({ baseUrl: badUrl }),
        },
      );
      expect(detectRes.status).toBe(400);

      const probeRes = await env.app.request(
        'http://127.0.0.1/api/merchant/channels/probe-models',
        {
          method: 'POST',
          headers: authHeaders(mUser.cookie),
          body: JSON.stringify({ baseUrl: badUrl }),
        },
      );
      expect(probeRes.status).toBe(400);
    }

    // Subscription relay channel requires riskAcknowledged: true
    const subNoAck = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(mUser.cookie),
        body: JSON.stringify({
          name: 'Sub Without Ack',
          baseUrl: 'https://relay.example.com',
          protocols: ['openai-chat'],
          sourceType: 'subscription_relay',
          visibility: 'private',
        }),
      },
    );
    expect(subNoAck.status).toBe(400);
    expect(((await subNoAck.json()) as { error: string }).error).toBe(
      'risk_acknowledgement_required',
    );

    const subWithAck = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(mUser.cookie),
        body: JSON.stringify({
          name: 'Sub With Ack',
          baseUrl: 'https://relay.example.com',
          protocols: ['openai-chat'],
          sourceType: 'subscription_relay',
          visibility: 'private',
          riskAcknowledged: true,
        }),
      },
    );
    expect(subWithAck.status).toBe(201);
    const createdSub = (
      (await subWithAck.json()) as {
        channel: { riskAcknowledgedAt: number | null };
      }
    ).channel;
    expect(typeof createdSub.riskAcknowledgedAt).toBe('number');
    expect(createdSub.riskAcknowledgedAt!).toBeGreaterThan(0);
  });

  it('5. enforces resale creation rules (multiplier>=1, no self-resale, allowResale, max depth 3, no cycle, private/team/invite visibility) & 3-hop zero-sum billing snapshot', async () => {
    const env = await setupEnv();
    const uA = await env.createLoggedInUser('resale_a', {
      initialBalanceCny: 200,
    });
    const uB = await env.createLoggedInUser('resale_b', {
      initialBalanceCny: 200,
    });
    const uC = await env.createLoggedInUser('resale_c', {
      initialBalanceCny: 200,
    });
    const uD = await env.createLoggedInUser('resale_d', {
      initialBalanceCny: 200,
    });
    const buyer = await env.createLoggedInUser('resale_buyer', {
      initialBalanceCny: 500,
    });

    const mA = env.identity.createMerchant({
      ownerUserId: uA.userId,
      name: 'Root Supplier A',
      requiredDepositCny: 0,
      commissionRate: 0.1,
      settlementDelayDays: 7,
    });
    const mB = env.identity.createMerchant({
      ownerUserId: uB.userId,
      name: 'Reseller B',
      requiredDepositCny: 0,
      commissionRate: 0.1,
      settlementDelayDays: 7,
    });
    const mC = env.identity.createMerchant({
      ownerUserId: uC.userId,
      name: 'Reseller C',
      requiredDepositCny: 0,
      commissionRate: 0.1,
      settlementDelayDays: 0,
    });
    const mD = env.identity.createMerchant({
      ownerUserId: uD.userId,
      name: 'Reseller D',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    // Merchant A creates: public root, non-resalable root, private root, team root, invite root
    const makeRoot = async (
      name: string,
      extra: Record<string, unknown> = {},
    ) => {
      const res = await env.app.request(
        'http://127.0.0.1/api/merchant/channels',
        {
          method: 'POST',
          headers: authHeaders(uA.cookie),
          body: JSON.stringify({
            name,
            baseUrl: 'https://root-a.example.com',
            apiKey: 'sk-root-a-secret',
            protocols: ['openai-chat'],
            sourceType: 'official_payg',
            visibility: 'public',
            merchantMultiplier: 1.0,
            allowResale: true,
            ...extra,
          }),
        },
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { channel: { id: string } }).channel.id;
    };

    const rootPub = await makeRoot('Root Public');
    const rootNoResale = await makeRoot('Root NoResale', {
      allowResale: false,
    });
    const rootPrivate = await makeRoot('Root Private', {
      visibility: 'private',
    });
    const rootTeam = await makeRoot('Root Team', { visibility: 'team' });
    const rootInvite = await makeRoot('Root Invite', { visibility: 'invite' });

    // (a) < 1.0 multiplier rejected
    const lowMultRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Low Mult',
          upstreamChannelId: rootPub,
          merchantMultiplier: 0.9,
        }),
      },
    );
    expect(lowMultRes.status).toBe(400);
    expect(((await lowMultRes.json()) as { error: string }).error).toBe(
      'resale_multiplier_too_low',
    );

    // (b) Self-resale rejected
    const selfResaleRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({
          name: 'Self Resale',
          upstreamChannelId: rootPub,
          merchantMultiplier: 1.2,
        }),
      },
    );
    expect(selfResaleRes.status).toBe(400);
    expect(((await selfResaleRes.json()) as { error: string }).error).toBe(
      'duplicate_merchant',
    );

    // (c) allowResale = false rejected
    const noResaleRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Disallowed Resale',
          upstreamChannelId: rootNoResale,
          merchantMultiplier: 1.2,
        }),
      },
    );
    expect(noResaleRes.status).toBe(400);
    expect(((await noResaleRes.json()) as { error: string }).error).toBe(
      'resale_not_allowed',
    );

    // (d) private upstream rejected uniformly with 404 upstream_not_accessible
    const privRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Private Resale',
          upstreamChannelId: rootPrivate,
          merchantMultiplier: 1.2,
        }),
      },
    );
    expect(privRes.status).toBe(404);
    expect(((await privRes.json()) as { error: string }).error).toBe(
      'upstream_not_accessible',
    );

    // (e) team upstream rejected before grant, accepted after team grant
    const teamBeforeRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Team Resale',
          upstreamChannelId: rootTeam,
          merchantMultiplier: 1.2,
        }),
      },
    );
    expect(teamBeforeRes.status).toBe(404);

    const addGrantRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${rootTeam}/team-grants`,
      {
        method: 'POST',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({ targetIdentifier: uB.username }),
      },
    );
    expect(addGrantRes.status).toBe(201);

    // uB sees rootTeam in /api/me/channel-access (without baseUrl/apiKey)
    const unlockedB = await env.app.request(
      'http://127.0.0.1/api/me/channel-access',
      { headers: { cookie: uB.cookie } },
    );
    expect(unlockedB.status).toBe(200);
    const unlockedBody = (await unlockedB.json()) as {
      channels: Array<{ channelId: string; grantType: string }>;
    };
    expect(unlockedBody.channels.some((c) => c.channelId === rootTeam)).toBe(
      true,
    );
    expect(JSON.stringify(unlockedBody)).not.toContain('root-a.example.com');

    const teamAfterRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Team Resale OK',
          upstreamChannelId: rootTeam,
          merchantMultiplier: 1.2,
        }),
      },
    );
    expect(teamAfterRes.status).toBe(201);

    // (f) invite upstream rejected before redeem, accepted after redeem
    const invBeforeRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Invite Resale',
          upstreamChannelId: rootInvite,
          merchantMultiplier: 1.2,
        }),
      },
    );
    expect(invBeforeRes.status).toBe(404);

    const createInvRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${rootInvite}/invites`,
      {
        method: 'POST',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({ count: 1, maxUses: 1 }),
      },
    );
    expect(createInvRes.status).toBe(201);
    const inviteCode = (
      (await createInvRes.json()) as { invites: Array<{ code: string }> }
    ).invites[0]!.code;

    const redeemRes = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({ code: inviteCode }),
      },
    );
    expect(redeemRes.status).toBe(200);

    // Exhausted invite rejected for uC with 410
    const redeemExhausted = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(uC.cookie),
        body: JSON.stringify({ code: inviteCode }),
      },
    );
    expect(redeemExhausted.status).toBe(410);

    const invAfterRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Invite Resale OK',
          upstreamChannelId: rootInvite,
          merchantMultiplier: 1.2,
        }),
      },
    );
    expect(invAfterRes.status).toBe(201);

    // (g) Build 3-hop chain: R2 (C, 1.5x) -> R1 (B, 1.2x) -> Root (A, 1.0x)
    const r1Res = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'R1 Hop',
          upstreamChannelId: rootPub,
          merchantMultiplier: 1.2,
          visibility: 'public',
          allowResale: true,
        }),
      },
    );
    expect(r1Res.status).toBe(201);
    const r1Id = ((await r1Res.json()) as { channel: { id: string } }).channel
      .id;

    const r2Res = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uC.cookie),
        body: JSON.stringify({
          name: 'R2 Hop',
          upstreamChannelId: r1Id,
          merchantMultiplier: 1.5,
          visibility: 'public',
          allowResale: true,
        }),
      },
    );
    expect(r2Res.status).toBe(201);
    const r2Id = ((await r2Res.json()) as { channel: { id: string } }).channel
      .id;

    // (h) Depth 4 (R3 -> R2 -> R1 -> Root) rejected!
    const r3Res = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uD.cookie),
        body: JSON.stringify({
          name: 'R3 Depth4 Forbidden',
          upstreamChannelId: r2Id,
          merchantMultiplier: 1.1,
          visibility: 'public',
        }),
      },
    );
    expect(r3Res.status).toBe(400);
    expect(((await r3Res.json()) as { error: string }).error).toBe(
      'max_depth_exceeded',
    );

    // (i) Resale catalog for D excludes R2 (depth already 3), rootNoResale, rootPrivate, and strips URL/keys
    const catalogDRes = await env.app.request(
      'http://127.0.0.1/api/merchant/resale-catalog',
      { headers: { cookie: uD.cookie } },
    );
    expect(catalogDRes.status).toBe(200);
    const catalogD = (
      (await catalogDRes.json()) as {
        items: Array<{
          channelId: string;
          channelName: string;
          merchantId: string;
          merchantName: string;
          sourceType: string;
          protocols: string[];
          upstreamModel: string;
          modelPatterns: string[];
          currentHopDepth: number;
          compoundUpstreamMultiplier: number;
          reputationScore: number;
          verificationStatus: string;
          visibility: string;
        }>;
      }
    ).items;
    const catIds = catalogD.map((i) => i.channelId);
    expect(catIds).toContain(rootPub);
    expect(catIds).toContain(r1Id);
    expect(catIds).not.toContain(r2Id);
    expect(catIds).not.toContain(rootNoResale);
    expect(catIds).not.toContain(rootPrivate);
    const catR1 = catalogD.find((i) => i.channelId === r1Id)!;
    expect(catR1.currentHopDepth).toBe(2);
    expect(catR1.compoundUpstreamMultiplier).toBe(1.2);
    expect(typeof catR1.upstreamModel).toBe('string');
    expect(Array.isArray(catR1.modelPatterns)).toBe(true);
    expect(JSON.stringify(catalogD)).not.toContain('root-a.example.com');
    expect(JSON.stringify(catalogD)).not.toContain('sk-root-a');

    // (j) Cycle creation via PATCH (Root -> R1) rejected!
    const cycleRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${rootPub}`,
      {
        method: 'PATCH',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({
          upstreamChannelId: r1Id,
          merchantMultiplier: 1.1,
        }),
      },
    );
    expect(cycleRes.status).toBe(400);
    expect(
      ['cycle_detected', 'duplicate_merchant'].includes(
        ((await cycleRes.json()) as { error: string }).error,
      ),
    ).toBe(true);

    // (k) Multi-hop snapshot & insertRequestLog zero-sum + per-hop T+7/T+0 settlement holds + /api/me/logs isResale
    const buyerKey = env.repo.createApiKey({
      name: 'Buyer Key',
      memberId: buyer.walletId,
      ownerUserId: buyer.userId,
    }).record;

    const chR2 = env.repo.getChannelById(r2Id)!;
    const chR1 = env.repo.getChannelById(r1Id)!;
    const chRoot = env.repo.getChannelById(rootPub)!;
    const snap = env.repo.snapshotChannelBillingChain([chR2, chR1, chRoot]);
    expect(snap.hops).toHaveLength(3);
    expect(snap.servedChannelId).toBe(rootPub);
    expect(snap.underlyingMerchantId).toBe(mA.id);

    const reqId = env.repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: chR2.id,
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
      ttftMs: 90,
      durationMs: 250,
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      channelSnapshot: snap,
    });

    // Strict zero-sum ledger invariant
    const ledgerRepo = new LedgerRepository(env.db);
    expect(ledgerRepo.getSummary().totals.netBalanceCny).toBe(0);
    const reqSum = env.db.raw
      .prepare('SELECT ROUND(COALESCE(SUM(amount_cny), 0), 6) AS total FROM ledger_entries WHERE request_id = ?')
      .get(reqId) as { total: number };
    expect(reqSum.total).toBe(0);

    // Request log stores served_channel_id, underlying_merchant_id, and 3 billing hops
    const logRow = env.db.raw
      .prepare(
        'SELECT channel_id, served_channel_id, merchant_id, underlying_merchant_id, cost_cny, merchant_earning_cny, platform_commission_cny, billing_hops_json FROM request_logs WHERE id = ?',
      )
      .get(reqId) as {
      channel_id: string;
      served_channel_id: string;
      merchant_id: string;
      underlying_merchant_id: string;
      cost_cny: number;
      merchant_earning_cny: number;
      platform_commission_cny: number;
      billing_hops_json: string;
    };
    expect(logRow.channel_id).toBe(chR2.id);
    expect(logRow.served_channel_id).toBe(chRoot.id);
    expect(logRow.merchant_id).toBe(mC.id);
    expect(logRow.underlying_merchant_id).toBe(mA.id);
    expect(
      Math.round((logRow.merchant_earning_cny + logRow.platform_commission_cny) * 1e6),
    ).toBe(Math.round(logRow.cost_cny * 1e6));
    const parsedHops = JSON.parse(logRow.billing_hops_json) as Array<{
      hop: number;
      channelId: string;
      merchantId: string;
    }>;
    expect(parsedHops).toHaveLength(3);
    expect(parsedHops.map((h) => h.merchantId)).toEqual([mC.id, mB.id, mA.id]);

    // Settlement holds created for T+7 hops (mB hop 1 and mA hop 2), while T+0 hop (mC hop 0) settled straight to wallet
    const holds = env.db.raw
      .prepare(
        'SELECT merchant_id, hop FROM settlement_holds WHERE request_id = ? ORDER BY hop ASC',
      )
      .all(reqId) as Array<{ merchant_id: string; hop: number }>;
    expect(holds).toEqual([
      { merchant_id: mB.id, hop: 1 },
      { merchant_id: mA.id, hop: 2 },
    ]);

    // /api/me/logs marks the resale request with isResale: true
    const buyerLogsRes = await env.app.request(
      'http://127.0.0.1/api/me/logs',
      { headers: { cookie: buyer.cookie } },
    );
    expect(buyerLogsRes.status).toBe(200);
    const buyerLogs = (
      (await buyerLogsRes.json()) as {
        items: Array<{ id: string; isResale: boolean }>;
      }
    ).items;
    expect(buyerLogs.find((l) => l.id === reqId)?.isResale).toBe(true);

    // Merchant overview analytics attributes hop earnings accurately to each merchant's channel!
    const overviewCRes = await env.app.request(
      'http://127.0.0.1/api/merchant/overview?days=7',
      { headers: { cookie: uC.cookie } },
    );
    expect(overviewCRes.status).toBe(200);
    const overviewC = (await overviewCRes.json()) as {
      analytics: {
        days: number;
        totalRequests: number;
        totalTokens: number;
        grossCny: number;
        netEarningCny: number;
        platformCommissionCny: number;
        trend: Array<{
          date: string;
          requests: number;
          netEarningCny: number;
          grossCny: number;
        }>;
        byChannel: Array<{
          channelId: string;
          channelName: string;
          isResale: boolean;
          requests: number;
          tokens: number;
          grossCny: number;
          netEarningCny: number;
          platformCommissionCny: number;
        }>;
        byModel: Array<{
          model: string;
          requests: number;
          tokens: number;
          netEarningCny: number;
        }>;
      };
    };
    expect(overviewC.analytics.days).toBe(7);
    expect(overviewC.analytics.totalRequests).toBe(1);
    expect(overviewC.analytics.totalTokens).toBe(1_000_000);
    expect(overviewC.analytics.netEarningCny).toBeGreaterThan(0);
    expect(overviewC.analytics.grossCny).toBeGreaterThan(
      overviewC.analytics.netEarningCny,
    );
    expect(overviewC.analytics.platformCommissionCny).toBeGreaterThan(0);
    expect(overviewC.analytics.byChannel[0]!.channelId).toBe(r2Id);
    expect(overviewC.analytics.byChannel[0]!.isResale).toBe(true);
    expect(overviewC.analytics.byChannel[0]!.tokens).toBe(1_000_000);
    expect(overviewC.analytics.byChannel[0]!.platformCommissionCny).toBeGreaterThan(0);
    expect(overviewC.analytics.byModel[0]!.model).toBe('deepseek-v4.1-flash');
    expect(overviewC.analytics.byModel[0]!.tokens).toBe(1_000_000);
  });

  it('6. powers operator leaderboard, deposit lock/unlock, commission override, and merchant suspend', async () => {
    const env = await setupEnv();
    const uTop = await env.createLoggedInUser('m_top', {
      initialBalanceCny: 300,
    });
    const uLow = await env.createLoggedInUser('m_low', {
      initialBalanceCny: 300,
    });
    const buyer = await env.createLoggedInUser('lb_buyer', {
      initialBalanceCny: 500,
    });

    const mTop = env.identity.createMerchant({
      ownerUserId: uTop.userId,
      name: 'Top Merchant',
      requiredDepositCny: 50,
      commissionRate: 0.05,
      settlementDelayDays: 0,
    });
    const mLow = env.identity.createMerchant({
      ownerUserId: uLow.userId,
      name: 'Low Merchant',
      requiredDepositCny: 50,
      commissionRate: 0.1,
      settlementDelayDays: 0,
    });
    env.repo.invalidateCaches();

    // Merchant self-service deposit lock -> unlock
    const lockRes = await env.app.request(
      'http://127.0.0.1/api/merchant/deposit/lock',
      {
        method: 'POST',
        headers: authHeaders(uTop.cookie),
        body: JSON.stringify({ amountCny: 60 }),
      },
    );
    expect(lockRes.status).toBe(200);
    expect(
      ((await lockRes.json()) as { depositBalanceCny: number })
        .depositBalanceCny,
    ).toBe(60);

    const chTop = env.repo.createChannel({
      name: 'Top Channel',
      providerPreset: 'custom',
      baseUrl: 'https://top.example.com',
      protocols: ['openai-chat'],
      ownerMerchantId: mTop.id,
      visibility: 'public',
      sourceType: 'official_payg',
    });
    const chLow = env.repo.createChannel({
      name: 'Low Channel',
      providerPreset: 'custom',
      baseUrl: 'https://low.example.com',
      protocols: ['openai-chat'],
      ownerMerchantId: mLow.id,
      visibility: 'private',
      sourceType: 'official_payg',
    });

    const buyerKey = env.repo.createApiKey({
      name: 'LB Buyer Key',
      memberId: buyer.walletId,
      ownerUserId: buyer.userId,
    }).record;

    env.repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: chTop.id,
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
      ttftMs: 100,
      durationMs: 200,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 20,
    });
    env.repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: chLow.id,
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
      ttftMs: 100,
      durationMs: 200,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 5,
    });

    // Non-operator cannot view leaderboard
    const nonOpLb = await env.app.request(
      'http://127.0.0.1/api/merchants/leaderboard',
      { headers: { cookie: uTop.cookie } },
    );
    expect(nonOpLb.status).toBe(403);

    // Operator views leaderboard ranked by netEarningCny DESC
    const lbRes = await env.app.request(
      'http://127.0.0.1/api/merchants/leaderboard?days=7',
      { headers: { cookie: env.adminCookie } },
    );
    expect(lbRes.status).toBe(200);
    const lb = (
      (await lbRes.json()) as {
        items: Array<{
          merchantId: string;
          netEarningCny: number;
          platformCommissionCny: number;
          requests: number;
          tokens: number;
          activeChannelCount: number;
          resaleChannelCount: number;
        }>;
      }
    ).items;
    expect(lb[0]!.merchantId).toBe(mTop.id);
    expect(lb[0]!.netEarningCny).toBe(19);
    expect(lb[0]!.platformCommissionCny).toBe(1);
    expect(lb[0]!.requests).toBe(1);
    expect(lb[0]!.tokens).toBe(1500);
    expect(lb[0]!.activeChannelCount).toBe(1);
    expect(lb[0]!.resaleChannelCount).toBe(0);

    expect(lb[1]!.merchantId).toBe(mLow.id);
    expect(lb[1]!.netEarningCny).toBe(4.5);
    expect(lb[1]!.platformCommissionCny).toBe(0.5);

    // Operator overrides commissionRate & suspends mLow
    const suspRes = await env.app.request(
      `http://127.0.0.1/api/merchants/${mLow.id}`,
      {
        method: 'PATCH',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({
          commissionRate: 0.2,
          status: 'suspended',
        }),
      },
    );
    expect(suspRes.status).toBe(200);
    const suspMerchant = (
      (await suspRes.json()) as {
        merchant: { status: string; commissionRate: number };
      }
    ).merchant;
    expect(suspMerchant.status).toBe('suspended');
    expect(suspMerchant.commissionRate).toBe(0.2);

    // Suspended merchant cannot create new channels
    const blockedCreate = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uLow.cookie),
        body: JSON.stringify({
          name: 'Blocked Node',
          baseUrl: 'https://blocked.example.com',
          protocols: ['openai-chat'],
          visibility: 'private',
          sourceType: 'official_payg',
        }),
      },
    );
    expect(blockedCreate.status).toBe(403);
    expect(((await blockedCreate.json()) as { error: string }).error).toBe(
      'merchant_suspended',
    );

    // Operator can still unlock excess deposit for active mTop (60 -> 50)
    const unlockRes = await env.app.request(
      'http://127.0.0.1/api/merchant/deposit/unlock',
      {
        method: 'POST',
        headers: authHeaders(uTop.cookie),
        body: JSON.stringify({ amountCny: 10 }),
      },
    );
    expect(unlockRes.status).toBe(200);
    expect(
      ((await unlockRes.json()) as { depositBalanceCny: number })
        .depositBalanceCny,
    ).toBe(50);

    // Platform merchant remains in leaderboard and global ledger stays balanced
    expect(lb.some((i) => i.merchantId === PLATFORM_MERCHANT_ID)).toBe(true);
    expect(new LedgerRepository(env.db).getSummary().totals.netBalanceCny).toBe(
      0,
    );
  });

  it('7. exposes operator channel access/grant/invite aliases on /api/channels/:id/* without relaxing /api/merchant/* owner isolation', async () => {
    const env = await setupEnv();
    const uMerchant = await env.createLoggedInUser('op_alias_merchant');
    const uBuyer = await env.createLoggedInUser('op_alias_buyer');
    const merchant = env.identity.createMerchant({
      ownerUserId: uMerchant.userId,
      name: 'Alias Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const ch = env.repo.createChannel({
      name: 'Alias Team Channel',
      providerPreset: 'custom',
      baseUrl: 'https://alias.example.com',
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'team',
      sourceType: 'official_payg',
    });

    // Non-operator is denied on /api/channels/:id/access & mutations (403)
    const nonOpGet = await env.app.request(
      `http://127.0.0.1/api/channels/${ch.id}/access`,
      { headers: { cookie: uMerchant.cookie } },
    );
    expect(nonOpGet.status).toBe(403);

    const nonOpGrant = await env.app.request(
      `http://127.0.0.1/api/channels/${ch.id}/team-grants`,
      {
        method: 'POST',
        headers: authHeaders(uMerchant.cookie),
        body: JSON.stringify({ targetIdentifier: uBuyer.username }),
      },
    );
    expect(nonOpGrant.status).toBe(403);

    // Operator can manage grants & invites on any merchant's channel via /api/channels/:id/*
    const opGrantRes = await env.app.request(
      `http://127.0.0.1/api/channels/${ch.id}/team-grants`,
      {
        method: 'POST',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({ targetIdentifier: uBuyer.username, note: 'op grant' }),
      },
    );
    expect(opGrantRes.status).toBe(201);
    const grant = (
      (await opGrantRes.json()) as {
        grant: { id: string; channelId: string; targetMasked: string; note: string };
      }
    ).grant;
    expect(grant.channelId).toBe(ch.id);
    expect(grant.note).toBe('op grant');

    const opInvRes = await env.app.request(
      `http://127.0.0.1/api/channels/${ch.id}/invites`,
      {
        method: 'POST',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({ count: 1, maxUses: 5, note: 'op inv' }),
      },
    );
    expect(opInvRes.status).toBe(201);
    const invite = (
      (await opInvRes.json()) as {
        invites: Array<{ id: string; code: string; enabled: boolean }>;
      }
    ).invites[0]!;
    expect(invite.code).toMatch(/^CH-/);
    expect(invite.enabled).toBe(true);

    const opAccessRes = await env.app.request(
      `http://127.0.0.1/api/channels/${ch.id}/access`,
      { headers: { cookie: env.adminCookie } },
    );
    expect(opAccessRes.status).toBe(200);
    const access = (await opAccessRes.json()) as {
      teamGrants: Array<{ id: string }>;
      invites: Array<{ id: string }>;
    };
    expect(access.teamGrants.map((g) => g.id)).toEqual([grant.id]);
    expect(access.invites.map((i) => i.id)).toEqual([invite.id]);

    const opPatchInv = await env.app.request(
      `http://127.0.0.1/api/channels/${ch.id}/invites/${invite.id}`,
      {
        method: 'PATCH',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(opPatchInv.status).toBe(200);
    expect(
      ((await opPatchInv.json()) as { invite: { enabled: boolean } }).invite
        .enabled,
    ).toBe(false);

    const opDelInv = await env.app.request(
      `http://127.0.0.1/api/channels/${ch.id}/invites/${invite.id}`,
      { method: 'DELETE', headers: authHeaders(env.adminCookie) },
    );
    expect(opDelInv.status).toBe(200);

    const opDelGrant = await env.app.request(
      `http://127.0.0.1/api/channels/${ch.id}/team-grants/${grant.id}`,
      { method: 'DELETE', headers: authHeaders(env.adminCookie) },
    );
    expect(opDelGrant.status).toBe(200);

    // Operator cannot bypass /api/merchant/* owner isolation to access Alias Merchant's portal
    const opBypassPortal = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${ch.id}/access?merchantId=${merchant.id}`,
      { headers: { cookie: env.adminCookie } },
    );
    expect(opBypassPortal.status).toBe(403);
  });

  it('8. blocks suspended merchant channel re-enable/unquarantine, parameter spoofing, PATCH/test SSRF, and PATCH deposit/risk-ack bypasses', async () => {
    const env = await setupEnv({ allowPrivateUpstreamForMerchants: false });
    const uA = await env.createLoggedInUser('guard_a', {
      initialBalanceCny: 100,
    });
    const uB = await env.createLoggedInUser('guard_b', {
      initialBalanceCny: 100,
    });
    const mA = env.identity.createMerchant({
      ownerUserId: uA.userId,
      name: 'Guard Merchant A',
      requiredDepositCny: 30,
    });
    const mB = env.identity.createMerchant({
      ownerUserId: uB.userId,
      name: 'Guard Merchant B',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    // Private channel succeeds without deposit, but switching to public+enabled fails deposit check
    const createPrivRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({
          name: 'Guard Private Channel',
          baseUrl: 'https://guard-a.example.com',
          protocols: ['openai-chat'],
          sourceType: 'official_payg',
          visibility: 'private',
          enabled: true,
        }),
      },
    );
    expect(createPrivRes.status).toBe(201);
    const chAId = (
      (await createPrivRes.json()) as { channel: { id: string } }
    ).channel.id;

    // Parameter pollution (?merchantId=<mA> + x-merchant-id: <mB>) -> 403
    const paramPolluteRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels?merchantId=${mA.id}`,
      {
        headers: { cookie: uA.cookie, 'x-merchant-id': mB.id },
      },
    );
    expect(paramPolluteRes.status).toBe(403);

    // ownerMerchantId body spoof on POST/PATCH -> 403
    const bodySpoofCreate = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({
          name: 'Spoofed Owner',
          baseUrl: 'https://guard-a.example.com',
          protocols: ['openai-chat'],
          ownerMerchantId: mB.id,
        }),
      },
    );
    expect(bodySpoofCreate.status).toBe(403);

    // PATCH switching to public & enabled without required deposit -> 400 deposit_insufficient
    const patchPubNoDep = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chAId}`,
      {
        method: 'PATCH',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({ visibility: 'public', enabled: true }),
      },
    );
    expect(patchPubNoDep.status).toBe(400);
    expect(((await patchPubNoDep.json()) as { error: string }).error).toBe(
      'deposit_insufficient',
    );

    // PATCH SSRF to loopback -> 400
    const patchSsrf = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chAId}`,
      {
        method: 'PATCH',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({ baseUrl: 'http://127.0.0.1:11434' }),
      },
    );
    expect(patchSsrf.status).toBe(400);

    // PATCH switching to subscription_relay without riskAcknowledged -> 400
    const patchSubNoRisk = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chAId}`,
      {
        method: 'PATCH',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({ sourceType: 'subscription_relay' }),
      },
    );
    expect(patchSubNoRisk.status).toBe(400);
    expect(((await patchSubNoRisk.json()) as { error: string }).error).toBe(
      'risk_acknowledgement_required',
    );

    // Legacy/manually-injected private baseUrl channel cannot bypass SSRF via /test
    env.db.raw
      .prepare('UPDATE channels SET base_url = ? WHERE id = ?')
      .run('http://127.0.0.1:9999', chAId);
    env.repo.invalidateCaches();
    const testSsrfRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chAId}/test`,
      { method: 'POST', headers: authHeaders(uA.cookie), body: '{}' },
    );
    expect(testSsrfRes.status).toBe(400);

    // Disable & quarantine chA, then suspend mA -> suspended merchant cannot re-enable or unquarantine!
    env.repo.updateChannel(chAId, { enabled: false });
    env.repo.quarantineChannel(chAId, 'test quarantine');
    env.identity.updateMerchant(mA.id, { status: 'suspended' });
    env.repo.invalidateCaches();

    const blockedEnable = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chAId}`,
      {
        method: 'PATCH',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({ enabled: true }),
      },
    );
    expect(blockedEnable.status).toBe(403);
    expect(((await blockedEnable.json()) as { error: string }).error).toBe(
      'merchant_suspended',
    );

    const blockedUnquarantine = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chAId}/unquarantine`,
      {
        method: 'POST',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({ runTest: false }),
      },
    );
    expect(blockedUnquarantine.status).toBe(403);
    expect(((await blockedUnquarantine.json()) as { error: string }).error).toBe(
      'merchant_suspended',
    );
  });
});
