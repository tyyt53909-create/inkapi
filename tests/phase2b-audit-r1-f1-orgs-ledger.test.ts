import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { exportOrgMonthlyBilling } from '../server/core/orgs/export.js';
import { getBeijingMonthKey } from '../server/core/orgs/types.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { getOrgBillingRepository } from '../server/db/org-billing-repo.js';
import { AdminKeysRepo } from '../server/db/repositories/admin-keys-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import {
  LEDGER_KIND_OPTIONS,
  getLedgerKindMeta,
} from '../web/src/components/user-workspace/user-workspace-helpers.js';
import { en, zhCN } from '../web/src/i18n/index.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];
const openRuntimes: RuntimeState[] = [];

function createTempDir(prefix = 'flash-p2b-r1-f1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

async function startMockUpstream(): Promise<{
  baseUrl: string;
  hits: () => number;
}> {
  let hitCount = 0;
  const server = http.createServer(async (req, res) => {
    hitCount += 1;
    for await (const _chunk of req) {
      // drain
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `chatcmpl_f1_${hitCount}`,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 100_000,
          completion_tokens: 100_000,
          total_tokens: 200_000,
        },
      }),
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock upstream');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, hits: () => hitCount };
}

function setupEnv() {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash.db');
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'p2b-r1-f1-audit-secret-0123456789abcdef',
    adminPassword: 'AdminPassword123!',
  });
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    publicModelId: 'deepseek-chat',
    featureFlags: {
      ...db.getSystemSettings().featureFlags,
      fraudArbitration3x: true,
      publicMarket: true,
    },
    verification: {
      ...db.getSystemSettings().verification,
      enabled: false,
      tokenAuditEnabled: false,
      companionSampleRate: 0,
      maxSingleCompensationCny: 20,
      maxDailyUserMerchantCompensationCny: 50,
    },
    modelPricing: [
      {
        pattern: 'deepseek-*',
        label: 'Test DeepSeek',
        inputPerM: 10,
        cacheReadPerM: 1,
        cacheWritePerM: 10,
        outputPerM: 10,
        offPeakDiscount: false,
      },
      {
        pattern: '*',
        label: 'Test Catch-All',
        inputPerM: 10,
        cacheReadPerM: 1,
        cacheWritePerM: 10,
        outputPerM: 10,
        offPeakDiscount: false,
      },
    ],
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  openRuntimes.push(runtime);
  const settlement = new SettlementService(db, repo, identity, runtime);
  const app = createApp({
    config,
    db,
    startedAt: Date.now(),
    repo,
    identity,
    runtime,
  });
  return { dataDir, dbPath, config, db, repo, identity, runtime, settlement, app };
}

async function createUser(
  env: ReturnType<typeof setupEnv>,
  opts: {
    username: string;
    displayName?: string;
    walletCny?: number | null;
    enforceTotalCostLimit?: boolean;
    role?: 'user' | 'operator';
    mustChangePassword?: boolean;
    noWallet?: boolean;
  },
): Promise<{ userId: string; walletId: string | null; cookie: string }> {
  let walletId: string | null = null;
  if (!opts.noWallet) {
    const member = env.repo.createMember({
      name: `wallet_${opts.username}`,
      totalCostLimitCny: opts.walletCny === undefined ? 100 : opts.walletCny,
      enforceTotalCostLimit: opts.enforceTotalCostLimit ?? true,
    });
    walletId = member.id;
  }
  const user = await env.identity.createUser({
    username: opts.username,
    displayName: opts.displayName ?? opts.username,
    password: 'Password123!',
    role: opts.role ?? 'user',
    walletMemberId: walletId,
    mustChangePassword: opts.mustChangePassword ?? false,
  });
  let cookie = '';
  if (!opts.mustChangePassword) {
    const loginRes = await env.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: opts.username, password: 'Password123!' }),
    });
    expect(loginRes.status).toBe(200);
    cookie = extractSessionCookie(loginRes);
  }
  return { userId: user.id, walletId, cookie };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openRuntimes.length > 0) {
    try {
      openRuntimes.pop()!.close();
    } catch {
      // ignore
    }
  }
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

