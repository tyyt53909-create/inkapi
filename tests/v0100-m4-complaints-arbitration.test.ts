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
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  FlashRepository,
  getWalletSpendable,
} from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v0100-m4-'));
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

function getLedgerGlobalSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare('SELECT COALESCE(SUM(amount_cny), 0) AS total FROM ledger_entries')
    .get() as { total: number };
  return Math.round(Number(row.total) * 1_000_000) / 1_000_000;
}

async function loginAs(
  app: ReturnType<typeof createApp>,
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get('set-cookie') ?? '';
  const match = cookie.match(/flash_studio_session=[^;]+/);
  if (!match) throw new Error('Missing session cookie');
  return match[0];
}

afterEach(async () => {
  __clearMockOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.10.0 M4: user complaints, log-prune lock, followup probe & atomic S4-D3 refund-1x/fraud-4x arbitration', () => {
  it('completes full lifecycle: spend 10 credits -> complain (freeze hold + protect log + followup probe) -> uphold fraud 4x (buyer gets +40 credits, deposit slashed -30, exact zero-sum)', async () => {
    const mockUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fake',
          choices: [
            {
              message: { role: 'assistant', content: 'wrong garbage output' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    db.updateSystemSettings({
      platformCommissionRate: 0.1,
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
    const runtime = new RuntimeState();
    const settlement = new SettlementService(db, repo, identity);
    const shopper = new MysteryShopperEngine(db, repo);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      mysteryShopper: shopper,
      startedAt: Date.now(),
    });

    // Seller locks 50 CNY (5,000 credits) deposit and publishes public channel
    const sellerWallet = repo.createMember({
      name: 'Seller Wallet M4',
      totalCostLimitCny: 100,
    });
    const sellerUser = await identity.createUser({
      username: 'seller_m4',
      password: 'password123',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Fraudulent Relay M4',
    });
    settlement.lockMerchantDeposit({
      merchantId: merchant.id,
      amountCny: 50,
    });

    const ch = repo.createChannel({
      name: 'Fraud Channel M4',
      providerPreset: 'custom',
      baseUrl: mockUpstream.baseUrl,
      apiKey: 'sk-fraud',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: merchant.id,
      visibility: 'public',
    });

    // Buyer with 10 CNY (1,000 credits) wallet
    const buyerWallet = repo.createMember({
      name: 'Buyer Wallet M4',
      totalCostLimitCny: 10,
    });
    const buyerUser = await identity.createUser({
      username: 'buyer_m4',
      password: 'password123',
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const { record: buyerKey } = repo.createApiKey({
      name: 'Buyer Key M4',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
    });

    // Buyer spends 0.10 CNY (10 credits) on merchant channel
    const reqId = repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: ch.id,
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
      ttftMs: 80,
      durationMs: 120,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 0.1,
    });

    expect(getWalletSpendable(repo.getMemberById(buyerWallet.id)!)).toBeCloseTo(
      9.9,
      6,
    );
    expect(identity.getMerchantById(merchant.id)!.pendingEarningCny).toBeCloseTo(
      0.09,
      6,
    );

    const buyerCookie = await loginAs(app, 'buyer_m4', 'password123');
    const sellerCookie = await loginAs(app, 'seller_m4', 'password123');

    // RBAC: normal user cannot access operator complaints list
    const forbiddenList = await app.request('http://127.0.0.1/api/complaints', {
      headers: { cookie: buyerCookie },
    });
    expect(forbiddenList.status).toBe(403);

    // IDOR: seller cannot complain about buyer's request
    const idorRes = await app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: { cookie: sellerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: reqId,
        reasonCode: 'suspected_fake_model',
      }),
    });
    expect(idorRes.status).toBe(404);

    // Buyer submits complaint with synchronous followup probe
    const submitRes = await app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: { cookie: buyerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: reqId,
        reasonCode: 'suspected_fake_model',
        userEvidence: 'Model answered 2+2=999 in code review.',
        runFollowupSync: true,
      }),
    });
    expect(submitRes.status).toBe(201);
    const submitJson = (await submitRes.json()) as {
      complaint: { id: string; followupProbeId: string | null; channelName: string | null };
    };
    const complaintId = submitJson.complaint.id;
    expect(submitJson.complaint.followupProbeId).toMatch(/^prb_/);
    expect(submitJson.complaint.channelName).toBeNull(); // Desensitized for user!

    // Settlement hold is now frozen
    const holdRow = db.raw
      .prepare('SELECT status FROM settlement_holds WHERE request_id = ?')
      .get(reqId) as { status: string };
    expect(holdRow.status).toBe('frozen');

    // Prune protection: open complaint log MUST survive aggressive log pruning!
    expect(repo.pruneLogsOlderThan(0)).toBe(0);
    expect(await repo.pruneLogsOlderThanBatched(0)).toBe(0);
    const survivingLog = db.raw
      .prepare('SELECT id FROM request_logs WHERE id = ?')
      .get(reqId);
    expect(survivingLog).toBeTruthy();

    // Operator lists complaints and sees full evidence + followup probe
    const opListRes = await app.request('http://127.0.0.1/api/complaints');
    expect(opListRes.status).toBe(200);
    const opListJson = (await opListRes.json()) as {
      items: Array<{
        id: string;
        channelName: string;
        followupProbe: { verdict: string } | null;
      }>;
    };
    expect(opListJson.items).toHaveLength(1);
    expect(opListJson.items[0]!.channelName).toBe('Fraud Channel M4');
    expect(opListJson.items[0]!.followupProbe?.verdict).toBe('fail');

    // Operator resolves as upheld_fraud_4x (refund 0.10 + 3x comp 0.30 = 0.40 CNY = 40 credits)
    const resolveRes = await app.request(
      `http://127.0.0.1/api/complaints/${complaintId}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'upheld_fraud_4x',
          resolutionNote: '神秘顾客追检失败，实锤偷换低价模型，执行退一赔三',
        }),
      },
    );
    expect(resolveRes.status).toBe(200);
    const resolveJson = (await resolveRes.json()) as {
      refundCny: number;
      compensationCny: number;
    };
    expect(resolveJson.refundCny).toBeCloseTo(0.1, 6);
    expect(resolveJson.compensationCny).toBeCloseTo(0.3, 6);

    // Buyer wallet spendable: started 10, spent 0.1 -> 9.9, got +0.1 refund +0.3 comp -> 10.30!
    const buyerAfter = repo.getMemberById(buyerWallet.id)!;
    expect(getWalletSpendable(buyerAfter)).toBeCloseTo(10.3, 6);

    // Seller merchant: pending cleared (0), deposit slashed 50 -> 49.70, wallet spendable still 50 (locked 49.70, earned -0.30)
    const merchantAfter = identity.getMerchantById(merchant.id)!;
    expect(merchantAfter.pendingEarningCny).toBe(0);
    expect(merchantAfter.depositBalanceCny).toBeCloseTo(49.7, 6);

    const sellerWalletAfter = repo.getMemberById(sellerWallet.id)!;
    expect(sellerWalletAfter.lockedCny).toBeCloseTo(49.7, 6);
    expect(getWalletSpendable(sellerWalletAfter)).toBeCloseTo(50, 6);

    // Global double-entry ledger sum MUST be strictly 0!
    expect(getLedgerGlobalSum(db)).toBe(0);

    // User sees updated resolution on /api/me/complaints
    const myComplaintsRes = await app.request(
      'http://127.0.0.1/api/me/complaints',
      { headers: { cookie: buyerCookie } },
    );
    expect(myComplaintsRes.status).toBe(200);
    const myComplaintsJson = (await myComplaintsRes.json()) as {
      items: Array<{ status: string; refundCny: number; compensationCny: number }>;
    };
    expect(myComplaintsJson.items[0]!.status).toBe('upheld_fraud_4x');
    expect(myComplaintsJson.items[0]!.refundCny).toBeCloseTo(0.1, 6);
    expect(myComplaintsJson.items[0]!.compensationCny).toBeCloseTo(0.3, 6);
  });

  it('caps single fraud compensation at 500 credits (5 CNY), blocks self-complaint, handles 1x quality refund, and triggers abuse cooldown after repeated rejections', async () => {
    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    db.updateSystemSettings({
      platformCommissionRate: 0.1,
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
    const settlement = new SettlementService(db, repo, identity);
    const shopper = new MysteryShopperEngine(db, repo);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      mysteryShopper: shopper,
      startedAt: Date.now(),
    });

    const sellerWallet = repo.createMember({
      name: 'Seller Cap Wallet',
      totalCostLimitCny: 200,
    });
    const sellerUser = await identity.createUser({
      username: 'seller_cap',
      password: 'password123',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Cap Test Merchant',
    });
    settlement.lockMerchantDeposit({ merchantId: merchant.id, amountCny: 50 });

    const ch = repo.createChannel({
      name: 'Cap Channel',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9997',
      apiKey: 'sk-cap',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: merchant.id,
      visibility: 'public',
    });

    // Self-complaint test: seller uses own key on own merchant -> 400 self_complaint_forbidden
    const { record: sellerKey } = repo.createApiKey({
      name: 'Seller Own Key',
      memberId: sellerWallet.id,
      ownerUserId: sellerUser.id,
    });
    const selfReqId = repo.insertRequestLog({
      apiKeyId: sellerKey.id,
      channelId: ch.id,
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
      ttftMs: 50,
      durationMs: 100,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 1.0,
    });
    const sellerCookie = await loginAs(app, 'seller_cap', 'password123');
    const selfCompRes = await app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: { cookie: sellerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: selfReqId,
        reasonCode: 'suspected_fake_model',
      }),
    });
    expect(selfCompRes.status).toBe(400);
    expect(((await selfCompRes.json()) as { error: string }).error).toBe(
      'self_complaint_forbidden',
    );

    // Large order (10 CNY) fraud compensation capped at 5 CNY (500 credits)
    const buyerWallet = repo.createMember({
      name: 'Buyer Cap Wallet',
      totalCostLimitCny: 100,
    });
    const buyerUser = await identity.createUser({
      username: 'buyer_cap',
      password: 'password123',
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const { record: buyerKey } = repo.createApiKey({
      name: 'Buyer Cap Key',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
    });
    const buyerCookie = await loginAs(app, 'buyer_cap', 'password123');

    const bigReqId = repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: ch.id,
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
      ttftMs: 50,
      durationMs: 100,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 10,
    });
    // Mark channel recently probed so submit doesn't kick off async network timer
    db.raw
      .prepare('UPDATE channels SET last_probed_at = ? WHERE id = ?')
      .run(Date.now(), ch.id);

    const bigComp = (await (
      await app.request('http://127.0.0.1/api/complaints', {
        method: 'POST',
        headers: { cookie: buyerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: bigReqId,
          reasonCode: 'suspected_fake_model',
        }),
      })
    ).json()) as { complaint: { id: string } };

    const bigResolve = (await (
      await app.request(
        `http://127.0.0.1/api/complaints/${bigComp.complaint.id}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'upheld_fraud_4x' }),
        },
      )
    ).json()) as { refundCny: number; compensationCny: number };
    expect(bigResolve.refundCny).toBe(10);
    expect(bigResolve.compensationCny).toBe(5); // Capped at 5 CNY (500 credits)!
    expect(getLedgerGlobalSum(db)).toBe(0);

    // Ordinary quality defect (upheld_refund_1x) -> 1x refund, 0 deposit slash
    const depositBefore1x = identity.getMerchantById(merchant.id)!.depositBalanceCny;
    const req1x = repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: ch.id,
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
      ttftMs: 50,
      durationMs: 100,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 2,
    });
    const comp1x = (await (
      await app.request('http://127.0.0.1/api/complaints', {
        method: 'POST',
        headers: { cookie: buyerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: req1x,
          reasonCode: 'garbled_or_truncated',
        }),
      })
    ).json()) as { complaint: { id: string } };
    const res1x = (await (
      await app.request(
        `http://127.0.0.1/api/complaints/${comp1x.complaint.id}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'upheld_refund_1x' }),
        },
      )
    ).json()) as { refundCny: number; compensationCny: number };
    expect(res1x.refundCny).toBe(2);
    expect(res1x.compensationCny).toBe(0);
    expect(identity.getMerchantById(merchant.id)!.depositBalanceCny).toBe(
      depositBefore1x,
    );
    expect(getLedgerGlobalSum(db)).toBe(0);

    // Abuse cooldown: 5 rejected complaints -> 6th blocked with 429 complaint_cooldown
    const spammerWallet = repo.createMember({
      name: 'Spammer Wallet',
      totalCostLimitCny: 50,
    });
    const spammer = await identity.createUser({
      username: 'spammer_m4',
      password: 'password123',
      role: 'user',
      walletMemberId: spammerWallet.id,
    });
    const { record: spamKey } = repo.createApiKey({
      name: 'Spam Key',
      memberId: spammerWallet.id,
      ownerUserId: spammer.id,
    });
    const spamCookie = await loginAs(app, 'spammer_m4', 'password123');

    for (let i = 0; i < 5; i++) {
      const rId = repo.insertRequestLog({
        apiKeyId: spamKey.id,
        channelId: ch.id,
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
        ttftMs: 50,
        durationMs: 100,
        inputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 50,
        costCny: 0.5,
      });
      const cRes = (await (
        await app.request('http://127.0.0.1/api/complaints', {
          method: 'POST',
          headers: { cookie: spamCookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: rId,
            reasonCode: 'garbled_or_truncated',
          }),
        })
      ).json()) as { complaint: { id: string } };
      const rejRes = await app.request(
        `http://127.0.0.1/api/complaints/${cRes.complaint.id}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'rejected' }),
        },
      );
      expect(rejRes.status).toBe(200);
    }

    const r6 = repo.insertRequestLog({
      apiKeyId: spamKey.id,
      channelId: ch.id,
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
      ttftMs: 50,
      durationMs: 100,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 0.5,
    });
    const blocked6 = await app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: { cookie: spamCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: r6,
        reasonCode: 'garbled_or_truncated',
      }),
    });
    expect(blocked6.status).toBe(429);
    expect(((await blocked6.json()) as { error: string }).error).toBe(
      'complaint_cooldown',
    );
  });
});
