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
import { computeChannelReputation } from '../server/core/reputation.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { auditAndReconcileUsage } from '../server/core/usage-auditor.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  FlashRepository,
  getWalletSpendable,
} from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v0100-m5-'));
  tempDirs.push(dir);
  return dir;
}

async function startSwitchableUpstream(): Promise<{
  url: string;
  setMode: (mode: 'fail' | 'pass') => void;
}> {
  let mode: 'fail' | 'pass' = 'fail';
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages?: Array<{ role: string; content: string }>;
      stream?: boolean;
    };
    const allText = (body.messages ?? []).map((m) => m.content).join('\n');

    let content = 'wrong-answer-no-json';
    if (mode === 'pass') {
      const seedMatch = allText.match(/let \w+ = (\d+);\s*\n\s*let \w+ = (\d+);/);
      const loopMatch = allText.match(/\+ (\d+) \* i\) % (\d+);/);
      const tagMatch = allText.match(/`(RES_[A-F0-9]+)=<integer>`/);
      if (seedMatch && loopMatch && tagMatch) {
        let acc = Number(seedMatch[1]);
        let mul = Number(seedMatch[2]);
        const addK = Number(loopMatch[1]);
        const modN = Number(loopMatch[2]);
        for (let i = 1; i <= 3; i++) {
          acc = (acc * mul + addK * i) % modN;
          mul = ((mul + i) % 5) + 2;
        }
        content = `${tagMatch[1]}=${acc}`;
      }
    }

    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-m5',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-m5',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 40, completion_tokens: 15 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-m5',
        object: 'chat.completion',
        choices: [
          { index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 40, completion_tokens: 15 },
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: __regMockOrigin(`http://127.0.0.1:${port}`) + `/v1`,
    setMode: (m) => {
      mode = m;
    },
  };
}