describe('Phase 2B Audit Round 1 (B-F1): Org Funds, Complaints, Governance & Ledger', () => {
  it('P0-1: org complaint 1x refund & 4x fraud payout credit org_wallet + reverse 3-layer buckets + 0-drift sentinel + block removed member', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();

    const operator = await createUser(env, {
      username: 'p01_op',
      role: 'operator',
      walletCny: 50,
    });
    const seller = await createUser(env, {
      username: 'p01_seller',
      walletCny: 100,
    });
    const merchant = env.identity.createMerchant({
      ownerUserId: seller.userId,
      name: 'P01 Seller',
      requiredDepositCny: 50,
      settlementDelayDays: 7,
      commissionRate: 0.1,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: merchant.id,
      amountCny: 50,
    });
    env.repo.createChannel({
      name: 'Seller DeepSeek',
      providerPreset: 'deepseek-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-p01-seller',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'public',
      sourceType: 'official_payg',
      enabled: true,
    });

    const owner = await createUser(env, { username: 'p01_owner', walletCny: 100 });
    const dev = await createUser(env, { username: 'p01_dev', walletCny: 20 });

    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Complaint Org', monthlyBudgetMicroCny: 50_000_000 }),
    });
    expect(orgRes.status).toBe(201);
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    expect(
      (
        await env.app.request(`/api/orgs/${orgId}/fund`, {
          method: 'POST',
          headers: { cookie: owner.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ amountMicroCny: 30_000_000 }),
        })
      ).status,
    ).toBe(200);

    const projRes = await env.app.request(`/api/orgs/${orgId}/projects`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Proj Alpha', monthlyBudgetMicroCny: 20_000_000 }),
    });
    const projId = ((await projRes.json()) as { project: { id: string } }).project.id;

    await env.app.request(`/api/orgs/${orgId}/members`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        userId: dev.userId,
        role: 'member',
        monthlyBudgetMicroCny: 20_000_000,
      }),
    });

    const keyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: dev.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Dev Org Key', orgProjectId: projId }),
    });
    expect(keyRes.status).toBe(201);
    const keyJson = (await keyRes.json()) as {
      key: { id: string };
      plaintextKey: string;
    };

    // Execute 3 org requests (each ¥2.00 = 2_000_000 micro-CNY)
    for (let i = 0; i < 3; i++) {
      const r = await env.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${keyJson.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: `req-${i}` }],
        }),
      });
      expect(r.status).toBe(200);
    }

    const logs = env.db.raw
      .prepare('SELECT id, created_at FROM request_logs WHERE org_id = ? ORDER BY created_at ASC')
      .all(orgId) as Array<{ id: string; created_at: number }>;
    expect(logs.length).toBe(3);

    const monthKey = getBeijingMonthKey(logs[0]!.created_at);
    const billingRepo = getOrgBillingRepository(env.db);
    // Warm hot cache before complaint resolution
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'org', orgId).spentMicroCny).toBe(6_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'member', dev.userId).spentMicroCny).toBe(6_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'project', projId).spentMicroCny).toBe(6_000_000);

    // 1) 1x refund on req #1
    const cmp1Res = await env.app.request('/api/complaints', {
      method: 'POST',
      headers: { cookie: dev.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: logs[0]!.id,
        reasonCode: 'garbled_or_truncated',
        userEvidence: 'truncated response',
      }),
    });
    expect(cmp1Res.status).toBe(201);
    const cmp1Id = ((await cmp1Res.json()) as { complaint: { id: string } }).complaint.id;

    const res1 = await env.app.request(`/api/complaints/${cmp1Id}/resolve`, {
      method: 'POST',
      headers: { cookie: operator.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'upheld_refund_1x', resolutionNote: '1x ok' }),
    });
    expect(res1.status).toBe(200);

    const orgAfter1x = env.db.raw
      .prepare('SELECT wallet_balance_micro_cny, used_micro_cny FROM organizations WHERE id = ?')
      .get(orgId) as { wallet_balance_micro_cny: number; used_micro_cny: number };
    expect(orgAfter1x.wallet_balance_micro_cny).toBe(26_000_000); // 30 - 6 + 2
    expect(orgAfter1x.used_micro_cny).toBe(4_000_000); // 6 - 2

    const keyAfter1x = env.db.raw
      .prepare('SELECT used_cost_cny FROM api_keys WHERE id = ?')
      .get(keyJson.key.id) as { used_cost_cny: number };
    expect(keyAfter1x.used_cost_cny).toBeCloseTo(4, 6);

    // Hot cache must be invalidated & all 3 bucket dimensions decremented
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'org', orgId).spentMicroCny).toBe(4_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'member', dev.userId).spentMicroCny).toBe(4_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'project', projId).spentMicroCny).toBe(4_000_000);

    const sentinel1x = runLedgerReconciliationCheck({ db: env.db });
    expect(sentinel1x.allOk).toBe(true);
    expect(sentinel1x.ledgerSumMicro).toBe(0);
    expect(sentinel1x.walletMismatches).toEqual([]);

    // 2) 4x fraud arbitration on req #2 -> 1x refund (¥2) + 3x compensation (¥6) BOTH into org_wallet!
    const cmp2Res = await env.app.request('/api/complaints', {
      method: 'POST',
      headers: { cookie: dev.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: logs[1]!.id,
        reasonCode: 'suspected_fake_model',
        userEvidence: 'fake model evidence',
      }),
    });
    expect(cmp2Res.status).toBe(201);
    const cmp2Id = ((await cmp2Res.json()) as { complaint: { id: string } }).complaint.id;

    const res2 = await env.app.request(`/api/complaints/${cmp2Id}/resolve`, {
      method: 'POST',
      headers: { cookie: operator.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'upheld_fraud_4x', resolutionNote: 'fraud 4x' }),
    });
    expect(res2.status).toBe(200);

    const orgAfter4x = env.db.raw
      .prepare('SELECT wallet_balance_micro_cny, used_micro_cny FROM organizations WHERE id = ?')
      .get(orgId) as { wallet_balance_micro_cny: number; used_micro_cny: number };
    expect(orgAfter4x.wallet_balance_micro_cny).toBe(34_000_000); // 26 + 2 (refund) + 6 (3x comp)
    expect(orgAfter4x.used_micro_cny).toBe(2_000_000); // 4 - 2

    // Dev personal wallet MUST NOT receive org fraud compensation
    const devWallet = env.repo.getMemberById(dev.walletId!)!;
    expect(devWallet.earnedCny).toBe(0);

    const compLedger = env.db.raw
      .prepare(
        `SELECT account_type, account_id, amount_cny
         FROM ledger_entries
         WHERE request_id = ? AND kind = 'fraud_compensation'`,
      )
      .all(logs[1]!.id) as Array<{
      account_type: string;
      account_id: string;
      amount_cny: number;
    }>;
    expect(compLedger).toEqual([
      { account_type: 'org_wallet', account_id: orgId, amount_cny: 6 },
    ]);

    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'org', orgId).spentMicroCny).toBe(2_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'member', dev.userId).spentMicroCny).toBe(2_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'project', projId).spentMicroCny).toBe(2_000_000);

    const sentinel4x = runLedgerReconciliationCheck({ db: env.db });
    expect(sentinel4x.allOk).toBe(true);
    expect(sentinel4x.ledgerSumMicro).toBe(0);
    expect(sentinel4x.walletMismatches).toEqual([]);

    // 3) Removed member is forbidden (403) from filing complaint on org req #3
    const rmRes = await env.app.request(`/api/orgs/${orgId}/members/${dev.userId}`, {
      method: 'DELETE',
      headers: { cookie: owner.cookie },
    });
    expect(rmRes.status).toBe(200);

    const cmp3Res = await env.app.request('/api/complaints', {
      method: 'POST',
      headers: { cookie: dev.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: logs[2]!.id,
        reasonCode: 'billing_dispute',
      }),
    });
    expect(cmp3Res.status).toBe(403);
  });

  it('P0-2 & P0-3: blocks unlimited/soft-limit personal wallet minting and deducts in-flight pendingCostCny during org funding', async () => {
    const env = setupEnv();
    const unlimitedOwner = await createUser(env, {
      username: 'unlim_owner',
      walletCny: null,
      enforceTotalCostLimit: true,
    });
    const softOwner = await createUser(env, {
      username: 'soft_owner',
      walletCny: 100,
      enforceTotalCostLimit: false,
    });
    const hardOwner = await createUser(env, {
      username: 'hard_owner',
      walletCny: 10,
      enforceTotalCostLimit: true,
    });

    const makeOrg = async (cookie: string, name: string) => {
      const r = await env.app.request('/api/orgs', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { org: { id: string } }).org.id;
    };

    const orgUnlim = await makeOrg(unlimitedOwner.cookie, 'Unlim Org');
    const orgSoft = await makeOrg(softOwner.cookie, 'Soft Org');
    const orgHard = await makeOrg(hardOwner.cookie, 'Hard Org');

    // P0-2: Unlimited wallet rejected (400)
    const rUnlim = await env.app.request(`/api/orgs/${orgUnlim}/fund`, {
      method: 'POST',
      headers: { cookie: unlimitedOwner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 5_000_000 }),
    });
    expect(rUnlim.status).toBe(400);

    // P0-2: Soft-limit wallet rejected (400)
    const rSoft = await env.app.request(`/api/orgs/${orgSoft}/fund`, {
      method: 'POST',
      headers: { cookie: softOwner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 5_000_000 }),
    });
    expect(rSoft.status).toBe(400);

    // P0-3: Hard-limit wallet (¥10) with ¥8 in-flight reservation -> ¥5 transfer MUST fail (402), ¥2 succeeds
    const personalKey = env.repo.createApiKey({
      name: 'Hard Owner Personal Key',
      memberId: hardOwner.walletId,
      ownerUserId: hardOwner.userId,
    });
    const leaseId = env.runtime.reservePendingCost(
      personalKey.record.id,
      hardOwner.walletId,
      8,
    );
    expect(env.runtime.getMemberPendingCost(hardOwner.walletId!)).toBeCloseTo(8, 6);

    const rOver = await env.app.request(`/api/orgs/${orgHard}/fund`, {
      method: 'POST',
      headers: { cookie: hardOwner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 5_000_000 }),
    });
    expect(rOver.status).toBe(402);

    const rFit = await env.app.request(`/api/orgs/${orgHard}/fund`, {
      method: 'POST',
      headers: { cookie: hardOwner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 2_000_000 }),
    });
    expect(rFit.status).toBe(200);

    env.runtime.releasePendingCost(leaseId);
    expect(runLedgerReconciliationCheck({ db: env.db }).allOk).toBe(true);
  });

  it('P1-1: DELETE /api/me/keys/:id blocks team keys & users.ts wallet bind/rebind/unbind never mutates team keys', async () => {
    const env = setupEnv();
    const operator = await createUser(env, {
      username: 'p11_op',
      role: 'operator',
      walletCny: 50,
    });
    const user = await createUser(env, {
      username: 'p11_user',
      walletCny: 20,
    });

    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: user.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'P11 Org' }),
    });
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    const orgKeyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: user.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Team Key' }),
    });
    const orgKeyId = ((await orgKeyRes.json()) as { key: { id: string } }).key.id;

    const personalKeyRes = await env.app.request('/api/me/keys', {
      method: 'POST',
      headers: { cookie: user.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Personal Key' }),
    });
    const personalKeyId = ((await personalKeyRes.json()) as { key: { id: string } }).key.id;

    // DELETE /api/me/keys/:orgKeyId MUST return 403 and keep key intact
    const delOrgViaMe = await env.app.request(`/api/me/keys/${orgKeyId}`, {
      method: 'DELETE',
      headers: { cookie: user.cookie },
    });
    expect(delOrgViaMe.status).toBe(403);
    expect(env.repo.getApiKeyById(orgKeyId)).toBeTruthy();

    // Unbind -> bind new -> rebind personal wallet via PATCH /api/users/:id
    const walletB = env.repo.createMember({ name: 'wallet_p11_b', totalCostLimitCny: 30, enforceTotalCostLimit: true });
    const walletC = env.repo.createMember({ name: 'wallet_p11_c', totalCostLimitCny: 40, enforceTotalCostLimit: true });

    expect(
      (
        await env.app.request(`/api/users/${user.userId}`, {
          method: 'PATCH',
          headers: { cookie: operator.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ walletMemberId: null }),
        })
      ).status,
    ).toBe(200);
    expect(env.repo.getApiKeyById(personalKeyId)?.memberId).toBeNull();
    expect(env.repo.getApiKeyById(personalKeyId)?.enabled).toBe(false);
    expect(env.repo.getApiKeyById(orgKeyId)?.memberId).toBeNull();
    expect(env.repo.getApiKeyById(orgKeyId)?.enabled).toBe(true);
    expect(env.repo.getApiKeyById(orgKeyId)?.orgId).toBe(orgId);

    // Bind walletB (previously null -> exercises `WHERE owner_user_id = ? AND member_id IS NULL AND org_id IS NULL`)
    expect(
      (
        await env.app.request(`/api/users/${user.userId}`, {
          method: 'PATCH',
          headers: { cookie: operator.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ walletMemberId: walletB.id }),
        })
      ).status,
    ).toBe(200);
    expect(env.repo.getApiKeyById(personalKeyId)?.memberId).toBe(walletB.id);
    expect(env.repo.getApiKeyById(orgKeyId)?.memberId).toBeNull();

    // Rebind walletB -> walletC
    expect(
      (
        await env.app.request(`/api/users/${user.userId}`, {
          method: 'PATCH',
          headers: { cookie: operator.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ walletMemberId: walletC.id }),
        })
      ).status,
    ).toBe(200);
    expect(env.repo.getApiKeyById(personalKeyId)?.memberId).toBe(walletC.id);
    expect(env.repo.getApiKeyById(orgKeyId)?.memberId).toBeNull();
  });

  it('P1-2: countActiveOwners joins active users, blocks disable/delete of sole active owner (409), and deleteUser cleans up org memberships & disables team keys', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();
    env.repo.createChannel({
      name: 'P12 Plat',
      providerPreset: 'deepseek-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-p12',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      enabled: true,
    });

    const operator = await createUser(env, { username: 'p12_op', role: 'operator' });
    const ownerA = await createUser(env, { username: 'p12_owner_a' });
    const ownerB = await createUser(env, { username: 'p12_owner_b' });
    const dev = await createUser(env, { username: 'p12_dev' });

    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Governance Org' }),
    });
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    await env.app.request(`/api/orgs/${orgId}/fund`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 20_000_000 }),
    });

    await env.app.request(`/api/orgs/${orgId}/members`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: ownerB.userId, role: 'owner' }),
    });
    await env.app.request(`/api/orgs/${orgId}/members`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: dev.userId, role: 'member' }),
    });

    // Disabling ownerB succeeds since ownerA is still an active owner
    expect(
      (
        await env.app.request(`/api/users/${ownerB.userId}`, {
          method: 'PATCH',
          headers: { cookie: operator.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'disabled' }),
        })
      ).status,
    ).toBe(200);

    // OwnerB is disabled -> OwnerA is now the ONLY active owner!
    // OwnerA cannot self-demote or self-remove (409)
    expect(
      (
        await env.app.request(`/api/orgs/${orgId}/members/${ownerA.userId}`, {
          method: 'PATCH',
          headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'member' }),
        })
      ).status,
    ).toBe(409);

    // Operator cannot disable or delete OwnerA while sole active owner (409)
    expect(
      (
        await env.app.request(`/api/users/${ownerA.userId}`, {
          method: 'PATCH',
          headers: { cookie: operator.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'disabled' }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await env.app.request(`/api/users/${ownerA.userId}`, {
          method: 'DELETE',
          headers: { cookie: operator.cookie },
        })
      ).status,
    ).toBe(409);

    // Dev issues a team key, warms cache with a real request, then gets deleted
    const devKeyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: dev.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Dev Key To Disable' }),
    });
    const devKey = (await devKeyRes.json()) as {
      key: { id: string };
      plaintextKey: string;
    };
    const warmCall = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${devKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'warm' }],
      }),
    });
    expect(warmCall.status).toBe(200);

    const delDev = await env.app.request(`/api/users/${dev.userId}`, {
      method: 'DELETE',
      headers: { cookie: operator.cookie },
    });
    expect(delDev.status).toBe(200);

    const membershipRow = env.db.raw
      .prepare('SELECT status FROM org_memberships WHERE org_id = ? AND user_id = ?')
      .get(orgId, dev.userId) as { status: string };
    expect(membershipRow.status).toBe('removed');

    const keyRow = env.db.raw
      .prepare('SELECT enabled FROM api_keys WHERE id = ?')
      .get(devKey.key.id) as { enabled: number };
    expect(keyRow.enabled).toBe(0);

    const afterDeleteCall = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${devKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'must fail' }],
      }),
    });
    expect([401, 403]).toContain(afterDeleteCall.status);
  });

  it('P1-3: deleteProject disables project-bound keys & demoting member to viewer disables team keys with immediate cache invalidation', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();
    env.repo.createChannel({
      name: 'P13 Plat',
      providerPreset: 'deepseek-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-p13',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      enabled: true,
    });

    const owner = await createUser(env, { username: 'p13_owner' });
    const member = await createUser(env, { username: 'p13_member' });

    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Project Guard Org' }),
    });
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    await env.app.request(`/api/orgs/${orgId}/fund`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 20_000_000 }),
    });
    await env.app.request(`/api/orgs/${orgId}/members`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: member.userId, role: 'member' }),
    });

    const projRes = await env.app.request(`/api/orgs/${orgId}/projects`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Tight Proj', monthlyBudgetMicroCny: 5_000_000 }),
    });
    const projId = ((await projRes.json()) as { project: { id: string } }).project.id;

    const projKeyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: member.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Proj Scoped Key', orgProjectId: projId }),
    });
    const projKey = (await projKeyRes.json()) as {
      key: { id: string };
      plaintextKey: string;
    };

    const freeKeyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: member.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Member Org Key' }),
    });
    const freeKey = (await freeKeyRes.json()) as {
      key: { id: string };
      plaintextKey: string;
    };

    // Warm both keys in cache
    for (const k of [projKey.plaintextKey, freeKey.plaintextKey]) {
      const r = await env.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      expect(r.status).toBe(200);
    }

    // Delete project -> projKey MUST be disabled immediately (never unleashed as unrestricted org key)
    expect(
      (
        await env.app.request(`/api/orgs/${orgId}/projects/${projId}`, {
          method: 'DELETE',
          headers: { cookie: owner.cookie },
        })
      ).status,
    ).toBe(200);

    const projKeyRec = env.repo.getApiKeyById(projKey.key.id)!;
    expect(projKeyRec.orgProjectId).toBeNull();
    expect(projKeyRec.enabled).toBe(false);

    const projKeyRetry = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${projKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'after delete project' }],
      }),
    });
    expect([401, 403]).toContain(projKeyRetry.status);

    // Demote member to viewer -> freeKey MUST be disabled immediately & cache cleared
    expect(
      (
        await env.app.request(`/api/orgs/${orgId}/members/${member.userId}`, {
          method: 'PATCH',
          headers: { cookie: owner.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'viewer' }),
        })
      ).status,
    ).toBe(200);

    expect(env.repo.getApiKeyById(freeKey.key.id)!.enabled).toBe(false);
    const viewerRetry = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${freeKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'after demote viewer' }],
      }),
    });
    expect([401, 403]).toContain(viewerRetry.status);
  });

  it('P1-6: personal /api/me/ledger, /api/me/ledger/export, UI helpers & i18n all include org_fund', async () => {
    const env = setupEnv();
    const owner = await createUser(env, { username: 'p16_owner', walletCny: 50 });

    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ledger Org' }),
    });
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    expect(
      (
        await env.app.request(`/api/orgs/${orgId}/fund`, {
          method: 'POST',
          headers: { cookie: owner.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ amountMicroCny: 12_500_000 }),
        })
      ).status,
    ).toBe(200);

    const ledgerRes = await env.app.request('/api/me/ledger?kind=org_fund', {
      headers: { cookie: owner.cookie },
    });
    expect(ledgerRes.status).toBe(200);
    const ledgerJson = (await ledgerRes.json()) as {
      items: Array<{ kind: string; amountCny: number; accountType: string }>;
      total: number;
    };
    expect(ledgerJson.total).toBe(1);
    expect(ledgerJson.items[0]!.kind).toBe('org_fund');
    expect(ledgerJson.items[0]!.accountType).toBe('wallet');
    expect(ledgerJson.items[0]!.amountCny).toBe(-12.5);

    const exportJsonRes = await env.app.request(
      '/api/me/ledger/export?format=json&kind=org_fund',
      { headers: { cookie: owner.cookie } },
    );
    expect(exportJsonRes.status).toBe(200);
    const exportedJson = (await exportJsonRes.json()) as {
      total: number;
      items: Array<{ kind: string; amountCny: number }>;
    };
    expect(exportedJson.total).toBe(1);
    expect(exportedJson.items[0]!.kind).toBe('org_fund');

    const exportCsvRes = await env.app.request(
      '/api/me/ledger/export?format=csv&kind=org_fund',
      { headers: { cookie: owner.cookie } },
    );
    expect(exportCsvRes.status).toBe(200);
    expect(await exportCsvRes.text()).toContain('org_fund');

    // UI helpers & i18n parity
    expect(LEDGER_KIND_OPTIONS.some((o) => o.value === 'org_fund')).toBe(true);
    expect(getLedgerKindMeta('org_fund').label).toBe('团队资金划转');
    expect(zhCN.workspace.ledger.typeOrgFund).toBe('团队资金划转');
    expect(en.workspace.ledger.typeOrgFund).toBe('Team Wallet Transfer');
  });

  it('P2-2: member views redact sensitive org fields & /api/me/* strictly isolates team keys/logs (including 20-key cap)', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();
    const byokUpstream = await startMockUpstream();

    env.repo.createChannel({
      name: 'P22 Plat',
      providerPreset: 'deepseek-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-p22',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      enabled: true,
    });

    const owner = await createUser(env, { username: 'p22_owner', walletCny: 100 });
    const member = await createUser(env, { username: 'p22_member', walletCny: 50 });

    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Redacted Org',
        monthlyBudgetMicroCny: 2_500_000, // ¥2.50 so ¥2.00 spend triggers 80% org alert
        alertThresholds: [80],
      }),
    });
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    await env.app.request(`/api/orgs/${orgId}/fund`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 25_000_000 }),
    });

    const projRes = await env.app.request(`/api/orgs/${orgId}/projects`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Secret Project', monthlyBudgetMicroCny: 9_000_000 }),
    });
    const projId = ((await projRes.json()) as { project: { id: string } }).project.id;

    await env.app.request(`/api/orgs/${orgId}/byok-channels`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Corp Direct BYOK',
        baseUrl: byokUpstream.baseUrl,
        apiKey: 'sk-corp-byok-secret-xyz999',
        protocols: ['openai-chat'],
        models: ['deepseek-chat'],
      }),
    });

    await env.app.request(`/api/orgs/${orgId}/members`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        userId: member.userId,
        role: 'member',
        monthlyBudgetMicroCny: 10_000_000,
      }),
    });

    // Owner spends ¥2.00 -> triggers 80% org-level alert
    const ownerOrgKeyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Owner Key', orgProjectId: projId }),
    });
    const ownerOrgPlain = (
      (await ownerOrgKeyRes.json()) as { plaintextKey: string }
    ).plaintextKey;
    expect(
      (
        await env.app.request('/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${ownerOrgPlain}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'deepseek-chat',
            messages: [{ role: 'user', content: 'trigger org 80% alert' }],
          }),
        })
      ).status,
    ).toBe(200);

    // Member checks all endpoints -> sensitive team fields MUST be redacted
    const listRes = await env.app.request('/api/orgs', {
      headers: { cookie: member.cookie },
    });
    const listJson = (await listRes.json()) as {
      items: Array<{
        org: {
          walletBalanceMicroCny: number | null;
          usedMicroCny: number | null;
          monthlyBudgetMicroCny: number | null;
        };
        orgMonthSpentMicroCny: number | null;
        orgMonthByokSpentMicroCny: number | null;
      }>;
    };
    expect(listJson.items[0]!.org.walletBalanceMicroCny).toBeNull();
    expect(listJson.items[0]!.org.usedMicroCny).toBeNull();
    expect(listJson.items[0]!.org.monthlyBudgetMicroCny).toBeNull();
    expect(listJson.items[0]!.orgMonthSpentMicroCny).toBeNull();

    const detailRes = await env.app.request(`/api/orgs/${orgId}`, {
      headers: { cookie: member.cookie },
    });
    const detailJson = (await detailRes.json()) as {
      org: { walletBalanceMicroCny: number | null; usedMicroCny: number | null; monthlyBudgetMicroCny: number | null };
      orgMonthSpentMicroCny: number | null;
      memberMonthSpentMicroCny: number;
    };
    expect(detailJson.org.walletBalanceMicroCny).toBeNull();
    expect(detailJson.org.usedMicroCny).toBeNull();
    expect(detailJson.org.monthlyBudgetMicroCny).toBeNull();
    expect(detailJson.orgMonthSpentMicroCny).toBeNull();
    expect(detailJson.memberMonthSpentMicroCny).toBe(0);

    const projListRes = await env.app.request(`/api/orgs/${orgId}/projects`, {
      headers: { cookie: member.cookie },
    });
    const projListJson = (await projListRes.json()) as {
      items: Array<{
        id: string;
        name: string;
        monthlyBudgetMicroCny: number | null;
        monthSpentMicroCny: number | null;
        monthByokSpentMicroCny: number | null;
        monthRequestCount: number | null;
      }>;
    };
    expect(projListJson.items[0]!.name).toBe('Secret Project');
    expect(projListJson.items[0]!.monthlyBudgetMicroCny).toBeNull();
    expect(projListJson.items[0]!.monthSpentMicroCny).toBeNull();
    expect(projListJson.items[0]!.monthByokSpentMicroCny).toBeNull();
    expect(projListJson.items[0]!.monthRequestCount).toBeNull();

    const byokListRes = await env.app.request(`/api/orgs/${orgId}/byok-channels`, {
      headers: { cookie: member.cookie },
    });
    const byokListText = await byokListRes.text();
    expect(byokListText).not.toContain(byokUpstream.baseUrl);
    expect(byokListText).not.toContain('sk-corp');
    const byokListJson = JSON.parse(byokListText) as {
      items: Array<{ name: string; baseUrl: string | null; keyPrefix: string | null }>;
    };
    expect(byokListJson.items[0]!.name).toBe('Corp Direct BYOK');
    expect(byokListJson.items[0]!.baseUrl).toBeNull();
    expect(byokListJson.items[0]!.keyPrefix).toBeNull();

    const billingRes = await env.app.request(`/api/orgs/${orgId}/billing`, {
      headers: { cookie: member.cookie },
    });
    const billingJson = (await billingRes.json()) as {
      walletBalanceMicroCny: number | null;
      alerts: Array<{ scopeType: string }>;
    };
    expect(billingJson.walletBalanceMicroCny).toBeNull();
    expect(billingJson.alerts.some((a) => a.scopeType === 'org')).toBe(false);

    // Personal workspace isolation: 20 team keys MUST NOT appear in /api/me/keys or block creating a personal key!
    let memberTeamPlain = '';
    let memberTeamKeyId = '';
    for (let i = 0; i < 20; i++) {
      const tkRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
        method: 'POST',
        headers: { cookie: member.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: `TeamKey-${i}` }),
      });
      expect(tkRes.status).toBe(201);
      if (i === 0) {
        const j = (await tkRes.json()) as { key: { id: string }; plaintextKey: string };
        memberTeamKeyId = j.key.id;
        memberTeamPlain = j.plaintextKey;
      }
    }

    // Creating personal key still succeeds despite 20 team keys
    const pKeyRes = await env.app.request('/api/me/keys', {
      method: 'POST',
      headers: { cookie: member.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'My Personal Key' }),
    });
    expect(pKeyRes.status).toBe(201);
    const pKey = (await pKeyRes.json()) as { key: { id: string }; plaintextKey: string };

    const meKeysRes = await env.app.request('/api/me/keys', {
      headers: { cookie: member.cookie },
    });
    const meKeysJson = (await meKeysRes.json()) as { keys: Array<{ id: string }> };
    expect(meKeysJson.keys.map((k) => k.id)).toEqual([pKey.key.id]);

    // Raise org monthly cap so member's team call succeeds, then make 1 personal call + 1 team call
    await env.app.request(`/api/orgs/${orgId}`, {
      method: 'PATCH',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ monthlyBudgetMicroCny: 20_000_000 }),
    });
    expect(
      (
        await env.app.request('/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${pKey.plaintextKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'personal' }] }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await env.app.request('/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${memberTeamPlain}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'team' }] }),
        })
      ).status,
    ).toBe(200);

    // /api/me/logs and /api/me/logs/export return ONLY the 1 personal log
    const meLogsRes = await env.app.request('/api/me/logs', {
      headers: { cookie: member.cookie },
    });
    const meLogsJson = (await meLogsRes.json()) as {
      total: number;
      items: Array<{ apiKeyId: string }>;
    };
    expect(meLogsJson.total).toBe(1);
    expect(meLogsJson.items[0]!.apiKeyId).toBe(pKey.key.id);

    const meLogsTeamFilter = await env.app.request(
      `/api/me/logs?apiKeyId=${memberTeamKeyId}`,
      { headers: { cookie: member.cookie } },
    );
    expect(((await meLogsTeamFilter.json()) as { total: number }).total).toBe(0);

    const meExportLogsRes = await env.app.request(
      '/api/me/logs/export?format=json',
      { headers: { cookie: member.cookie } },
    );
    const meExportLogs = (await meExportLogsRes.json()) as {
      total: number;
      items: Array<{ apiKeyId: string }>;
    };
    expect(meExportLogs.total).toBe(1);
    expect(meExportLogs.items[0]!.apiKeyId).toBe(pKey.key.id);
  });

  it('P2-3 & orgs.ts hardening: super Admin Key mustChangePassword/audit/touchLastUsed, keys.ts org-key protection, exposeUpstreamQuota=false & enforce*=true defaults', async () => {
    const env = setupEnv();
    const operator = await createUser(env, { username: 'p23_op', role: 'operator' });
    const owner = await createUser(env, { username: 'p23_owner', role: 'operator' });
    const mustChangeOwner = await createUser(env, {
      username: 'p23_mustchg',
      role: 'operator',
      mustChangePassword: true,
    });

    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'P23 Org' }),
    });
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    // Add mustChangeOwner as owner directly
    await env.app.request(`/api/orgs/${orgId}/members`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: mustChangeOwner.userId, role: 'owner' }),
    });

    const adminKeysRepo = new AdminKeysRepo(env.db);
    const mustChgAdminKey = adminKeysRepo.createAdminKey({
      name: 'must-chg-super',
      scopes: ['super'],
      createdByUserId: mustChangeOwner.userId,
    });
    const ownerSuperKey = adminKeysRepo.createAdminKey({
      name: 'owner-super',
      scopes: ['super'],
      createdByUserId: owner.userId,
    });
    const outsiderSuperKey = adminKeysRepo.createAdminKey({
      name: 'outsider-super',
      scopes: ['super'],
      createdByUserId: operator.userId,
    });

    // Creator with mustChangePassword=true -> 403 + security audit
    const rMustChg = await env.app.request(`/api/orgs/${orgId}`, {
      headers: { authorization: `Bearer ${mustChgAdminKey.plaintextKey}` },
    });
    expect(rMustChg.status).toBe(403);

    // Valid owner super Admin Key -> 200 + updates last_used_at + writes admin_key_used audit
    const rValid = await env.app.request(`/api/orgs/${orgId}`, {
      headers: { authorization: `Bearer ${ownerSuperKey.plaintextKey}` },
    });
    expect(rValid.status).toBe(200);
    const akRow = env.db.raw
      .prepare('SELECT last_used_at FROM admin_api_keys WHERE id = ?')
      .get(ownerSuperKey.record.id) as { last_used_at: number | null };
    expect(akRow.last_used_at).not.toBeNull();

    const auditCount = env.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt FROM security_audit_logs
         WHERE target_id = ? AND action = 'admin_key_used'`,
      )
      .get(ownerSuperKey.record.id) as { cnt: number };
    expect(auditCount.cnt).toBeGreaterThanOrEqual(1);

    // orgs.ts hardening: exposeUpstreamQuota=false & enforce*=true by default when limits supplied
    const orgKeyCreate = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Hardened Org Key',
        dailyCostLimitCny: 5,
        monthlyCostLimitCny: 20,
        totalCostLimitCny: 50,
      }),
    });
    expect(orgKeyCreate.status).toBe(201);
    const createdKey = ((await orgKeyCreate.json()) as {
      key: {
        id: string;
        exposeUpstreamQuota: boolean;
        dailyCostSoftLimitCny: number | null;
        enforceDailyCostLimit: boolean;
        enforceMonthlyCostLimit: boolean;
        enforceTotalCostLimit: boolean;
      };
    }).key;
    expect(createdKey.exposeUpstreamQuota).toBe(false);
    expect(createdKey.dailyCostSoftLimitCny).toBe(5);
    expect(createdKey.enforceDailyCostLimit).toBe(true);
    expect(createdKey.enforceMonthlyCostLimit).toBe(true);
    expect(createdKey.enforceTotalCostLimit).toBe(true);

    // Explicit enforce*=false is respected
    const softKeyCreate = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Explicit Soft Key',
        totalCostLimitCny: 50,
        enforceTotalCostLimit: false,
      }),
    });
    expect(softKeyCreate.status).toBe(201);
    const softKey = ((await softKeyCreate.json()) as {
      key: { id: string; enforceTotalCostLimit: boolean; enforceMonthlyCostLimit: boolean };
    }).key;
    expect(softKey.enforceTotalCostLimit).toBe(false);

    // PATCH setting monthlyCostLimitCny defaults enforceMonthlyCostLimit to true
    const patchSoft = await env.app.request(`/api/orgs/${orgId}/keys/${softKey.id}`, {
      method: 'PATCH',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ monthlyCostLimitCny: 15 }),
    });
    expect(patchSoft.status).toBe(200);
    expect(
      ((await patchSoft.json()) as { key: { enforceMonthlyCostLimit: boolean } })
        .key.enforceMonthlyCostLimit,
    ).toBe(true);

    // keys.ts: forbidding binding personal memberId onto an org key
    const bindMemberRes = await env.app.request(`/api/keys/${createdKey.id}`, {
      method: 'PATCH',
      headers: { cookie: operator.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ memberId: owner.walletId }),
    });
    expect(bindMemberRes.status).toBe(400);
    expect(env.repo.getApiKeyById(createdKey.id)?.memberId).toBeNull();

    // keys.ts: non-org-owner super Admin Key CANNOT rotate org key (403)
    const outsiderRotate = await env.app.request(
      `/api/keys/${createdKey.id}/rotate`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${outsiderSuperKey.plaintextKey}` },
      },
    );
    expect(outsiderRotate.status).toBe(403);

    // Org-owner super Admin Key CAN rotate org key (200)
    const ownerRotate = await env.app.request(
      `/api/keys/${createdKey.id}/rotate`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${ownerSuperKey.plaintextKey}` },
      },
    );
    expect(ownerRotate.status).toBe(200);
  });

  it('P2-5: org export computes per-request BYOK reference cost, enforces restrictUserId, and isolates cross-org JOINs', async () => {
    const env = setupEnv();
    const byokUpstream = await startMockUpstream();

    const ownerA = await createUser(env, { username: 'p25_owner_a' });
    const devA = await createUser(env, { username: 'p25_dev_a' });
    const ownerB = await createUser(env, { username: 'p25_owner_b' });

    const orgARes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Export Org A', byokStrategy: 'byok_only' }),
    });
    const orgAId = ((await orgARes.json()) as { org: { id: string } }).org.id;

    const orgBRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: ownerB.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Export Org B', byokStrategy: 'byok_only' }),
    });
    const orgBId = ((await orgBRes.json()) as { org: { id: string } }).org.id;

    await env.app.request(`/api/orgs/${orgAId}/members`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: devA.userId, role: 'member' }),
    });

    const byokARes = await env.app.request(`/api/orgs/${orgAId}/byok-channels`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'OrgA BYOK',
        baseUrl: byokUpstream.baseUrl,
        apiKey: 'sk-p25-orga-secret',
        protocols: ['openai-chat'],
        models: ['deepseek-chat'],
      }),
    });
    expect(byokARes.status).toBe(201);

    const projBRes = await env.app.request(`/api/orgs/${orgBId}/projects`, {
      method: 'POST',
      headers: { cookie: ownerB.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'CONFIDENTIAL_ORG_B_PROJECT' }),
    });
    const projBId = ((await projBRes.json()) as { project: { id: string } }).project.id;

    const ownerKeyRes = await env.app.request(`/api/orgs/${orgAId}/keys`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'OwnerA BYOK Key' }),
    });
    const ownerPlain = ((await ownerKeyRes.json()) as { plaintextKey: string }).plaintextKey;

    const devKeyRes = await env.app.request(`/api/orgs/${orgAId}/keys`, {
      method: 'POST',
      headers: { cookie: devA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DevA BYOK Key' }),
    });
    const devPlain = ((await devKeyRes.json()) as { plaintextKey: string }).plaintextKey;

    for (const key of [ownerPlain, devPlain]) {
      const r = await env.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: 'byok export test' }],
        }),
      });
      expect(r.status).toBe(200);
    }

    // Simulate dirty cross-org project_id on Org A's log -> JOIN guard MUST prevent Org B project name leak
    env.db.raw
      .prepare('UPDATE request_logs SET org_project_id = ? WHERE org_id = ?')
      .run(projBId, orgAId);

    // Owner JSON export: per-request byokRefCostCny === 2, no Org B project name leak
    const ownerJsonExp = exportOrgMonthlyBilling({
      db: env.db,
      orgId: orgAId,
      format: 'json',
      viewerRole: 'owner',
      viewerUserId: ownerA.userId,
    });
    const parsedOwnerJson = JSON.parse(ownerJsonExp.body) as {
      records: Array<{
        memberUserId: string;
        projectName: string;
        costCny: number;
        byokRefCostCny: number;
      }>;
    };
    expect(parsedOwnerJson.records.length).toBe(2);
    for (const rec of parsedOwnerJson.records) {
      expect(rec.costCny).toBe(0);
      expect(rec.byokRefCostCny).toBe(2);
      expect(rec.projectName).toBe('');
    }
    expect(ownerJsonExp.body).not.toContain('CONFIDENTIAL_ORG_B_PROJECT');

    // Owner CSV export: request_detail rows show 2 (not 0) in BYOK reference cost column
    const ownerCsvExp = exportOrgMonthlyBilling({
      db: env.db,
      orgId: orgAId,
      format: 'csv',
      viewerRole: 'owner',
      viewerUserId: ownerA.userId,
    });
    const detailLines = ownerCsvExp.body
      .split('\r\n')
      .filter((line) => line.startsWith('request_detail,'));
    expect(detailLines.length).toBe(2);
    for (const line of detailLines) {
      const cols = line.split(',');
      // Column 17 (0-indexed) is 'BYOK参考消耗(CNY)'
      expect(Number(cols[17])).toBe(2);
    }

    // Member export called directly MUST restrict records strictly to devA
    const memberJsonExp = exportOrgMonthlyBilling({
      db: env.db,
      orgId: orgAId,
      format: 'json',
      viewerRole: 'member',
      viewerUserId: devA.userId,
    });
    const parsedMemberJson = JSON.parse(memberJsonExp.body) as {
      records: Array<{ memberUserId: string }>;
    };
    expect(parsedMemberJson.records.length).toBe(1);
    expect(parsedMemberJson.records[0]!.memberUserId).toBe(devA.userId);
  });
});
