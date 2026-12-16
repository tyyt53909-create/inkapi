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
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { roundMicroCny } from '../server/core/billing-chain.js';
import {
  DEFAULT_MODEL_PRICING,
  OFF_PEAK_DISCOUNT_FACTOR,
  computeSampleCost,
  isFixedCostSource,
  resolvePricingRule,
  type ModelPricingRule,
} from '../server/core/pricing.js';
import {
  estimatePendingCostCny,
  resolveMaxEligibleCompoundMultiplier,
} from '../server/core/proxy.js';
import {
  filterChannelsByVisibility,
  resolveEligibleChannelEntries,
} from '../server/core/router.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { isBeijingOffPeak } from '../server/core/time.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import {
  FlashRepository,
  getWalletSpendable,
} from '../server/db/repositories.js';
import {
  BOOTSTRAP_ADMIN_USERNAME,
  FlashDatabase,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v080-m3-'): string {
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
      tokenAuditEnabled: false,
      defaultDepositCny: 0,
      defaultSettlementDelayDays: 0,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const ledger = new LedgerRepository(db);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    startedAt: Date.now(),
  });
  return { config, db, repo, identity, ledger, runtime, app };
}

async function waitForLogCount(
  repo: FlashRepository,
  expectedCount: number,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (repo.queryRequestLogs({ limit: 50 }).total >= expectedCount) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(
    `Timed out waiting for ${expectedCount} request logs (actual: ${repo.queryRequestLogs({ limit: 50 }).total})`,
  );
}

function sumMicro(values: number[]): number {
  let micro = 0;
  for (const v of values) {
    micro += Math.round(v * 1_000_000);
  }
  return micro;
}

/**
 * Independent v0.7.2 cost formula (before v0.8.0 three-party billing chain).
 */
function computeV072CostCny(
  params: {
    createdAt: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    tier: number;
    requestModel: string;
    upstreamModel: string;
    priceMultiplier: number;
  },
  rules: ModelPricingRule[],
): number {
  const rule = resolvePricingRule(params.requestModel, params.upstreamModel, rules);
  const input = Math.max(0, params.inputTokens);
  const cacheRead = Math.min(Math.max(0, params.cacheReadTokens), input);
  const remaining = Math.max(0, input - cacheRead);
  const cacheWrite = Math.min(Math.max(0, params.cacheWriteTokens), remaining);
  const regularInput = Math.max(0, remaining - cacheWrite);
  const output = Math.max(0, params.outputTokens);
  const cacheWritePerM =
    rule.cacheWritePerM !== undefined ? rule.cacheWritePerM : rule.inputPerM;

  const withCachePeak =
    (regularInput * rule.inputPerM +
      cacheWrite * cacheWritePerM +
      cacheRead * rule.cacheReadPerM +
      output * rule.outputPerM) /
    1_000_000;
  const offPeak = isBeijingOffPeak(params.createdAt);
  const afterPeriod =
    offPeak && rule.offPeakDiscount
      ? withCachePeak * OFF_PEAK_DISCOUNT_FACTOR
      : withCachePeak;
  const monthlySaved = params.tier === 1 ? afterPeriod : 0;
  const estimatedPayg = params.tier === 1 ? 0 : afterPeriod;
  const rawCost = (estimatedPayg + monthlySaved) * params.priceMultiplier;
  return Math.round(rawCost * 1_000_000) / 1_000_000;
}