afterEach(async () => {
  __clearMockOrigins();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('v0.10.0 M5: Security & ledger regression suite', () => {
  it('P0-1 & P0-2: catches low-input/high-output arbitrage and empty-output inflation', () => {
    // P0-1: total delta is 0, but upstream shifted 20000 input tokens into expensive output tokens
    const arbitrage = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 0,
        outputTokens: 20_200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      platformInputTokens: 20_000,
      platformOutputTokens: 200,
    });
    expect(arbitrage.status).toBe('inflation_flagged');
    expect(arbitrage.settledUsage.outputTokens).toBe(200);
    expect(arbitrage.clampedTokensSaved).toBe(20_000);

    // P0-2: platform observed 0 output tokens (empty content), upstream claims 100,000 output tokens
    const emptyOutputFraud = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 50,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      platformInputTokens: 50,
      platformOutputTokens: 0,
    });
    expect(emptyOutputFraud.status).toBe('inflation_flagged');
    expect(emptyOutputFraud.settledUsage.outputTokens).toBe(0);
    expect(emptyOutputFraud.clampedTokensSaved).toBe(100_000);

    // P1-4: hidden reasoning respects remaining maxCompletionTokens budget (maxCompletionTokens - pOut)
    const hiddenCapped = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 100,
        outputTokens: 1500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 1000,
      },
      platformInputTokens: 100,
      platformOutputTokens: 500,
      upstreamModel: 'o3-mini',
      sourceType: 'official_payg',
      maxCompletionTokens: 1000,
    });
    // Effective platform output cannot exceed maxCompletionTokens (1000), so 1500 is > 30% inflation
    expect(hiddenCapped.status).toBe('inflation_flagged');
    expect(hiddenCapped.settledUsage.outputTokens).toBe(1000);
  });

  it('P0-3 & P1-3: failed channel recovers cleanly on pass without duplicate -40 penalties, and new channels inherit merchant violations', async () => {
    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    const repo = new FlashRepository(db, config.masterKey);
    const identity = new IdentityRepository(db);
    const upstream = await startSwitchableUpstream();

    try {
      const owner = await identity.createUser({
        username: 'm5_supplier',
        password: 'password123',
        role: 'user',
      });
      const merchant = identity.createMerchant({
        name: 'M5 Supplier',
        ownerUserId: owner.id,
        requiredDepositCny: 0,
      });
      const ch = repo.createChannel({
        name: 'Recoverable Channel',
        providerPreset: 'custom',
        providerLabel: 'Custom',
        baseUrl: upstream.url,
        apiKey: 'sk-m5-test',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        ownerMerchantId: merchant.id,
        visibility: 'public',
        enabled: true,
      });

      const engine = new MysteryShopperEngine(db, repo);
      // 3 fails -> failed_confirmed + 1 violation (-40)
      for (let i = 0; i < 3; i++) {
        await engine.runProbe({
          channelId: ch.id,
          triggerType: 'manual',
          suite: 'P1',
          bypassBudget: true,
        });
      }
      const afterFail = repo.getChannelById(ch.id)!;
      expect(afterFail.verificationStatus).toBe('failed');
      expect(afterFail.enabled).toBe(false);

      const violCountAfterFail = Number(
        (
          db.raw
            .prepare(
              'SELECT COUNT(*) AS cnt FROM reputation_events WHERE merchant_id = ?',
            )
            .get(merchant.id) as { cnt: number }
        ).cnt,
      );
      expect(violCountAfterFail).toBe(1);

      // P1-3: Spinning up a brand-new channel under the penalized merchant cannot wash away -40 penalty
      const freshCh = repo.createChannel({
        name: 'Fresh Wash Attempt',
        providerPreset: 'custom',
        providerLabel: 'Custom',
        baseUrl: upstream.url,
        apiKey: 'sk-m5-test-2',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        ownerMerchantId: merchant.id,
        visibility: 'public',
        enabled: true,
      });
      const freshRep = computeChannelReputation(db, freshCh.id);
      expect(freshRep).not.toBeNull();
      expect(freshRep!.violationPenalty).toBeGreaterThanOrEqual(39);
      expect(freshRep!.score).toBeLessThan(60);

      // P0-3: Fix upstream and run 2 clean passes on the failed channel -> should recover without re-triggering confirmedFailed or extra -40
      upstream.setMode('pass');
      const pass1 = await engine.runProbe({
        channelId: ch.id,
        triggerType: 'manual',
        suite: 'P1',
        bypassBudget: true,
      });
      expect(pass1.confirmedFailed).toBe(false);
      expect(pass1.newVerificationStatus).toBe('suspect');

      const pass2 = await engine.runProbe({
        channelId: ch.id,
        triggerType: 'manual',
        suite: 'P1',
        bypassBudget: true,
      });
      expect(pass2.confirmedFailed).toBe(false);
      expect(pass2.newVerificationStatus).toBe('verified');

      const violCountAfterRecovery = Number(
        (
          db.raw
            .prepare(
              'SELECT COUNT(*) AS cnt FROM reputation_events WHERE merchant_id = ?',
            )
            .get(merchant.id) as { cnt: number }
        ).cnt,
      );
      expect(violCountAfterRecovery).toBe(1);
    } finally {
      db.close();
    }
  });

  it('P0-4: blocks changing merchant owner or deleting merchant while deposit is locked', async () => {
    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    const repo = new FlashRepository(db, config.masterKey);
    const identity = new IdentityRepository(db);
    const settlement = new SettlementService(db, repo);
    const app = createApp({ config, db, startedAt: Date.now() });

    try {
      const userA = await identity.createUser({
        username: 'owner_a',
        password: 'password123',
        role: 'user',
      });
      const userB = await identity.createUser({
        username: 'owner_b',
        password: 'password123',
        role: 'user',
      });

      const merchant = identity.createMerchant({
        name: 'Locked Deposit Merchant',
        ownerUserId: userA.id,
        requiredDepositCny: 50,
      });
      // Fund userA's auto-created wallet with 100 CNY
      const freshUserA = identity.getUserById(userA.id)!;
      repo.updateMember(freshUserA.walletMemberId!, {
        totalCostLimitCny: 100,
        enforceTotalCostLimit: true,
      });
      settlement.lockMerchantDeposit({
        merchantId: merchant.id,
        amountCny: 50,
        note: 'lock for test',
      });

      // Attempt to change ownerUserId while 50 CNY deposit is locked -> 400
      const patchRes = await app.request(`/api/merchants/${merchant.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerUserId: userB.id }),
      });
      expect(patchRes.status).toBe(400);
      const patchJson = (await patchRes.json()) as { error: string };
      expect(patchJson.error).toBe('merchant_has_active_funds');

      // Attempt to delete merchant while 50 CNY deposit is locked -> 400
      const delRes = await app.request(`/api/merchants/${merchant.id}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(400);
      const delJson = (await delRes.json()) as { error: string };
      expect(delJson.error).toBe('merchant_has_active_funds');

      // After unlocking deposit fully, owner transfer & delete succeed cleanly
      settlement.unlockMerchantDeposit({
        merchantId: merchant.id,
        amountCny: 50,
        note: 'unlock for test',
      });
      const patchOk = await app.request(`/api/merchants/${merchant.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerUserId: userB.id }),
      });
      expect(patchOk.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it('Stage4 Fix-1: single-side zero-report preserves inflation_flagged and catches symmetric input-zero output inflation', () => {
    const outputZeroInputInflation = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 500_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      platformInputTokens: 100,
      platformOutputTokens: 50,
    });
    expect(outputZeroInputInflation.status).toBe('inflation_flagged');
    expect(outputZeroInputInflation.settledUsage.inputTokens).toBe(100);
    expect(outputZeroInputInflation.settledUsage.outputTokens).toBe(50);
    expect(outputZeroInputInflation.clampedTokensSaved).toBe(499_900);

    const benignOutputZeroFallback = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 100,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      platformInputTokens: 100,
      platformOutputTokens: 50,
    });
    expect(benignOutputZeroFallback.status).toBe('platform_fallback');
    expect(benignOutputZeroFallback.settledUsage.inputTokens).toBe(100);
    expect(benignOutputZeroFallback.settledUsage.outputTokens).toBe(50);

    const inputZeroOutputInflation = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 0,
        outputTokens: 500_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      platformInputTokens: 100,
      platformOutputTokens: 50,
    });
    expect(inputZeroOutputInflation.status).toBe('inflation_flagged');
    expect(inputZeroOutputInflation.settledUsage.inputTokens).toBe(100);
    expect(inputZeroOutputInflation.settledUsage.outputTokens).toBe(50);
    expect(inputZeroOutputInflation.clampedTokensSaved).toBe(499_950);
  });

  it('Stage4 Fix-2: upheld_refund_1x restores wallet-backed child API key used_cost_cny so exhausted key can resume requests without 429', async () => {
    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    db.updateSystemSettings({
      merchantOnboarding: 'approval',
      featureFlags: {
        multiHopResale: true,
        merchantSelfService: true,
        fraudArbitration3x: true,
        publicMarket: true,
      },
    });
    const repo = new FlashRepository(db, config.masterKey);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState();
    const settlement = new SettlementService(db, repo, identity);
    const upstream = await startSwitchableUpstream();
    upstream.setMode('pass');

    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    try {
      const sellerWallet = repo.createMember({
        name: 'Seller Fix2 Wallet',
        totalCostLimitCny: 100,
      });
      const sellerUser = await identity.createUser({
        username: 'seller_fix2',
        password: 'password123',
        role: 'user',
        walletMemberId: sellerWallet.id,
      });
      const merchant = identity.createMerchant({
        name: 'Seller Fix2 Merchant',
        ownerUserId: sellerUser.id,
        requiredDepositCny: 50,
      });
      settlement.lockMerchantDeposit({
        merchantId: merchant.id,
        amountCny: 50,
      });
      const channel = repo.createChannel({
        name: 'Fix2 Channel',
        providerPreset: 'custom',
        providerLabel: 'Custom',
        baseUrl: upstream.url,
        apiKey: 'sk-fix2-upstream',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        ownerMerchantId: merchant.id,
        visibility: 'public',
        enabled: true,
      });

      const buyerWallet = repo.createMember({
        name: 'Buyer Fix2 Wallet',
        totalCostLimitCny: 10,
        enforceTotalCostLimit: true,
      });
      const buyerUser = await identity.createUser({
        username: 'buyer_fix2',
        password: 'password123',
        role: 'user',
        walletMemberId: buyerWallet.id,
      });
      const { plaintextKey: buyerRawKey, record: buyerKey } = repo.createApiKey({
        name: 'Tight Child Key',
        memberId: buyerWallet.id,
        ownerUserId: buyerUser.id,
        totalCostLimitCny: 1.0,
        enforceTotalCostLimit: true,
      });

      // Spend exact child key limit (1.00 CNY)
      const reqId = repo.insertRequestLog({
        apiKeyId: buyerKey.id,
        channelId: channel.id,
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

      expect(repo.getApiKeyById(buyerKey.id)!.usedCostCny).toBeCloseTo(1.0, 6);

      // Tight child key is now blocked at 429 before refund
      const blockedRes = await app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerRawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(blockedRes.status).toBe(429);

      // Buyer logs in and submits complaint
      const loginRes = await app.request('http://127.0.0.1/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'buyer_fix2', password: 'password123' }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = (loginRes.headers.get('set-cookie') ?? '').match(
        /flash_studio_session=[^;]+/,
      )![0];

      const cmpRes = await app.request('http://127.0.0.1/api/complaints', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: reqId,
          reasonCode: 'garbled_or_truncated',
          userEvidence: 'truncated output',
        }),
      });
      expect(cmpRes.status).toBe(201);
      const cmpJson = (await cmpRes.json()) as { complaint: { id: string } };

      // Operator upholds 1x refund
      const resolveRes = await app.request(
        `http://127.0.0.1/api/complaints/${cmpJson.complaint.id}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            decision: 'upheld_refund_1x',
            resolutionNote: '确认质量瑕疵，原路退一并恢复子 Key 额度',
          }),
        },
      );
      expect(resolveRes.status).toBe(200);

      // Child API key usedCostCny is restored to 0 and requests succeed without 429
      expect(repo.getApiKeyById(buyerKey.id)!.usedCostCny).toBe(0);
      expect(getWalletSpendable(repo.getMemberById(buyerWallet.id)!)).toBeCloseTo(
        10.0,
        6,
      );

      const resumedRes = await app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerRawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hello again' }],
        }),
      });
      expect(resumedRes.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it('Stage4 Fix-3: upheld_fraud_4x deposit_slash absorbs from principal quota when earned_cny is 0 and never drives earned_cny negative', async () => {
    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    db.updateSystemSettings({
      merchantOnboarding: 'approval',
      featureFlags: {
        multiHopResale: true,
        merchantSelfService: true,
        fraudArbitration3x: true,
        publicMarket: true,
      },
      verification: {
        ...db.getSystemSettings().verification,
        maxSingleCompensationCny: 50,
        maxDailyUserMerchantCompensationCny: 50,
      },
    });
    const repo = new FlashRepository(db, config.masterKey);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState();
    const settlement = new SettlementService(db, repo, identity);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    try {
      // Merchant funded purely via totalCostLimitCny = 100 (earnedCny = 0) locking 50 deposit
      const sellerWallet = repo.createMember({
        name: 'Principal Seller Wallet',
        totalCostLimitCny: 100,
        enforceTotalCostLimit: true,
      });
      const sellerUser = await identity.createUser({
        username: 'principal_seller',
        password: 'password123',
        role: 'user',
        walletMemberId: sellerWallet.id,
      });
      const merchant = identity.createMerchant({
        name: 'Principal Seller Merchant',
        ownerUserId: sellerUser.id,
        requiredDepositCny: 50,
      });
      settlement.lockMerchantDeposit({
        merchantId: merchant.id,
        amountCny: 50,
      });
      const channel = repo.createChannel({
        name: 'Principal Fraud Channel',
        providerPreset: 'custom',
        providerLabel: 'Custom',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'sk-principal-test',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        ownerMerchantId: merchant.id,
        visibility: 'public',
        enabled: true,
      });

      const buyerWallet = repo.createMember({
        name: 'Buyer Fix3 Wallet',
        totalCostLimitCny: 50,
        enforceTotalCostLimit: true,
      });
      const buyerUser = await identity.createUser({
        username: 'buyer_fix3',
        password: 'password123',
        role: 'user',
        walletMemberId: buyerWallet.id,
      });
      const { record: buyerKey } = repo.createApiKey({
        name: 'Buyer Fix3 Key',
        memberId: buyerWallet.id,
        ownerUserId: buyerUser.id,
      });

      // Spend 10 CNY so 3x punitive slash = 30 CNY
      const reqId = repo.insertRequestLog({
        apiKeyId: buyerKey.id,
        channelId: channel.id,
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

      const loginRes = await app.request('http://127.0.0.1/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'buyer_fix3', password: 'password123' }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = (loginRes.headers.get('set-cookie') ?? '').match(
        /flash_studio_session=[^;]+/,
      )![0];

      const cmpRes = await app.request('http://127.0.0.1/api/complaints', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: reqId,
          reasonCode: 'suspected_fake_model',
          userEvidence: 'fake model confirmed',
        }),
      });
      expect(cmpRes.status).toBe(201);
      const cmpJson = (await cmpRes.json()) as { complaint: { id: string } };

      const resolveRes = await app.request(
        `http://127.0.0.1/api/complaints/${cmpJson.complaint.id}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            decision: 'upheld_fraud_4x',
            resolutionNote: '实锤作假退一赔三，扣减押金 30 元',
          }),
        },
      );
      expect(resolveRes.status).toBe(200);

      const sellerAfter = repo.getMemberById(sellerWallet.id)!;
      expect(sellerAfter.earnedCny).toBe(0);
      expect(sellerAfter.earnedCny).toBeGreaterThanOrEqual(0);
      expect(sellerAfter.lockedCny).toBeCloseTo(20, 6);
      expect(getWalletSpendable(sellerAfter)).toBeCloseTo(50, 6);

      const merchantAfter = identity.getMerchantById(merchant.id)!;
      expect(merchantAfter.depositBalanceCny).toBeCloseTo(20, 6);

      const ledgerSumRow = db.raw
        .prepare(
          'SELECT COALESCE(SUM(amount_cny), 0) AS total FROM ledger_entries',
        )
        .get() as { total: number };
      expect(
        Math.round(Number(ledgerSumRow.total) * 1_000_000) / 1_000_000,
      ).toBe(0);
    } finally {
      db.close();
    }
  });
});
