import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { createMailer } from '../server/core/mailer.js';
import { resolvePricingRule } from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import {
  UpstreamResponseTooLargeError,
  readResponseTextStrict,
  upstreamRequest,
} from '../server/core/upstream-fetch.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  FlashRepository,
  getWalletSpendable,
  toMicroCnyInt,
} from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  vi.restoreAllMocks();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; hits: () => number }> {
  let count = 0;
  const srv = http.createServer((req, res) => {
    count += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, hits: () => count };
}

function getLedgerGlobalMicroSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  return Object.is(row.sum_micro, -0) ? 0 : row.sum_micro;
}

function getWalletLedgerMicroSum(db: FlashDatabase, walletId: string): number {
  const row = db.raw
    .prepare(
      `SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro
       FROM ledger_entries WHERE account_type = 'wallet' AND account_id = ?`,
    )
    .get(walletId) as { sum_micro: number };
  return Object.is(row.sum_micro, -0) ? 0 : row.sum_micro;
}

function createEnv(
  overrides: Parameters<typeof loadConfig>[0] = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-phase0-p0-'));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    secret: 'phase0-p0-test-secret-0123456789abcdef',
    allowInProcessLoopback: true,
    ...overrides,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    startedAt: Date.now(),
  });
  return { dir, config, db, repo, identity, runtime, app };
}