afterEach(async () => {
  __clearMockOrigins();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.8.0 M3: three-party credit ledger, wallet earnings, source_type decoupling & visibility', () => {
  it('writes exact zero-sum ledger entries and request_logs columns across non-stream, stream, client-aborted partial stream, and failover success', async () => {
    const { app, db, repo, identity, ledger } = setupGateway();

    // Disable off-peak discount so pricing is deterministic regardless of wall clock
    db.updateSystemSettings({
      platformCommissionRate: 0.1,
      modelPricing: [
        {
          pattern: '*',
          label: 'Deterministic Test Rate',
          inputPerM: 10.0,
          cacheReadPerM: 1.0,
          outputPerM: 20.0,
          offPeakDiscount: false,
        },
      ],
    });

    const seller = await identity.createUser({ username: 'seller_a' });
    const merchant = identity.createMerchant({
      ownerUserId: seller.id,
      name: 'Seller A Cloud',
      commissionRate: 0.1,
    });
    const sellerAfter = identity.getUserById(seller.id)!;
    expect(sellerAfter.walletMemberId).toBeTruthy();

    const buyerWallet = repo.createMember({
      name: 'Buyer Wallet',
      totalCostLimitCny: 100,
    });
    const { record: buyerKey, plaintextKey } = repo.createApiKey({
      name: 'Buyer Key',
      memberId: buyerWallet.id,
    });

    let streamMode: 'full' | 'abort' = 'full';
    const goodUpstream = await startMockServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stream?: boolean;
      };

      if (!body.stream) {
        // Non-stream: 100k input (¥1.0) + 50k output (¥1.0) => base = ¥2.0
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-nonstream',
            object: 'chat.completion',
            model: 'deepseek-v4.1-flash',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Hello from merchant.' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 100_000,
              completion_tokens: 50_000,
              total_tokens: 150_000,
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (streamMode === 'full') {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-stream',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'Stream reply!' } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-stream',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 200_000,
              completion_tokens: 50_000,
              total_tokens: 250_000,
            },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        // Partial stream: send first chunk with substantial text, then keep open until client aborts
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-abort',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: {
                  content: 'Partial content before client aborts '.repeat(40),
                },
              },
            ],
          })}\n\n`,
        );
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          req.on('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        res.end();
      }
    });

    const failingUpstream = await startMockServer((_req, res) => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Primary down' } }));
    });

    // Primary channel (tier 1, healthy) owned by Seller A with merchantMultiplier = 1.5
    const primaryCh = repo.createChannel({
      name: 'Seller A Primary',
      providerPreset: 'custom',
      baseUrl: goodUpstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-v4.1-flash',
      tier: 1,
      ownerMerchantId: merchant.id,
      merchantMultiplier: 1.5,
      sourceType: 'official_payg',
    });

    // 1) Non-stream success: base = 2.0, gross = 3.0, charge = 3.0, merchant = 2.7, platform = 0.3
    const res1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res1.status).toBe(200);
    await waitForLogCount(repo, 1);

    const log1 = repo.queryRequestLogs({ limit: 10 }).items[0]!;
    expect(log1.outcome).toBe('success');
    expect(log1.costCny).toBe(3);
    expect(log1.merchantId).toBe(merchant.id);
    expect(log1.merchantEarningCny).toBe(2.7);
    expect(log1.platformCommissionCny).toBe(0.3);

    const entries1 = ledger.queryEntries({ requestId: log1.id }).items;
    expect(entries1).toHaveLength(3);
    expect(sumMicro(entries1.map((e) => e.amountCny))).toBe(0);
    expect(entries1.find((e) => e.kind === 'usage_charge')).toMatchObject({
      accountType: 'wallet',
      accountId: buyerWallet.id,
      amountCny: -3,
    });
    expect(entries1.find((e) => e.kind === 'merchant_earning')).toMatchObject({
      accountType: 'wallet',
      accountId: sellerAfter.walletMemberId,
      merchantId: merchant.id,
      amountCny: 2.7,
    });
    expect(
      entries1.find((e) => e.kind === 'platform_commission'),
    ).toMatchObject({
      accountType: 'platform',
      accountId: 'platform',
      merchantId: merchant.id,
      amountCny: 0.3,
    });

    // 2) Stream success: 200k in (¥2.0) + 50k out (¥1.0) => base = ¥3.0, gross = ¥4.5, merchant = ¥4.05, platform = ¥0.45
    streamMode = 'full';
    const res2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: true,
        messages: [{ role: 'user', content: 'stream please' }],
      }),
    });
    expect(res2.status).toBe(200);
    const sseText = await res2.text();
    expect(sseText).toContain('Stream reply!');
    await waitForLogCount(repo, 2);

    const log2 = repo.queryRequestLogs({ limit: 10 }).items[0]!;
    expect(log2.outcome).toBe('success');
    expect(log2.costCny).toBe(4.5);
    expect(log2.merchantId).toBe(merchant.id);
    expect(log2.merchantEarningCny).toBe(4.05);
    expect(log2.platformCommissionCny).toBe(0.45);
    const entries2 = ledger.queryEntries({ requestId: log2.id }).items;
    expect(entries2).toHaveLength(3);
    expect(sumMicro(entries2.map((e) => e.amountCny))).toBe(0);

    // 3) Client-aborted partial stream: produces partial token estimate + zero-sum ledger rows
    streamMode = 'abort';
    const res3 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'Generate a long paragraph please '.repeat(40),
          },
        ],
      }),
    });
    expect(res3.status).toBe(200);
    const reader3 = res3.body!.getReader();
    const firstChunk = await reader3.read();
    expect(firstChunk.done).toBe(false);
    await reader3.cancel();
    await waitForLogCount(repo, 3);

    const log3 = repo.queryRequestLogs({ limit: 10 }).items[0]!;
    expect(log3.outcome).toBe('client_aborted');
    expect(log3.outputTokens).toBeGreaterThan(0);
    expect(log3.merchantId).toBe(merchant.id);
    expect(log3.merchantEarningCny).toBeGreaterThan(0);
    expect(log3.platformCommissionCny).toBeGreaterThan(0);
    const entries3 = ledger.queryEntries({ requestId: log3.id }).items;
    expect(entries3.length).toBeGreaterThanOrEqual(2);
    expect(sumMicro(entries3.map((e) => e.amountCny))).toBe(0);

    // 4) Failover success: primary fails (502), fails over to backup channel owned by a different merchant
    const sellerB = await identity.createUser({ username: 'seller_b' });
    const merchantB = identity.createMerchant({
      ownerUserId: sellerB.id,
      name: 'Seller B Backup',
      commissionRate: 0.2,
    });
    repo.updateChannel(primaryCh.id, {
      baseUrl: failingUpstream.baseUrl,
      tier: 1,
    });
    repo.createChannel({
      name: 'Seller B Backup Channel',
      providerPreset: 'custom',
      baseUrl: goodUpstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-v4.1-flash',
      tier: 2,
      ownerMerchantId: merchantB.id,
      merchantMultiplier: 1.0,
      sourceType: 'official_payg',
    });

    const res4 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'failover test' }],
      }),
    });
    expect(res4.status).toBe(200);
    await waitForLogCount(repo, 4);

    const log4 = repo.queryRequestLogs({ limit: 10 }).items[0]!;
    expect(log4.outcome).toBe('failover_success');
    expect(log4.attempts).toBe(2);
    expect(log4.merchantId).toBe(merchantB.id);
    // base = 2.0, mult = 1.0, rate = 0.2 => earning = 1.6, commission = 0.4
    expect(log4.costCny).toBe(2);
    expect(log4.merchantEarningCny).toBe(1.6);
    expect(log4.platformCommissionCny).toBe(0.4);
    const entries4 = ledger.queryEntries({ requestId: log4.id }).items;
    expect(entries4).toHaveLength(3);
    expect(sumMicro(entries4.map((e) => e.amountCny))).toBe(0);

    // Unbilled failure (no tokens) writes ZERO ledger rows
    repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: primaryCh.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 502,
      outcome: 'error',
      attempts: 1,
      stickyHit: false,
      ttftMs: null,
      durationMs: 100,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      errorSummary: 'Upstream failed',
    });
    const failedLog = repo.queryRequestLogs({ limit: 1 }).items[0]!;
    expect(failedLog.outcome).toBe('error');
    expect(ledger.queryEntries({ requestId: failedLog.id }).total).toBe(0);

    // Verify merchant earned_total_cny and owner wallet earned_cny accumulated accurately
    const merchantBRecord = identity.getMerchantById(merchantB.id)!;
    expect(merchantBRecord.earnedTotalCny).toBeCloseTo(1.6, 6);
    const sellerBWallet = repo.getMemberById(
      identity.getUserById(sellerB.id)!.walletMemberId!,
    )!;
    expect(sellerBWallet.earnedCny).toBeCloseTo(1.6, 6);
  });

  it('lands merchant earnings in owner wallet immediately and lets a tight-limit wallet spend its earned credits (including /v1/quota & /api/members)', async () => {
    const { app, db, repo, identity } = setupGateway();

    db.updateSystemSettings({
      platformCommissionRate: 0.1,
      modelPricing: [
        {
          pattern: '*',
          label: 'Flat 10 CNY/M',
          inputPerM: 10.0,
          cacheReadPerM: 10.0,
          outputPerM: 10.0,
          offPeakDiscount: false,
        },
      ],
    });

    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-earn',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK' },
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

    // Seller starts with totalCostLimitCny = 0 (cannot spend until earning credits!)
    const seller = await identity.createUser({ username: 'earn_seller' });
    const merchant = identity.createMerchant({
      ownerUserId: seller.id,
      name: 'Earn Seller Shop',
      commissionRate: 0.1,
    });
    const sellerWalletId = identity.getUserById(seller.id)!.walletMemberId!;
    repo.updateMember(sellerWalletId, {
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });

    const { plaintextKey: sellerKey } = repo.createApiKey({
      name: 'Seller Own Key',
      memberId: sellerWalletId,
      ownerUserId: seller.id,
    });

    const { plaintextKey: buyerKey } = repo.createApiKey({
      name: 'Buyer Key No Member',
    });

    repo.createChannel({
      name: 'Seller Public Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-v4.1-flash',
      ownerMerchantId: merchant.id,
      merchantMultiplier: 1.0,
    });

    // Before earning anything, seller's key is blocked with 429 because spendable = 0 + 0 - 0 = 0
    expect(getWalletSpendable(repo.getMemberById(sellerWalletId)!)).toBe(0);
    const blockedRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sellerKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'blocked?' }],
      }),
    });
    expect(blockedRes.status).toBe(429);

    // Buyer makes a call: 200k tokens @ 10/M => base = 2.0, seller earns 1.8 CNY (0.2 commission)
    const buyerRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${buyerKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'buy credits' }],
      }),
    });
    expect(buyerRes.status).toBe(200);

    // Seller wallet immediately reflects earnedCny = 1.8 and spendableCny = 1.8
    const walletAfterEarn = repo.getMemberById(sellerWalletId)!;
    expect(walletAfterEarn.earnedCny).toBeCloseTo(1.8, 6);
    expect(getWalletSpendable(walletAfterEarn)).toBeCloseTo(1.8, 6);

    // Verify GET /api/members exposes earnedCny and spendableCny
    const membersRes = await app.request('/api/members');
    expect(membersRes.status).toBe(200);
    const membersBody = (await membersRes.json()) as {
      members: Array<{
        id: string;
        earnedCny: number;
        spendableCny: number | null;
      }>;
    };
    const sellerMemberView = membersBody.members.find(
      (m) => m.id === sellerWalletId,
    )!;
    expect(sellerMemberView.earnedCny).toBeCloseTo(1.8, 6);
    expect(sellerMemberView.spendableCny).toBeCloseTo(1.8, 6);

    // Verify /v1/quota and /v1/dashboard/billing/subscription reflect earnedCny in member_total
    const quotaRes = await app.request('/v1/quota', {
      headers: { authorization: `Bearer ${sellerKey}` },
    });
    expect(quotaRes.status).toBe(200);
    const quotaBody = (await quotaRes.json()) as {
      billingMode: string;
      member: { earnedCny: number; spendableCny: number | null };
      limits: { memberRemainingTotalCostCny: number | null };
      effectiveUsd: { hardLimitUsd: number; remainingUsd: number };
    };
    expect(quotaBody.billingMode).toBe('member_total');
    expect(quotaBody.member.earnedCny).toBeCloseTo(1.8, 6);
    expect(quotaBody.member.spendableCny).toBeCloseTo(1.8, 6);
    expect(quotaBody.limits.memberRemainingTotalCostCny).toBeCloseTo(1.8, 4);
    expect(quotaBody.effectiveUsd.hardLimitUsd).toBeCloseTo(1.8 / 7.2, 4);
    expect(quotaBody.effectiveUsd.remainingUsd).toBeCloseTo(1.8 / 7.2, 4);

    // Now seller CAN spend their earned credits!
    const allowedRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sellerKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'now I can spend!' }],
      }),
    });
    expect(allowedRes.status).toBe(200);
  });

  it('splits commission 0.1 and platform absorbs key multiplier 0.8 discount while freezing mid-request channel edits', async () => {
    const { app, db, repo, identity, ledger } = setupGateway();

    db.updateSystemSettings({
      platformCommissionRate: 0.1,
      modelPricing: [
        {
          pattern: '*',
          label: 'Flat 10 CNY/M',
          inputPerM: 10.0,
          cacheReadPerM: 10.0,
          outputPerM: 10.0,
          offPeakDiscount: false,
        },
      ],
    });

    const seller = await identity.createUser({ username: 'discount_seller' });
    const merchant = identity.createMerchant({
      ownerUserId: seller.id,
      name: 'Discount Seller',
      commissionRate: null, // inherits global 0.1
    });

    const { record: discountedKey, plaintextKey } = repo.createApiKey({
      name: 'VIP 0.8x Key',
      priceMultiplier: 0.8,
    });

    let onUpstreamHit: (() => void) | null = null;
    const upstream = await startMockServer(async (_req, res) => {
      onUpstreamHit?.();
      await new Promise((r) => setTimeout(r, 40));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-disc',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Discounted!' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 500_000,
            completion_tokens: 500_000,
            total_tokens: 1_000_000,
          },
        }),
      );
    });

    const ch = repo.createChannel({
      name: 'Merchant Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-v4.1-flash',
      ownerMerchantId: merchant.id,
      merchantMultiplier: 1.0,
    });

    // Mutate BOTH channel.merchantMultiplier AND merchant.commissionRate mid-request!
    // Snapshot taken at attempt start must freeze multiplier=1.0 and commissionRate=0.1.
    onUpstreamHit = () => {
      repo.updateChannel(ch.id, { merchantMultiplier: 5.0 });
      identity.updateMerchant(merchant.id, { commissionRate: 0.5 });
    };

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'test discount' }],
      }),
    });
    expect(res.status).toBe(200);
    await waitForLogCount(repo, 1);

    // base = 10.0, merchant_gross = 10.0, user_charge = 8.0
    // merchant_earning = 10.0 * (1 - 0.1) = 9.0
    // platform_commission = 1.0, platform_adjust = 8.0 - 10.0 = -2.0
    // platform net stored in request_logs.platform_commission_cny = 1.0 + (-2.0) = -1.0
    const log = repo.queryRequestLogs({ limit: 5 }).items[0]!;
    expect(log.costCny).toBe(8);
    expect(log.merchantId).toBe(merchant.id);
    expect(log.merchantEarningCny).toBe(9);
    expect(log.platformCommissionCny).toBe(-1);

    const entries = ledger.queryEntries({ requestId: log.id }).items;
    expect(entries).toHaveLength(4);
    expect(sumMicro(entries.map((e) => e.amountCny))).toBe(0);
    expect(entries.find((e) => e.kind === 'usage_charge')).toMatchObject({
      accountType: 'api_key',
      accountId: discountedKey.id,
      amountCny: -8,
    });
    expect(entries.find((e) => e.kind === 'merchant_earning')?.amountCny).toBe(9);
    expect(
      entries.find((e) => e.kind === 'platform_commission')?.amountCny,
    ).toBe(1);
    expect(entries.find((e) => e.kind === 'platform_adjust')?.amountCny).toBe(-2);

    // Verify next request picks up the invalidated merchant cache (commissionRate=0.5, multiplier=5.0)
    onUpstreamHit = null;
    const res2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'after edit' }],
      }),
    });
    expect(res2.status).toBe(200);
    await waitForLogCount(repo, 2);

    const log2 = repo.queryRequestLogs({ limit: 5 }).items[0]!;
    // base = 10, gross = 50, user_charge = 40, merchant_earning = 25, platform_commission = 25, platform_adjust = -10 => net = 15
    expect(log2.costCny).toBe(40);
    expect(log2.merchantEarningCny).toBe(25);
    expect(log2.platformCommissionCny).toBe(15);
  });

  it('enforces channel visibility across proxy routing, /v1/models, /v1/quota, playground, and pre-reservation max multiplier', async () => {
    const { app, repo, identity } = setupGateway();

    const alice = await identity.createUser({ username: 'alice_vis' });
    const bob = await identity.createUser({ username: 'bob_vis' });
    const aliceMerchant = identity.createMerchant({
      ownerUserId: alice.id,
      name: 'Alice Private Lab',
    });
    const aliceWalletId = repo.getUserWalletMemberId(alice.id);
    if (aliceWalletId) {
      repo.updateMember(aliceWalletId, { totalCostLimitCny: 100 });
    }

    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-vis',
          object: 'chat.completion',
          model: 'alice-secret-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Secret OK' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
      );
    });

    // Public channel + Alice's private/team/invite channels
    const publicCh = repo.createChannel({
      name: 'Public Pool',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'public-model',
      modelPatterns: ['public-model'],
      visibility: 'public',
      merchantMultiplier: 1.0,
    });
    const alicePrivateCh = repo.createChannel({
      name: 'Alice Private',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'alice-secret-model',
      modelPatterns: ['alice-secret-model'],
      ownerMerchantId: aliceMerchant.id,
      visibility: 'private',
      merchantMultiplier: 4.0,
    });
    const aliceTeamCh = repo.createChannel({
      name: 'Alice Team',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'alice-team-model',
      modelPatterns: ['alice-team-model'],
      ownerMerchantId: aliceMerchant.id,
      visibility: 'team',
      merchantMultiplier: 3.0,
    });
    const aliceInviteCh = repo.createChannel({
      name: 'Alice Invite',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'alice-invite-model',
      modelPatterns: ['alice-invite-model'],
      ownerMerchantId: aliceMerchant.id,
      visibility: 'invite',
      merchantMultiplier: 2.5,
    });

    const { plaintextKey: aliceKey } = repo.createApiKey({
      name: 'Alice Key',
      ownerUserId: alice.id,
    });
    const { plaintextKey: bobKey } = repo.createApiKey({
      name: 'Bob Key',
      ownerUserId: bob.id,
    });

    // Unit check filterChannelsByVisibility & resolveEligibleChannelEntries
    const allChannels = repo.listChannels();
    const bobCaller = {
      ownerUserId: bob.id,
      getMerchantOwnerUserId: (id: string) => repo.getMerchantOwnerUserId(id),
    };
    const bobVisible = filterChannelsByVisibility(allChannels, bobCaller);
    expect(bobVisible.map((c) => c.id)).toEqual([publicCh.id]);
    const bobEntries = resolveEligibleChannelEntries({
      allChannels,
      caller: bobCaller,
    }).eligibleEntries;
    expect(resolveMaxEligibleCompoundMultiplier(bobEntries)).toBe(1.0);

    const aliceCaller = {
      ownerUserId: alice.id,
      getMerchantOwnerUserId: (id: string) => repo.getMerchantOwnerUserId(id),
    };
    const aliceVisible = filterChannelsByVisibility(allChannels, aliceCaller);
    expect(aliceVisible.map((c) => c.id).sort()).toEqual(
      [publicCh.id, alicePrivateCh.id, aliceTeamCh.id, aliceInviteCh.id].sort(),
    );
    const aliceEntries = resolveEligibleChannelEntries({
      allChannels,
      caller: aliceCaller,
    }).eligibleEntries;
    expect(resolveMaxEligibleCompoundMultiplier(aliceEntries)).toBe(4.0);

    // Pre-reservation estimate scales by max eligible merchantMultiplier
    const baseEst = estimatePendingCostCny({
      now: Date.UTC(2026, 11, 5, 4, 0, 0),
      fallbackInputTokens: 1000,
      body: { max_tokens: 500 },
      requestModel: 'deepseek-v4.1-flash',
      modelPricing: DEFAULT_MODEL_PRICING,
      priceMultiplier: 1.0,
      merchantMultiplier: 1.0,
    });
    const scaledEst = estimatePendingCostCny({
      now: Date.UTC(2026, 11, 5, 4, 0, 0),
      fallbackInputTokens: 1000,
      body: { max_tokens: 500 },
      requestModel: 'deepseek-v4.1-flash',
      modelPricing: DEFAULT_MODEL_PRICING,
      priceMultiplier: 1.0,
      merchantMultiplier: 4.0,
    });
    expect(scaledEst).toBeCloseTo(baseEst * 4, 5);

    // /v1/models: Bob only sees public-model; Alice sees public + private + team + invite
    const bobModelsRes = await app.request('/v1/models', {
      headers: { authorization: `Bearer ${bobKey}` },
    });
    const bobModels = (
      (await bobModelsRes.json()) as { data: Array<{ id: string }> }
    ).data.map((d) => d.id);
    expect(bobModels).toContain('public-model');
    expect(bobModels).not.toContain('alice-secret-model');
    expect(bobModels).not.toContain('alice-team-model');
    expect(bobModels).not.toContain('alice-invite-model');

    const aliceModelsRes = await app.request('/v1/models', {
      headers: { authorization: `Bearer ${aliceKey}` },
    });
    const aliceModels = (
      (await aliceModelsRes.json()) as { data: Array<{ id: string }> }
    ).data.map((d) => d.id);
    expect(aliceModels).toContain('public-model');
    expect(aliceModels).toContain('alice-secret-model');
    expect(aliceModels).toContain('alice-team-model');
    expect(aliceModels).toContain('alice-invite-model');

    // /v1/quota: non-operator Bob gets desensitized upstreamPool (Stage 4) and filtered exposedModels
    const bobQuotaRes = await app.request('/v1/quota', {
      headers: { authorization: `Bearer ${bobKey}` },
    });
    const bobQuota = (await bobQuotaRes.json()) as {
      limits: { exposedModels: string[] };
      upstreamPool: { exposed: boolean; channels: Array<{ id: string }> };
    };
    expect(bobQuota.upstreamPool.exposed).toBe(false);
    expect(bobQuota.upstreamPool.channels).toEqual([]);
    expect(bobQuota.limits.exposedModels).toContain('public-model');
    expect(bobQuota.limits.exposedModels).not.toContain('alice-secret-model');

    // Proxy routing: Bob cannot invoke Alice's private channel; Alice can!
    const bobReq = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bobKey}`,
      },
      body: JSON.stringify({
        model: 'alice-secret-model',
        messages: [{ role: 'user', content: 'steal?' }],
      }),
    });
    expect(bobReq.status).toBe(400);

    const aliceReq = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${aliceKey}`,
      },
      body: JSON.stringify({
        model: 'alice-secret-model',
        messages: [{ role: 'user', content: 'owner call' }],
      }),
    });
    expect(aliceReq.status).toBe(200);

    // Playground (admin caller): does not see Alice's private channels in /models or /run
    const pgModelsRes = await app.request('/api/playground/models');
    const pgModels = (
      (await pgModelsRes.json()) as { models: string[] }
    ).models;
    expect(pgModels).toContain('public-model');
    expect(pgModels).not.toContain('alice-secret-model');

    const pgRunPrivateRes = await app.request('/api/playground/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'alice-secret-model',
        protocol: 'openai-chat',
        prompt: 'should be invisible',
      }),
    });
    const pgRunPrivate = (await pgRunPrivateRes.json()) as {
      ok: boolean;
      statusCode: number;
    };
    expect(pgRunPrivate.ok).toBe(false);
    expect(pgRunPrivate.statusCode).toBe(400);

    // Playground run on public channel succeeds and records zero-sum ledger entries
    const pgRunPublicRes = await app.request('/api/playground/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-model',
        protocol: 'openai-chat',
        prompt: 'hello public',
      }),
    });
    expect(pgRunPublicRes.status).toBe(200);
    const pgRunPublic = (await pgRunPublicRes.json()) as { ok: boolean };
    expect(pgRunPublic.ok).toBe(true);
  });

  it('matches v0.7.2 cost_cny identically across tier1/tier2, cache tokens, peak & off-peak, and key multipliers', () => {
    const { db, repo } = setupGateway();

    const rules: ModelPricingRule[] = [
      {
        pattern: '*claude*sonnet*',
        label: 'Claude Sonnet',
        inputPerM: 21.6,
        cacheReadPerM: 2.16,
        cacheWritePerM: 27,
        outputPerM: 108,
        offPeakDiscount: false,
      },
      ...DEFAULT_MODEL_PRICING,
    ];
    db.updateSystemSettings({ modelPricing: rules, platformCommissionRate: 0 });

    const chTier1 = repo.createChannel({
      name: 'Legacy T1',
      providerPreset: 'opencode-go',
      baseUrl: 'https://t1.example.com/v1',
      protocols: ['openai-chat'],
      tier: 1,
    });
    const chTier2 = repo.createChannel({
      name: 'Legacy T2',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://t2.example.com/v1',
      protocols: ['openai-chat'],
      tier: 2,
    });

    const cases = [
      {
        ch: chTier1,
        tier: 1,
        model: 'deepseek-v4.1-flash',
        inputTokens: 123_456,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 0,
        outputTokens: 12_345,
        priceMultiplier: 1.0,
        at: new Date('2026-12-05T14:00:00+08:00'), // Beijing peak
      },
      {
        ch: chTier1,
        tier: 1,
        model: 'deepseek-v4.1-flash',
        inputTokens: 123_456,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 0,
        outputTokens: 12_345,
        priceMultiplier: 1.0,
        at: new Date('2026-12-05T02:00:00+08:00'), // Beijing off-peak (50% off)
      },
      {
        ch: chTier2,
        tier: 2,
        model: 'deepseek-v4.1-flash',
        inputTokens: 500_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 50_000,
        outputTokens: 60_000,
        priceMultiplier: 1.35,
        at: new Date('2026-12-05T03:30:00+08:00'), // Beijing off-peak
      },
      {
        ch: chTier2,
        tier: 2,
        model: 'claude-sonnet-4-5',
        inputTokens: 1_000_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 400_000,
        outputTokens: 50_000,
        priceMultiplier: 0.75,
        at: new Date('2026-12-05T15:00:00+08:00'), // Peak, offPeakDiscount=false
      },
      {
        ch: chTier1,
        tier: 1,
        model: 'deepseek-reasoner',
        inputTokens: 250_000,
        cacheReadTokens: 100_000,
        cacheWriteTokens: 0,
        outputTokens: 88_888,
        priceMultiplier: 2.25,
        at: new Date('2026-12-05T04:00:00+08:00'), // Off-peak
      },
    ];

    try {
      vi.useFakeTimers();
      for (const tc of cases) {
        vi.setSystemTime(tc.at);
        const { record: key } = repo.createApiKey({
          name: `Key ${tc.model} ${tc.priceMultiplier} ${tc.at.toISOString()}`,
          priceMultiplier: tc.priceMultiplier,
        });

        const logId = repo.insertRequestLog({
          apiKeyId: key.id,
          channelId: tc.ch.id,
          clientProtocol: 'openai-chat',
          upstreamProtocol: 'openai-chat',
          translated: false,
          requestModel: tc.model,
          upstreamModel: tc.model,
          stream: false,
          statusCode: 200,
          outcome: 'success',
          attempts: 1,
          stickyHit: false,
          ttftMs: 50,
          durationMs: 120,
          inputTokens: tc.inputTokens,
          cacheReadTokens: tc.cacheReadTokens,
          cacheWriteTokens: tc.cacheWriteTokens,
          outputTokens: tc.outputTokens,
        });

        const row = db.raw
          .prepare('SELECT created_at, cost_cny FROM request_logs WHERE id = ?')
          .get(logId) as { created_at: number; cost_cny: number };

        const expectedV072 = computeV072CostCny(
          {
            createdAt: row.created_at,
            inputTokens: tc.inputTokens,
            cacheReadTokens: tc.cacheReadTokens,
            cacheWriteTokens: tc.cacheWriteTokens,
            outputTokens: tc.outputTokens,
            tier: tc.tier,
            requestModel: tc.model,
            upstreamModel: tc.model,
            priceMultiplier: tc.priceMultiplier,
          },
          rules,
        );

        expect(row.cost_cny).toBe(expectedV072);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('decouples billing/savings from tier via isFixedCostSource(sourceType) while keeping existing backfilled numbers unchanged', () => {
    expect(isFixedCostSource({ sourceType: 'subscription_relay', tier: 2 })).toBe(
      true,
    );
    expect(isFixedCostSource({ sourceType: 'self_hosted', tier: 2 })).toBe(true);
    expect(isFixedCostSource({ sourceType: 'official_payg', tier: 1 })).toBe(
      false,
    );

    const rules: ModelPricingRule[] = [
      {
        pattern: '*',
        label: 'Flat 10',
        inputPerM: 10,
        cacheReadPerM: 10,
        outputPerM: 10,
        offPeakDiscount: false,
      },
    ];

    // Tier 1 channel with official_payg -> estimatedPayg > 0, monthlySaved = 0
    const paygOnT1 = computeSampleCost(
      {
        createdAt: Date.now(),
        inputTokens: 100_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        tier: 1,
        sourceType: 'official_payg',
      },
      rules,
    );
    expect(paygOnT1.estimatedPaygCostCny).toBeCloseTo(1.0, 6);
    expect(paygOnT1.monthlySavedCny).toBe(0);

    // Tier 2 channel with self_hosted -> monthlySaved > 0, estimatedPayg = 0
    const selfHostedOnT2 = computeSampleCost(
      {
        createdAt: Date.now(),
        inputTokens: 100_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        tier: 2,
        sourceType: 'self_hosted',
      },
      rules,
    );
    expect(selfHostedOnT2.monthlySavedCny).toBeCloseTo(1.0, 6);
    expect(selfHostedOnT2.estimatedPaygCostCny).toBe(0);

    // Today payg cost map respects source_type, not tier
    const { db, repo } = setupGateway();
    db.updateSystemSettings({ modelPricing: rules });
    const chPaygT1 = repo.createChannel({
      name: 'PAYG on Tier 1',
      providerPreset: 'custom',
      baseUrl: 'https://payg-t1.example.com',
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'official_payg',
    });
    const chSelfT2 = repo.createChannel({
      name: 'SelfHosted on Tier 2',
      providerPreset: 'custom',
      baseUrl: 'https://self-t2.example.com',
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'self_hosted',
    });
    const { record: k1 } = repo.createApiKey({ name: 'k-payg-t1' });
    const { record: k2 } = repo.createApiKey({ name: 'k-self-t2' });

    repo.insertRequestLog({
      apiKeyId: k1.id,
      channelId: chPaygT1.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'test',
      upstreamModel: 'test',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 100_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    });
    repo.insertRequestLog({
      apiKeyId: k2.id,
      channelId: chSelfT2.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'test',
      upstreamModel: 'test',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 100_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    });

    const todayK1 = repo.getApiKeyTodayEstimatedCost(k1.id);
    const todayK2 = repo.getApiKeyTodayEstimatedCost(k2.id);
    expect(todayK1.estimatedCostCny).toBe(1);
    expect(todayK1.paygCostCny).toBe(1);
    expect(todayK2.estimatedCostCny).toBe(1);
    expect(todayK2.paygCostCny).toBe(0);
  });

  it('exposes channels, settings, logs/CSV, playground explicit cost, and /api/ledger + /api/ledger/summary APIs', async () => {
    const { app, repo, identity, ledger } = setupGateway();

    const seller = await identity.createUser({ username: 'api_seller' });
    const merchant = identity.createMerchant({
      ownerUserId: seller.id,
      name: 'API Seller',
      commissionRate: 0.15,
    });

    // 1. Channels API validates merchant existence and persists 4 new fields
    const badChannelRes = await app.request('/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Merchant Ch',
        baseUrl: 'https://example.com/v1',
        protocols: ['openai-chat'],
        ownerMerchantId: 'mch_does_not_exist',
      }),
    });
    expect(badChannelRes.status).toBe(400);

    const createChRes = await app.request('/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Channel',
        baseUrl: 'https://seller.example.com/v1',
        protocols: ['openai-chat'],
        ownerMerchantId: merchant.id,
        visibility: 'public',
        sourceType: 'self_hosted',
        merchantMultiplier: 1.25,
      }),
    });
    expect(createChRes.status).toBe(201);
    const createdCh = (
      (await createChRes.json()) as {
        channel: {
          id: string;
          ownerMerchantId: string;
          visibility: string;
          sourceType: string;
          merchantMultiplier: number;
        };
      }
    ).channel;
    expect(createdCh.ownerMerchantId).toBe(merchant.id);
    expect(createdCh.visibility).toBe('public');
    expect(createdCh.sourceType).toBe('self_hosted');
    expect(createdCh.merchantMultiplier).toBe(1.25);

    const patchBadMerchant = await app.request(`/api/channels/${createdCh.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerMerchantId: 'mch_missing' }),
    });
    expect(patchBadMerchant.status).toBe(400);

    // 2. Settings API accepts platformCommissionRate (0-1) and credits {unitName, perCny > 0}
    const badSettings1 = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platformCommissionRate: 1.5 }),
    });
    expect(badSettings1.status).toBe(400);

    const badSettings2 = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credits: { unitName: '点数', perCny: 0 } }),
    });
    expect(badSettings2.status).toBe(400);

    const okSettingsRes = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        platformCommissionRate: 0.12,
        credits: { unitName: '点', perCny: 500 },
      }),
    });
    expect(okSettingsRes.status).toBe(200);
    const okSettings = (
      (await okSettingsRes.json()) as {
        settings: {
          platformCommissionRate: number;
          credits: { unitName: string; perCny: number };
        };
      }
    ).settings;
    expect(okSettings.platformCommissionRate).toBe(0.12);
    expect(okSettings.credits).toMatchObject({ unitName: '点', perCny: 500 });

    // 3. Explicit costCny caller (e.g. playground/direct) writes consistent zero-sum ledger rows
    const explicitReqId = repo.insertRequestLog({
      apiKeyId: null,
      channelId: createdCh.id,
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
      durationMs: 120,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 2.0,
    });
    const explicitEntries = ledger.queryEntries({
      requestId: explicitReqId,
    }).items;
    expect(explicitEntries).toHaveLength(3);
    expect(sumMicro(explicitEntries.map((e) => e.amountCny))).toBe(0);

    // 4. Logs API & CSV export include merchantId, merchantEarningCny, platformCommissionCny
    const logsRes = await app.request('/api/logs');
    expect(logsRes.status).toBe(200);
    const logsBody = (await logsRes.json()) as {
      items: Array<{
        id: string;
        merchantId: string | null;
        merchantEarningCny: number;
        platformCommissionCny: number;
      }>;
    };
    expect(logsBody.items[0]!.merchantId).toBe(merchant.id);
    expect(logsBody.items[0]!.merchantEarningCny).toBe(1.7);
    expect(logsBody.items[0]!.platformCommissionCny).toBe(0.3);

    const csvRes = await app.request('/api/logs/export.csv');
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('商家ID');
    expect(csvText).toContain('商家收益(CNY)');
    expect(csvText).toContain('平台抽成(CNY)');
    expect(csvText).toContain(merchant.id);

    // 5. GET /api/ledger & GET /api/ledger/summary (with filters & validation)
    const ledgerListRes = await app.request(
      `/api/ledger?request_id=${explicitReqId}&page=1&pageSize=10`,
    );
    expect(ledgerListRes.status).toBe(200);
    const ledgerListBody = (await ledgerListRes.json()) as {
      entries: Array<{ kind: string; amountCny: number }>;
      total: number;
    };
    expect(ledgerListBody.total).toBe(3);
    expect(ledgerListBody.entries).toHaveLength(3);

    const byMerchantRes = await app.request(
      `/api/ledger?account_type=platform&merchant_id=${merchant.id}&from=0&to=${Date.now() + 60_000}&page=1&pageSize=2`,
    );
    expect(byMerchantRes.status).toBe(200);
    const byMerchantBody = (await byMerchantRes.json()) as {
      entries: Array<{ kind: string; amountCny: number }>;
      total: number;
    };
    expect(byMerchantBody.total).toBe(1);
    expect(byMerchantBody.entries[0]!.amountCny).toBe(0.3);

    const badAccountTypeRes = await app.request(
      '/api/ledger?account_type=unknown_type',
    );
    expect(badAccountTypeRes.status).toBe(400);

    const ledgerSummaryRes = await app.request('/api/ledger/summary?days=7');
    expect(ledgerSummaryRes.status).toBe(200);
    const summaryBody = (await ledgerSummaryRes.json()) as {
      days: number;
      userChargeCny: number;
      merchantEarningCny: number;
      platformCommissionCny: number;
      platformAdjustCny: number;
      byMerchant: Array<{
        merchantId: string;
        merchantName: string;
        earningCny: number;
        commissionCny: number;
        requests: number;
      }>;
    };
    expect(summaryBody.days).toBe(7);
    expect(summaryBody.userChargeCny).toBe(2);
    expect(summaryBody.merchantEarningCny).toBe(1.7);
    expect(summaryBody.platformCommissionCny).toBe(0.3);
    expect(summaryBody.platformAdjustCny).toBe(0);
    expect(summaryBody.byMerchant).toEqual([
      {
        merchantId: merchant.id,
        merchantName: 'API Seller',
        earningCny: 1.7,
        commissionCny: 0.3,
        requests: 1,
      },
    ]);

    // 6. GET /api/ledger also supports limit & offset pagination
    const limitOffsetRes = await app.request(
      `/api/ledger?request_id=${explicitReqId}&limit=1&offset=1`,
    );
    expect(limitOffsetRes.status).toBe(200);
    const limitOffsetBody = (await limitOffsetRes.json()) as {
      entries: Array<{ id: string }>;
      total: number;
      page: number;
      pageSize: number;
    };
    expect(limitOffsetBody.total).toBe(3);
    expect(limitOffsetBody.entries).toHaveLength(1);
    expect(limitOffsetBody.page).toBe(2);
    expect(limitOffsetBody.pageSize).toBe(1);
  });

  it('blocks suspended merchant channels across routing, /v1/models, /v1/quota & playground, and restores immediately on resume', async () => {
    const { app, repo, identity } = setupGateway();

    const seller = await identity.createUser({ username: 'susp_seller' });
    const merchant = identity.createMerchant({
      ownerUserId: seller.id,
      name: 'Suspended Shop',
    });

    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-susp',
          object: 'chat.completion',
          model: 'susp-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Active!' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
      );
    });

    const publicCh = repo.createChannel({
      name: 'Merchant Public Ch',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'susp-model',
      modelPatterns: ['susp-model'],
      ownerMerchantId: merchant.id,
      visibility: 'public',
    });
    const privateCh = repo.createChannel({
      name: 'Merchant Private Ch',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      protocols: ['openai-chat'],
      upstreamModel: 'susp-priv-model',
      modelPatterns: ['susp-priv-model'],
      ownerMerchantId: merchant.id,
      visibility: 'private',
    });

    const { plaintextKey: ownerKey } = repo.createApiKey({
      name: 'Owner Key',
      ownerUserId: seller.id,
    });
    const { plaintextKey: buyerKey } = repo.createApiKey({
      name: 'Public Buyer Key',
    });

    // Active merchant: buyer sees publicCh, owner sees both
    const activeModels = (
      (await (
        await app.request('/v1/models', {
          headers: { authorization: `Bearer ${buyerKey}` },
        })
      ).json()) as { data: Array<{ id: string }> }
    ).data.map((d) => d.id);
    expect(activeModels).toContain('susp-model');

    // Suspend the merchant -> cache invalidated immediately
    identity.updateMerchant(merchant.id, { status: 'suspended' });

    const buyerSuspendedReq = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${buyerKey}`,
      },
      body: JSON.stringify({
        model: 'susp-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(buyerSuspendedReq.status).toBe(400);

    const ownerSuspendedPrivReq = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerKey}`,
      },
      body: JSON.stringify({
        model: 'susp-priv-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(ownerSuspendedPrivReq.status).toBe(400);

    const suspModels = (
      (await (
        await app.request('/v1/models', {
          headers: { authorization: `Bearer ${buyerKey}` },
        })
      ).json()) as { data: Array<{ id: string }> }
    ).data.map((d) => d.id);
    expect(suspModels).not.toContain('susp-model');

    const suspQuota = (await (
      await app.request('/v1/quota', {
        headers: { authorization: `Bearer ${ownerKey}` },
      })
    ).json()) as { upstreamPool: { channels: Array<{ id: string }> } };
    expect(suspQuota.upstreamPool.channels.map((c) => c.id)).toEqual([]);

    const pgModelsSusp = (
      (await (await app.request('/api/playground/models')).json()) as {
        models: string[];
      }
    ).models;
    expect(pgModelsSusp).not.toContain('susp-model');

    // Resume merchant -> channels immediately serve traffic again
    identity.updateMerchant(merchant.id, { status: 'active' });
    const resumedReq = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${buyerKey}`,
      },
      body: JSON.stringify({
        model: 'susp-model',
        messages: [{ role: 'user', content: 'resumed!' }],
      }),
    });
    expect(resumedReq.status).toBe(200);
    expect(privateCh.id).toBeTruthy();
    expect(publicCh.id).toBeTruthy();
  });

  it('maintains zero-sum, consistent explicit-split ledger rows, dangling-wallet payer fallback, and atomic SAVEPOINT cache rollback', async () => {
    const { db, repo, identity, ledger } = setupGateway();

    const seller = await identity.createUser({ username: 'explicit_seller' });
    const merchant = identity.createMerchant({
      ownerUserId: seller.id,
      name: 'Explicit Shop',
      commissionRate: 0.1,
    });
    const sellerWalletId = identity.getUserById(seller.id)!.walletMemberId!;
    const ch = repo.createChannel({
      name: 'Explicit Ch',
      providerPreset: 'custom',
      baseUrl: 'https://explicit.example.com/v1',
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
    });

    const buyerWallet = repo.createMember({
      name: 'Rollback Wallet',
      totalCostLimitCny: 50,
    });
    const { record: buyerKey, plaintextKey } = repo.createApiKey({
      name: 'Rollback Key',
      memberId: buyerWallet.id,
    });

    // 1. Explicit split with both merchantEarningCny and discounted platformCommissionCny
    const req1 = repo.insertRequestLog({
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
      ttftMs: 20,
      durationMs: 40,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 1.0,
      merchantId: merchant.id,
      merchantEarningCny: 0.9,
      platformCommissionCny: 0.2,
    });
    const log1 = repo.queryRequestLogs({ limit: 10 }).items.find((r) => r.id === req1)!;
    // Net platform share = 1.0 - 0.9 = 0.1 (0.2 commission + -0.1 adjust)
    expect(log1.platformCommissionCny).toBe(0.1);
    const entries1 = ledger.queryEntries({ requestId: req1 }).items;
    expect(sumMicro(entries1.map((e) => e.amountCny))).toBe(0);
    expect(
      entries1.find((e) => e.kind === 'platform_commission')?.amountCny,
    ).toBe(0.2);
    expect(
      entries1.find((e) => e.kind === 'platform_adjust')?.amountCny,
    ).toBe(-0.1);

    // 2. Explicit split with only platformCommissionCny (infers merchantEarningCny)
    const req2 = repo.insertRequestLog({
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
      ttftMs: 20,
      durationMs: 40,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 1.5,
      merchantId: merchant.id,
      platformCommissionCny: 0.15,
    });
    const log2 = repo.queryRequestLogs({ limit: 10 }).items.find((r) => r.id === req2)!;
    expect(log2.merchantEarningCny).toBe(1.35);
    expect(log2.platformCommissionCny).toBe(0.15);
    expect(sumMicro(ledger.queryEntries({ requestId: req2 }).items.map((e) => e.amountCny))).toBe(0);

    // 3. Zero-charge explicit split (100% discount) still balances to zero sum
    const req3 = repo.insertRequestLog({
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
      ttftMs: 20,
      durationMs: 40,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 0,
      merchantId: merchant.id,
      merchantEarningCny: 1.0,
      platformCommissionCny: 0.1,
    });
    const entries3 = ledger.queryEntries({ requestId: req3 }).items;
    expect(entries3).toHaveLength(4);
    expect(sumMicro(entries3.map((e) => e.amountCny))).toBe(0);

    // 4. Explicit cost with attempts = 0 does not write phantom cost or ledger rows
    const req4 = repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 400,
      outcome: 'error',
      attempts: 0,
      stickyHit: false,
      ttftMs: null,
      durationMs: 10,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costCny: 5.0,
    });
    const log4 = repo.queryRequestLogs({ limit: 10 }).items.find((r) => r.id === req4)!;
    expect(log4.costCny).toBe(0);
    expect(ledger.queryEntries({ requestId: req4 }).total).toBe(0);

    // 5. Dangling memberId falls back to api_key payer instead of non-existent wallet
    const { record: danglingKey } = repo.createApiKey({ name: 'Dangling Key' });
    db.raw
      .prepare('UPDATE api_keys SET member_id = ? WHERE id = ?')
      .run('mem_nonexistent', danglingKey.id);
    repo.invalidateCaches();
    const req5 = repo.insertRequestLog({
      apiKeyId: danglingKey.id,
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
      ttftMs: 20,
      durationMs: 40,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 1.0,
    });
    const charge5 = ledger
      .queryEntries({ requestId: req5 })
      .items.find((e) => e.kind === 'usage_charge')!;
    expect(charge5.accountType).toBe('api_key');
    expect(charge5.accountId).toBe(danglingKey.id);

    // 6. SAVEPOINT rollback on ledger insert error leaves both DB and in-memory caches untouched
    // Warm caches before failure
    const beforeBuyer = repo.getMemberById(buyerWallet.id)!;
    const beforeSeller = repo.getMemberById(sellerWalletId)!;
    const beforeKey = repo.verifyClientApiKey(plaintextKey)!;
    const beforeMerchant = identity.getMerchantById(merchant.id)!;
    const beforeLogsTotal = repo.queryRequestLogs({ limit: 1 }).total;
    const beforeLedgerTotal = ledger.queryEntries({}).total;

    db.raw.exec(`
      CREATE TRIGGER trg_fail_ledger_insert
      BEFORE INSERT ON ledger_entries
      BEGIN
        SELECT RAISE(ABORT, 'simulated ledger failure');
      END;
    `);
    try {
      expect(() =>
        repo.insertRequestLog({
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
          ttftMs: 20,
          durationMs: 40,
          inputTokens: 100_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 50_000,
          costCny: 9.99,
        }),
      ).toThrow(/simulated ledger failure/);
    } finally {
      db.raw.exec('DROP TRIGGER IF EXISTS trg_fail_ledger_insert;');
    }

    expect(repo.queryRequestLogs({ limit: 1 }).total).toBe(beforeLogsTotal);
    expect(ledger.queryEntries({}).total).toBe(beforeLedgerTotal);
    expect(repo.getMemberById(buyerWallet.id)!.usedCostCny).toBe(
      beforeBuyer.usedCostCny,
    );
    expect(repo.getMemberById(sellerWalletId)!.earnedCny).toBe(
      beforeSeller.earnedCny,
    );
    expect(repo.verifyClientApiKey(plaintextKey)!.usedCostCny).toBe(
      beforeKey.usedCostCny,
    );
    expect(identity.getMerchantById(merchant.id)!.earnedTotalCny).toBe(
      beforeMerchant.earnedTotalCny,
    );
  });

  it('meets performance budget: average added time of insertRequestLog with ledger < 1ms over 2,000 inserts', () => {
    const dir = createTempDir('flash-studio-v080-m3-perf-');
    const db = new FlashDatabase(path.join(dir, 'perf.sqlite'));
    openDbs.push(db);
    const repo = new FlashRepository(db, 'perf-secret');
    const identity = new IdentityRepository(db);

    db.updateSystemSettings({ platformCommissionRate: 0.1 });
    const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
    const ch = repo.createChannel({
      name: 'Perf Channel',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://perf.example.com/v1',
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      merchantMultiplier: 1.2,
    });
    const member = repo.createMember({
      name: 'Perf Buyer',
      totalCostLimitCny: 100_000,
    });
    const { record: apiKey } = repo.createApiKey({
      name: 'Perf Key',
      memberId: member.id,
      ownerUserId: admin.id,
      priceMultiplier: 0.9,
    });
    const snapshot = repo.snapshotChannelBilling(ch);

    const N = 2000;

    // Warm up prepared statements & caches
    for (let i = 0; i < 20; i++) {
      repo.insertRequestLog({
        apiKeyId: apiKey.id,
        channelId: ch.id,
        channelSnapshot: snapshot,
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
        ttftMs: 40,
        durationMs: 120,
        inputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500,
      });
    }

    // Measure 2,000 unbilled inserts (baseline: request_logs + api_keys + members usage, NO ledger rows)
    const t0Base = performance.now();
    for (let i = 0; i < N; i++) {
      repo.insertRequestLog({
        apiKeyId: apiKey.id,
        channelId: ch.id,
        channelSnapshot: snapshot,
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
        ttftMs: 40,
        durationMs: 120,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      });
    }
    const baseMs = performance.now() - t0Base;

    // Measure 2,000 billed inserts (with computeBillingChain + 4 ledger rows + wallet/merchant earned updates)
    const t0Ledger = performance.now();
    for (let i = 0; i < N; i++) {
      repo.insertRequestLog({
        apiKeyId: apiKey.id,
        channelId: ch.id,
        channelSnapshot: snapshot,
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
        ttftMs: 40,
        durationMs: 120,
        inputTokens: 10_000,
        cacheReadTokens: 2_000,
        cacheWriteTokens: 0,
        outputTokens: 2_000,
      });
    }
    const ledgerMs = performance.now() - t0Ledger;

    const avgBaseMs = baseMs / N;
    const avgLedgerMs = ledgerMs / N;
    const avgAddedMs = Math.max(0, avgLedgerMs - avgBaseMs);

    console.log(
      `[Perf 2000 inserts] baseline=${avgBaseMs.toFixed(4)}ms/op, withLedger=${avgLedgerMs.toFixed(4)}ms/op, added=${avgAddedMs.toFixed(4)}ms/op (total=${ledgerMs.toFixed(1)}ms)`,
    );

    expect(avgAddedMs).toBeLessThan(1.0);
    expect(roundMicroCny(avgLedgerMs)).toBeLessThan(2.0);
  });
});
