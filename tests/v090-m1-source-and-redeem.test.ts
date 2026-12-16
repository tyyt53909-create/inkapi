import {
  clearTestLoopbackOrigins as __clearMockOrigins,
  registerTestLoopbackOrigin as __registerMockOrigin,
} from '../server/core/ssrf.js';
function __regMockOrigin(origin: string): string {
  __registerMockOrigin(origin);
  return origin;
}
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import {
  RedeemConflictError,
  RedeemGoneError,
  RedeemNotFoundError,
  RedeemRepository,
  RedeemValidationError,
} from '../server/db/redeem-repo.js';
import {
  FlashRepository,
  getWalletSpendable,
} from '../server/db/repositories.js';
import {
  BOOTSTRAP_ADMIN_USERNAME,
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v090-m1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get mock server address');
  }
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
}

function setupGateway() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const ledger = new LedgerRepository(db);
  const redeem = new RedeemRepository(db);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    startedAt: Date.now(),
  });
  return { config, db, repo, identity, ledger, redeem, runtime, app };
}

afterEach(async () => {
  __clearMockOrigins();
  await Promise.all(
    openServers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
        }),
    ),
  );
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.9.0 M1: schema v2 migration, redeem codes, source preferences & desensitization', () => {
  it('smoothly upgrades a v0.8.0 (user_version = 1) database to v2 without losing data', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'v080.sqlite');

    // Create DB and simulate v0.8.0 schema state (version = 1 without v2 columns/tables)
    const dbInit = new FlashDatabase(dbPath);
    dbInit.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS redeem_code_usages;
      DROP TABLE IF EXISTS redeem_codes;
      PRAGMA user_version = 1;
    `);
    raw.close();

    const dbUpgraded = new FlashDatabase(dbPath);
    openDbs.push(dbUpgraded);

    expect(dbUpgraded.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(dbUpgraded.getSchemaVersion()).toBeGreaterThanOrEqual(2);
    expect(dbUpgraded.getSystemSettings().rechargeNotice).toBe('');

    const tables = new Set(
      (
        dbUpgraded.raw
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );
    expect(tables.has('redeem_codes')).toBe(true);
    expect(tables.has('redeem_code_usages')).toBe(true);

    const identity = new IdentityRepository(dbUpgraded);
    const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
    expect(admin.allowedSourceTypes).toEqual([]);
  });

  it('redeems credit codes & invite grants atomically with zero-sum ledger accounting and anti-abuse guards', async () => {
    const { db, repo, identity, ledger, redeem } = setupGateway();

    const aliceWallet = repo.createMember({
      name: 'Alice Wallet',
      totalCostLimitCny: 5,
      enforceTotalCostLimit: true,
    });
    const alice = await identity.createUser({
      username: 'alice',
      password: 'password123',
      walletMemberId: aliceWallet.id,
    });

    const bobWallet = repo.createMember({
      name: 'Bob Wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const bob = await identity.createUser({
      username: 'bob',
      password: 'password123',
      walletMemberId: bobWallet.id,
    });

    // 1. Batch generate 3 single-use codes and 1 two-use team code
    const batch = redeem.createCodes({
      kind: 'credits',
      count: 3,
      creditCny: 12.5,
      maxUses: 1,
      note: '测试单人卡密',
    });
    expect(batch).toHaveLength(3);
    expect(batch[0]!.code).toMatch(/^FS(?:-[2-9A-HJ-NP-Z]{4}){7}$/);

    const [teamCode] = redeem.createCodes({
      kind: 'credits',
      code: 'team-2026',
      creditCny: 20,
      maxUses: 2,
      note: '双人福利码',
    });
    expect(teamCode!.code).toBe('TEAM-2026');

    // Duplicate custom code rejected
    expect(() =>
      redeem.createCodes({
        kind: 'credits',
        code: 'TEAM-2026',
        creditCny: 10,
      }),
    ).toThrow(RedeemConflictError);

    // 2. Alice redeems TEAM-2026 (case-insensitive)
    const res1 = redeem.redeemCreditsCode({
      code: '  team-2026 ',
      userId: alice.id,
      walletMemberId: alice.walletMemberId,
      repo,
    });
    expect(res1.creditCny).toBe(20);
    expect(res1.wallet.totalCostLimitCny).toBe(25);
    expect(getWalletSpendable(res1.wallet)).toBe(25);
    expect(res1.code.usedCount).toBe(1);

    // Alice cannot redeem the same multi-use code a second time
    expect(() =>
      redeem.redeemCreditsCode({
        code: 'TEAM-2026',
        userId: alice.id,
        walletMemberId: alice.walletMemberId,
        repo,
      }),
    ).toThrow(RedeemConflictError);

    // Bob can redeem the 2nd slot of TEAM-2026
    const res2 = redeem.redeemCreditsCode({
      code: 'TEAM-2026',
      userId: bob.id,
      walletMemberId: bob.walletMemberId,
      repo,
    });
    expect(res2.wallet.totalCostLimitCny).toBe(20);
    expect(res2.code.usedCount).toBe(2);

    // A 3rd user cannot redeem exhausted TEAM-2026
    const charlieWallet = repo.createMember({
      name: 'Charlie Wallet',
      totalCostLimitCny: 0,
    });
    const charlie = await identity.createUser({
      username: 'charlie',
      password: 'password123',
      walletMemberId: charlieWallet.id,
    });
    expect(() =>
      redeem.redeemCreditsCode({
        code: 'TEAM-2026',
        userId: charlie.id,
        walletMemberId: charlie.walletMemberId,
        repo,
      }),
    ).toThrow(RedeemGoneError);

    // 3. Unlimited wallet (admin) rejected without consuming code
    const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
    expect(() =>
      redeem.redeemCreditsCode({
        code: batch[0]!.code,
        userId: admin.id,
        walletMemberId: admin.walletMemberId,
        repo,
      }),
    ).toThrow(RedeemValidationError);
    expect(redeem.getById(batch[0]!.id)!.usedCount).toBe(0);

    // 4. Disabled, expired, unknown, and invite-kind codes rejected properly
    redeem.updateCode(batch[1]!.id, { enabled: false });
    expect(() =>
      redeem.redeemCreditsCode({
        code: batch[1]!.code,
        userId: charlie.id,
        walletMemberId: charlie.walletMemberId,
        repo,
      }),
    ).toThrow(RedeemGoneError);

    redeem.updateCode(batch[2]!.id, { expiresAt: Date.now() - 1000 });
    expect(() =>
      redeem.redeemCreditsCode({
        code: batch[2]!.code,
        userId: charlie.id,
        walletMemberId: charlie.walletMemberId,
        repo,
      }),
    ).toThrow(RedeemGoneError);

    expect(() =>
      redeem.redeemCreditsCode({
        code: 'FS-NOPE-0000',
        userId: charlie.id,
        walletMemberId: charlie.walletMemberId,
        repo,
      }),
    ).toThrow(RedeemNotFoundError);

    const [inviteCode] = redeem.createCodes({
      kind: 'invite',
      creditCny: 8,
      maxUses: 1,
    });
    expect(() =>
      redeem.redeemCreditsCode({
        code: inviteCode!.code,
        userId: charlie.id,
        walletMemberId: charlie.walletMemberId,
        repo,
      }),
    ).toThrow(RedeemValidationError);

    // Consume invite code inside SAVEPOINT for a newly registered user
    db.raw.exec('SAVEPOINT sp_test_invite');
    const inviteRes = redeem.consumeInviteCodeInTransaction({
      code: inviteCode!.code,
      userId: charlie.id,
      walletMemberId: charlie.walletMemberId!,
      repo,
    });
    db.raw.exec('RELEASE SAVEPOINT sp_test_invite');
    expect(inviteRes.creditCny).toBe(8);
    expect(inviteRes.wallet.totalCostLimitCny).toBe(8);

    // 5. Verify global double-entry ledger remains strictly zero-sum!
    const summary = ledger.getSummary();
    expect(summary.totals.netBalanceCny).toBe(0);
    const aliceEntries = ledger.queryEntries({
      accountType: 'wallet',
      accountId: aliceWallet.id,
    });
    expect(aliceEntries.total).toBe(2);
    expect(aliceEntries.items[0]!.amountCny).toBe(20);
    expect(aliceEntries.items[0]!.kind).toBe('adjust');
    expect(aliceEntries.items[1]!.amountCny).toBe(5);
    expect(aliceEntries.items[1]!.kind).toBe('adjust');
  });

  it('enforces 3-layer source type preferences across routing, /v1/models, /v1/quota and desensitizes non-operator responses/logs', async () => {
    const { repo, identity, app } = setupGateway();

    let subHits = 0;
    let selfHits = 0;
    let paygHits = 0;

    const subUpstream = await startMockServer((_req, res) => {
      subHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-sub',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'from-sub' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
      );
    });

    const selfUpstream = await startMockServer((_req, res) => {
      selfHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-self',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'from-self' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
      );
    });

    const paygUpstream = await startMockServer((_req, res) => {
      paygHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-payg',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'from-payg' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
      );
    });

    // Tier 1 subscription_relay (also exposes 'sub-only-model')
    repo.createChannel({
      name: 'Internal-Secret-Sub-Pool-01',
      providerPreset: 'custom',
      baseUrl: subUpstream.baseUrl,
      apiKey: 'sk-sub',
      upstreamModel: 'deepseek-v4.1-flash',
      modelMap: { 'sub-only-model': 'sub-upstream' },
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'subscription_relay',
    });

    // Tier 2 self_hosted
    repo.createChannel({
      name: 'Internal-4090-vLLM-Node',
      providerPreset: 'custom',
      baseUrl: selfUpstream.baseUrl,
      apiKey: 'sk-self',
      upstreamModel: 'deepseek-v4.1-flash',
      modelMap: { 'qwen-local': 'qwen-32b' },
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'self_hosted',
    });

    // Tier 3 official_payg
    repo.createChannel({
      name: 'Official-DeepSeek-Direct',
      providerPreset: 'deepseek-official',
      baseUrl: paygUpstream.baseUrl,
      apiKey: 'sk-payg',
      upstreamModel: 'deepseek-v4.1-flash',
      modelMap: { 'official-pro': 'deepseek-pro' },
      protocols: ['openai-chat'],
      tier: 3,
      sourceType: 'official_payg',
    });

    // Operator key vs normal user key
    const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
    const { plaintextKey: adminKey } = repo.createApiKey({
      name: 'Admin Key',
      memberId: admin.walletMemberId,
      ownerUserId: admin.id,
    });

    const userWallet = repo.createMember({
      name: 'Dev User Wallet',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const devUser = await identity.createUser({
      username: 'dev_user',
      password: 'password123',
      walletMemberId: userWallet.id,
    });
    const { record: userKeyRec, plaintextKey: userKey } = repo.createApiKey({
      name: 'User Main Key',
      memberId: userWallet.id,
      ownerUserId: devUser.id,
      exposeUpstreamQuota: true, // verify source filtering on /v1/quota too
    });

    // A) Default unrestricted: hits Tier 1 subscription_relay
    // Admin gets x-flash-studio-channel; normal user gets x-flash-studio-source WITHOUT channel name!
    const adminResp = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(adminResp.status).toBe(200);
    expect(adminResp.headers.get('x-flash-studio-source')).toBe(
      'subscription_relay',
    );
    expect(
      decodeURIComponent(adminResp.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe('Internal-Secret-Sub-Pool-01');

    const userResp1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(userResp1.status).toBe(200);
    expect(userResp1.headers.get('x-flash-studio-source')).toBe(
      'subscription_relay',
    );
    expect(userResp1.headers.get('x-flash-studio-channel')).toBeNull();
    expect(subHits).toBe(2);

    // B) User updates account-level preference to reject subscription_relay: ['official_payg', 'self_hosted']
    identity.updateUser(devUser.id, {
      allowedSourceTypes: ['official_payg', 'self_hosted'],
    });

    const userResp2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi again' }],
      }),
    });
    expect(userResp2.status).toBe(200);
    expect(userResp2.headers.get('x-flash-studio-source')).toBe('self_hosted');
    expect(selfHits).toBe(1);
    expect(subHits).toBe(2);

    // /v1/models for devUser must NOT include 'sub-only-model', but MUST include 'qwen-local' & 'official-pro'
    const modelsRes = await app.request('/v1/models', {
      headers: { authorization: `Bearer ${userKey}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      data: Array<{ id: string }>;
    };
    const modelIds = modelsJson.data.map((m) => m.id);
    expect(modelIds).not.toContain('sub-only-model');
    expect(modelIds).toContain('qwen-local');
    expect(modelIds).toContain('official-pro');

    // C) Key-level narrowing to ['official_payg'] intersects with user's ['official_payg', 'self_hosted'] -> ['official_payg']
    repo.updateApiKey(userKeyRec.id, {
      allowedSourceTypes: ['official_payg'],
    });

    const userResp3 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'prod call' }],
      }),
    });
    expect(userResp3.status).toBe(200);
    expect(userResp3.headers.get('x-flash-studio-source')).toBe('official_payg');
    expect(paygHits).toBe(1);

    const quotaRes = await app.request('/v1/quota', {
      headers: { authorization: `Bearer ${userKey}` },
    });
    const quotaJson = (await quotaRes.json()) as {
      limits: { effectiveSourceTypes: string[]; exposedModels: string[] };
      upstreamPool: { exposed: boolean; channels: Array<{ name: string }> };
    };
    expect(quotaJson.limits.effectiveSourceTypes).toEqual(['official_payg']);
    expect(quotaJson.limits.exposedModels).not.toContain('qwen-local');
    expect(quotaJson.upstreamPool.exposed).toBe(false);
    expect(quotaJson.upstreamPool.channels).toEqual([]);

    // D) Disjoint intersection between key ['subscription_relay'] and user ['official_payg', 'self_hosted'] -> 403
    repo.updateApiKey(userKeyRec.id, {
      allowedSourceTypes: ['subscription_relay'],
    });
    const blockedResp = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'blocked' }],
      }),
    });
    expect(blockedResp.status).toBe(403);

    // E) Desensitized user logs expose sourceType & costCny, never channelName / merchantEarning / attemptTrace
    const userLogs = repo.queryUserRequestLogs(devUser.id);
    expect(userLogs.total).toBe(4);
    for (const item of userLogs.items) {
      expect('channelName' in item).toBe(false);
      expect('channelId' in item).toBe(false);
      expect('merchantId' in item).toBe(false);
      expect('merchantEarningCny' in item).toBe(false);
      expect('platformCommissionCny' in item).toBe(false);
      expect('attemptTrace' in item).toBe(false);
    }
    const sourcesSeen = userLogs.items.map((i) => i.sourceType);
    expect(sourcesSeen).toEqual([
      null, // blocked 403 before channel selection
      'official_payg',
      'self_hosted',
      'subscription_relay',
    ]);
  });
});