describe('Phase 0 Milestone 2: P0 Security & Billing Hardening', () => {
  it('P0-1a: virtual routing group reserves worst-case model price, bills actual upstreamModel, and never silently zeroes/haircuts over-budget settlement', async () => {
    const { db, repo, identity, app } = createEnv();

    // Enable public market so third-party merchant channel is routable;
    // disable BPE inflation clamp so mock upstream's exact usage numbers settle verbatim.
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
      featureFlags: {
        multiHopResale: false,
        merchantSelfService: true,
        fraudArbitration3x: false,
        publicMarket: true,
      },
      routingGroups: [
        {
          id: 'grp_mixed',
          name: 'auto/flash',
          strategy: 'fallback',
          models: ['claude-opus-4-6', 'deepseek-v4.1-flash'],
          enabled: true,
        },
      ],
    });

    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_opus',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Opus reply' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 1_000,
            // 10k output tokens on Claude Opus (540 CNY/M) = 5.40 + 0.108 = 5.508 CNY
            completion_tokens: 10_000,
            total_tokens: 11_000,
          },
        }),
      );
    });

    const sellerUser = await identity.createUser({
      username: 'p01_seller',
      password: 'password123',
      role: 'user',
    });
    const sellerWallet = repo.createMember({
      name: 'p01_seller_wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    identity.updateUser(sellerUser.id, { walletMemberId: sellerWallet.id });
    const merchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Opus Merchant',
      requiredDepositCny: 0,
      settlementDelayDays: 0,
      commissionRate: 0.1,
    });
    repo.createChannel({
      name: 'Opus Upstream',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-opus',
      upstreamModel: 'claude-opus-4-6',
      modelPatterns: ['claude-opus-4-6'],
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    // 1. Tight wallet (¥0.05) calling virtual group `auto/flash` with max_tokens=500:
    // If mispriced as `*flash*` (4 CNY/M -> ¥0.002), it would slip through!
    // Priced at worst-case candidate `claude-opus-4-6` (540 CNY/M -> ¥0.27 > ¥0.05), MUST be rejected 429!
    const poorWallet = repo.createMember({
      name: 'poor_group_buyer',
      totalCostLimitCny: 0.05,
      enforceTotalCostLimit: true,
    });
    const poorKey = repo.createApiKey({
      name: 'poor-key',
      memberId: poorWallet.id,
    }).plaintextKey;

    const blockedRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${poorKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'auto/flash',
        max_tokens: 500,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(blockedRes.status).toBe(429);
    expect(upstream.hits()).toBe(0);

    // 2. Wallet with ¥0.50 passes pre-flight for max_tokens=500 (~¥0.27),
    // upstream overshoots to 10,000 output tokens (~¥5.508) on claude-opus-4-6.
    // Settlement MUST bill actual `claude-opus-4-6` price (NOT `auto/flash` `*flash*`),
    // MUST book full ~¥5.508 without silent zeroing, MUST credit merchant full 90% share,
    // MUST keep zero-sum ledger === 0, and MUST block next request with 429!
    const midWallet = repo.createMember({
      name: 'mid_group_buyer',
      totalCostLimitCny: 0.5,
      enforceTotalCostLimit: true,
    });
    const midKey = repo.createApiKey({
      name: 'mid-key',
      memberId: midWallet.id,
    }).plaintextKey;

    const okRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${midKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'auto/flash',
        max_tokens: 500,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(upstream.hits()).toBe(1);

    const midAfter = repo.getMemberById(midWallet.id)!;
    const sellerAfter = repo.getMemberById(sellerWallet.id)!;
    // True Opus cost for 1000 input (108/M = 0.108) + 10000 output (540/M = 5.4) = 5.508 CNY
    expect(midAfter.usedCostCny).toBeCloseTo(5.508, 2);
    expect(getWalletSpendable(midAfter)!).toBeLessThan(0);
    expect(toMicroCnyInt(getWalletSpendable(midAfter)!)).toBe(
      getWalletLedgerMicroSum(db, midWallet.id),
    );
    // Merchant receives full 90% of 5.508 = ~4.9572 CNY (not haircut to 0.50!)
    expect(sellerAfter.earnedCny).toBeCloseTo(5.508 * 0.9, 2);
    expect(getLedgerGlobalMicroSum(db)).toBe(0);

    // Subsequent request on negative-spendable wallet is blocked 429 immediately
    const frozenRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${midKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'auto/flash',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'again' }],
      }),
    });
    expect(frozenRes.status).toBe(429);
    expect(upstream.hits()).toBe(1);
  });

  it('P0-1b: 100-concurrency critical balance test — zero missed charges, strict ledger zero-sum, and pending reservations return to 0', async () => {
    const { db, repo, runtime, app } = createEnv();
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });

    const upstream = await startMockUpstream((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_conc',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 1_000,
              completion_tokens: 1_000,
              total_tokens: 2_000,
            },
          }),
        );
      }, 5);
    });

    repo.createChannel({
      name: 'Conc Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-conc',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o'],
      protocols: ['openai-chat'],
      maxConcurrency: 200,
      sourceType: 'official_payg',
    });

    // Each request reserves ~1000*72/M + input ≈ ¥0.072; wallet has ¥1.00 -> ~13 can run concurrently
    const wallet = repo.createMember({
      name: 'conc_buyer',
      totalCostLimitCny: 1.0,
      enforceTotalCostLimit: true,
    });
    const keyObj = repo.createApiKey({
      name: 'conc-key',
      memberId: wallet.id,
    });

    const responses = await Promise.all(
      Array.from({ length: 100 }, () =>
        app.request('http://127.0.0.1/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${keyObj.plaintextKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-4o',
            max_tokens: 1_000,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        }),
      ),
    );

    const okCount = responses.filter((r) => r.status === 200).length;
    const rateLimitedCount = responses.filter((r) => r.status === 429).length;
    expect(okCount).toBeGreaterThan(0);
    expect(okCount + rateLimitedCount).toBe(100);
    expect(okCount).toBeLessThan(100);

    // Every succeeded request was billed (gpt-4o: 1000*18/M + 1000*72/M = 0.09 CNY each)
    const after = repo.getMemberById(wallet.id)!;
    expect(after.usedCostCny).toBeCloseTo(okCount * 0.09, 4);
    expect(toMicroCnyInt(getWalletSpendable(after)!)).toBe(
      getWalletLedgerMicroSum(db, wallet.id),
    );
    expect(getLedgerGlobalMicroSum(db)).toBe(0);

    // All in-flight pending reservations released to exact 0
    expect(runtime.getMemberPendingMicro(wallet.id)).toBe(0);
    expect(runtime.getKeyPendingMicro(keyObj.record.id)).toBe(0);
  });

  it('P0-2: default settings include mainstream high-price safety presets while custom user pricing rules still take priority', () => {
    const { db } = createEnv();
    const defaultPricing = db.getSystemSettings().modelPricing;

    // Fresh DB prices Claude Opus & GPT-4o at mainstream preset rates (never cheap `*` fallback)
    const opusRule = resolvePricingRule('claude-opus-4-6', 'claude-opus-4-6', defaultPricing);
    expect(opusRule.inputPerM).toBe(108);
    expect(opusRule.outputPerM).toBe(540);

    const gpt4oRule = resolvePricingRule('gpt-4o', 'gpt-4o', defaultPricing);
    expect(gpt4oRule.inputPerM).toBe(18);
    expect(gpt4oRule.outputPerM).toBe(72);

    // Opaque upstream ID falls back to requestModel instead of cheap `*`
    const opaqueRule = resolvePricingRule('claude-opus-4-6', 'ep-20260101-abc', defaultPricing);
    expect(opaqueRule.inputPerM).toBe(108);

    // Explicit user custom pricing overrides preset
    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*claude*opus*',
          label: 'Custom Opus',
          inputPerM: 88,
          cacheReadPerM: 8.8,
          outputPerM: 320,
          offPeakDiscount: false,
        },
        ...defaultPricing,
      ],
    });
    const customRule = resolvePricingRule(
      'claude-opus-4-6',
      'claude-opus-4-6',
      db.getSystemSettings().modelPricing,
    );
    expect(customRule.label).toBe('Custom Opus');
    expect(customRule.inputPerM).toBe(88);
  });

  it('P0-3: caps oversized non-streaming upstream responses and blocks gzip/brotli decompression bombs without OOM', async () => {
    // 1. Oversized raw non-streaming proxy response (> maxUpstreamResponseBytes) -> 502 response_too_large & releases slots
    const { repo, runtime, app } = createEnv({
      maxUpstreamResponseBytes: 64 * 1024, // 64 KB limit for fast test
      maxDecompressedResponseBytes: 128 * 1024,
    });

    const hugeUpstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const bigPayload = JSON.stringify({
        id: 'huge',
        choices: [{ message: { role: 'assistant', content: 'A'.repeat(200 * 1024) } }],
      });
      res.end(bigPayload);
    });

    const ch = repo.createChannel({
      name: 'Huge Upstream',
      providerPreset: 'custom',
      baseUrl: hugeUpstream.baseUrl,
      apiKey: 'sk-huge',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });
    const wallet = repo.createMember({
      name: 'p03_buyer',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const keyObj = repo.createApiKey({ name: 'p03-key', memberId: wallet.id });

    const hugeRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyObj.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(hugeRes.status).toBe(502);
    const hugeBody = (await hugeRes.json()) as { error?: { type?: string } };
    expect(hugeBody.error?.type).toBe('response_too_large');
    expect(runtime.getActiveCount(ch.id)).toBe(0);
    expect(runtime.getMemberPendingMicro(wallet.id)).toBe(0);

    // 2. High-compression gzip bomb (10 MB of zeros compressed to ~10 KB) capped at 64 KB decompressed
    const tenMbZeros = Buffer.alloc(10 * 1024 * 1024, 0x41);
    const gzippedBomb = zlib.gzipSync(tenMbZeros);
    const brotliBomb = zlib.brotliCompressSync(tenMbZeros);
    expect(gzippedBomb.byteLength).toBeLessThan(32 * 1024);

    const bombServer = await startMockUpstream((req, res) => {
      if (req.url === '/br') {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-encoding': 'br',
        });
        res.end(brotliBomb);
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/plain',
        'content-encoding': 'gzip',
      });
      res.end(gzippedBomb);
    });

    const gzipResp = await upstreamRequest(`${bombServer.baseUrl}/gzip`, {
      maxDecompressedBytes: 64 * 1024,
    });
    await expect(readResponseTextStrict(gzipResp, 1024 * 1024)).rejects.toThrow(
      UpstreamResponseTooLargeError,
    );

    const brResp = await upstreamRequest(`${bombServer.baseUrl}/br`, {
      maxDecompressedBytes: 64 * 1024,
    });
    await expect(readResponseTextStrict(brResp, 1024 * 1024)).rejects.toThrow(
      UpstreamResponseTooLargeError,
    );
  });

  it('P0-4: enforces all 5 production auth guardrails (no bypass on prod/non-loopback, mustChangePassword 403, TRUST_PROXY_HOPS, prod console mailer blocked, FLASH_STUDIO_SECRET env vs file warn)', async () => {
    // 1a. Non-loopback host (0.0.0.0) disables passwordless loopback bypass
    const nonLoopbackEnv = createEnv({ host: '0.0.0.0', nodeEnv: 'development' });
    const blockedNonLoopback = await nonLoopbackEnv.app.request(
      'http://127.0.0.1/api/channels',
    );
    expect(blockedNonLoopback.status).toBe(403);
    expect(((await blockedNonLoopback.json()) as { error: string }).error).toBe(
      'admin_password_required',
    );

    // 1b. NODE_ENV=production on 127.0.0.1 ALSO disables passwordless bypass
    const prodEnv = createEnv({ host: '127.0.0.1', nodeEnv: 'production' });
    const blockedProd = await prodEnv.app.request('http://127.0.0.1/api/channels');
    expect(blockedProd.status).toBe(403);
    expect(((await blockedProd.json()) as { error: string }).error).toBe(
      'admin_password_required',
    );

    // 2. mustChangePassword === true blocks business & admin APIs with 403 password_change_required,
    // while still allowing /api/auth/me, /api/auth/change-password, and /api/auth/logout
    const authEnv = createEnv({ envAdminPassword: 'admin-secret-password' });
    const tempUser = await authEnv.identity.createUser({
      username: 'force_pwd_user',
      password: 'temp-password-1',
      role: 'user',
      mustChangePassword: true,
    });
    expect(tempUser.mustChangePassword).toBe(true);

    const loginRes = await authEnv.app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'force_pwd_user',
        password: 'temp-password-1',
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const blockedBusiness = await authEnv.app.request('http://127.0.0.1/api/me', {
      headers: { cookie },
    });
    expect(blockedBusiness.status).toBe(403);
    expect(((await blockedBusiness.json()) as { error: string }).error).toBe(
      'password_change_required',
    );

    // Auth status endpoint stays accessible
    const authMeRes = await authEnv.app.request('http://127.0.0.1/api/auth/me', {
      headers: { cookie },
    });
    expect(authMeRes.status).toBe(200);

    // Changing password succeeds and unblocks /api/me
    const changeRes = await authEnv.app.request(
      'http://127.0.0.1/api/auth/change-password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          currentPassword: 'temp-password-1',
          newPassword: 'brand-new-password-2',
        }),
      },
    );
    expect(changeRes.status).toBe(200);

    const unblockedMe = await authEnv.app.request('http://127.0.0.1/api/me', {
      headers: { cookie },
    });
    expect(unblockedMe.status).toBe(200);

    // 3. TRUST_PROXY_HOPS multi-hop IP extraction (CDN + Nginx -> TRUST_PROXY_HOPS=2)
    // Header: "spoofed-attacker, 203.0.113.55, 198.51.100.10" -> real client is 203.0.113.55!
    const hopEnv = createEnv({
      trustProxy: true,
      trustProxyHops: 2,
    });
    const hopWallet = hopEnv.repo.createMember({ name: 'hop_wallet' });
    const hopKey = hopEnv.repo.createApiKey({
      name: 'hop-ip-key',
      memberId: hopWallet.id,
      allowedIps: ['203.0.113.55'],
    }).plaintextKey;

    const mockOk = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ok',
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
      );
    });
    hopEnv.repo.createChannel({
      name: 'Hop Upstream',
      providerPreset: 'custom',
      baseUrl: mockOk.baseUrl,
      apiKey: 'sk-hop',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });

    // Matches real client IP (2nd from right) -> 200
    const hopAllowed = await hopEnv.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${hopKey}`,
          'content-type': 'application/json',
          'x-forwarded-for': '1.2.3.4, 203.0.113.55, 198.51.100.10',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(hopAllowed.status).toBe(200);

    // Spoofing on the left while real client (2nd from right) is 198.51.100.99 -> blocked 403!
    const hopSpoofed = await hopEnv.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${hopKey}`,
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.55, 198.51.100.99, 198.51.100.10',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(hopSpoofed.status).toBe(403);

    // 4. Production disables MAIL_TRANSPORT=console and never prints plaintext codes
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const prodMailer = createMailer(prodEnv.config);
    await expect(
      prodMailer.send({
        to: 'user@example.com',
        subject: 'Verification',
        text: 'Your code is 849201',
      }),
    ).rejects.toThrow(/MAIL_TRANSPORT=console/i);
    for (const call of logSpy.mock.calls) {
      expect(call.join(' ')).not.toContain('849201');
    }

    // 5. FLASH_STUDIO_SECRET env takes priority; falling back to ./data/.secret emits console.warn
    const prevSecret = process.env.FLASH_STUDIO_SECRET;
    try {
      const secretDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-sec-env-'));
      tempDirs.push(secretDir1);
      process.env.FLASH_STUDIO_SECRET = 'env-injected-master-secret-0123456789';
      const envCfg = loadConfig({ dataDir: secretDir1 });
      expect(envCfg.secretSource).toBe('env');
      expect(envCfg.secret).toBe('env-injected-master-secret-0123456789');

      delete process.env.FLASH_STUDIO_SECRET;
      const secretDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-sec-file-'));
      tempDirs.push(secretDir2);
      warnSpy.mockClear();
      const fileCfg = loadConfig({ dataDir: secretDir2 });
      expect(fileCfg.secretSource).toBe('file');
      expect(
        warnSpy.mock.calls.some((args) =>
          args.join(' ').includes('FLASH_STUDIO_SECRET'),
        ),
      ).toBe(true);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.FLASH_STUDIO_SECRET;
      } else {
        process.env.FLASH_STUDIO_SECRET = prevSecret;
      }
    }
  });
});
