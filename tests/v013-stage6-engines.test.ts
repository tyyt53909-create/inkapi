import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../server/config.js';
import {
  BatchParseError,
  executeBatchChannelImport,
  executeBatchChannelTests,
  parseBatchChannelInput,
  sanitizeErrorForMerchant,
} from '../server/core/batch-channels.js';
import {
  MarketplaceAlertService,
  notifyChannelInflationPaused,
  notifyMerchantApplicationPending,
  notifyMerchantDepositShortfall,
  notifyMerchantSuspendedCascade,
} from '../server/core/marketplace-alerts.js';
import { AlertNotifier } from '../server/core/notifier.js';
import {
  buildMerchantReconciliationStatement,
  buildOperatorReconciliationStatement,
  escapeCsvCell,
  formatMerchantReconciliationCsv,
  formatOperatorReconciliationCsv,
  toCsvWithBom,
} from '../server/core/reconciliation-export.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { SESSION_COOKIE_NAME } from '../server/routes/auth.js';
import { createStage6OpsRoutes } from '../server/routes/stage6-ops.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v013-stage6-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: http.RequestListener,
): Promise<{ origin: string; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to start local mock server');
  }
  const origin = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(origin);
  return { origin, server };
}

function setupEnv() {
  const dataDir = createTempDir();
  const config = loadConfig({ dataDir, allowInProcessLoopback: true });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const ledger = new LedgerRepository(db);
  const settlement = new SettlementService(db, repo, identity);
  const notifier = new AlertNotifier(db);
  db.updateSystemSettings({
    merchantOnboarding: 'approval',
    featureFlags: {
      ...db.getSystemSettings().featureFlags,
      merchantSelfService: true,
      multiHopResale: true,
      publicMarket: true,
      fraudArbitration3x: true,
    },
  });

  const createSessionCookieForUser = (userId: string): string => {
    const { rawToken } = identity.createSession({ userId });
    return `${SESSION_COOKIE_NAME}=${rawToken}`;
  };

  const createTestUserWithMerchant = async (
    username: string,
    opts?: {
      role?: 'operator' | 'user';
      merchantName?: string;
      initialBalanceCny?: number;
      lockDepositCny?: number;
      requiredDepositCny?: number;
    },
  ) => {
    const wallet = repo.createMember({
      name: `${username} Wallet`,
      totalCostLimitCny: opts?.initialBalanceCny ?? 500,
      enforceTotalCostLimit: true,
    });
    const user = await identity.createUser({
      username,
      password: 'password123',
      role: opts?.role ?? 'user',
      walletMemberId: wallet.id,
    });
    const cookie = createSessionCookieForUser(user.id);
    const merchant = opts?.merchantName
      ? identity.createMerchant({
          ownerUserId: user.id,
          name: opts.merchantName,
          requiredDepositCny: opts.requiredDepositCny ?? 50,
        })
      : null;
    if (merchant && opts?.lockDepositCny && opts.lockDepositCny > 0) {
      settlement.lockMerchantDeposit({
        merchantId: merchant.id,
        amountCny: opts.lockDepositCny,
      });
    }
    return { user, wallet, cookie, merchant };
  };

  const app = new Hono();
  app.route(
    '/',
    createStage6OpsRoutes({ db, repo, identity, merchantPortal, notifier }),
  );

  return {
    db,
    repo,
    identity,
    merchantPortal,
    ledger,
    settlement,
    notifier,
    app,
    createTestUserWithMerchant,
  };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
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

describe('Stage 6-1: Batch Channel Parser & Importer', () => {
  it('parses JSON, RFC-4180 CSV (quoted commas/quotes), and lines shorthand with auto-naming & 50-item cap', () => {
    const jsonItems = parseBatchChannelInput({
      format: 'json',
      rawText: JSON.stringify({
        channels: [
          { name: 'Alpha', baseUrl: 'https://a.example.com', apiKey: 'sk-a' },
        ],
      }),
    });
    expect(jsonItems).toHaveLength(1);
    expect(jsonItems[0]?.name).toBe('Alpha');

    const csvText = [
      'name,baseUrl,apiKey,providerPreset,upstreamModel,notes,merchantMultiplier',
      '"Relay, ""North""",https://north.example.com,sk-n1,openai-relay,deepseek-v4.1-flash,"note, ""quoted""",1.25',
      ',https://south.example.com,sk-s1,deepseek-official,deepseek-chat,,1.1',
    ].join('\r\n');
    const csvItems = parseBatchChannelInput({
      format: 'csv',
      rawText: csvText,
      defaults: { namePrefix: '华南节点' },
    });
    expect(csvItems).toHaveLength(2);
    expect(csvItems[0]?.name).toBe('Relay, "North"');
    expect(csvItems[0]?.notes).toBe('note, "quoted"');
    expect(csvItems[1]?.name).toBe('华南节点 #2');

    const linesText = [
      '# comment line',
      '',
      'Node A | https://a.example.com | sk-1 | openai-relay | gpt-4o',
      'https://b.example.com | sk-2',
      'https://c.example.com,sk-3',
    ].join('\n');
    const lineItems = parseBatchChannelInput({
      format: 'lines',
      rawText: linesText,
      defaults: { namePrefix: '快速节点' },
    });
    expect(lineItems).toHaveLength(3);
    expect(lineItems[0]?.name).toBe('Node A');
    expect(lineItems[0]?.upstreamModel).toBe('gpt-4o');
    expect(lineItems[1]?.name).toBe('快速节点 #2');
    expect(lineItems[1]?.baseUrl).toBe('https://b.example.com');
    expect(lineItems[2]?.name).toBe('快速节点 #3');
    expect(lineItems[2]?.apiKey).toBe('sk-3');

    // 0 items & >50 items rejected with batch_limit_exceeded
    expect(() =>
      parseBatchChannelInput({ format: 'lines', rawText: '# only comment\n  ' }),
    ).toThrow(BatchParseError);
    try {
      parseBatchChannelInput({
        format: 'json',
        items: Array.from({ length: 51 }, (_, i) => ({
          name: `N${i}`,
          baseUrl: 'https://a.example.com',
        })),
      });
      expect.unreachable('should reject >50 items');
    } catch (err) {
      expect(err).toBeInstanceOf(BatchParseError);
      expect((err as BatchParseError).code).toBe('batch_limit_exceeded');
    }
  });

  it('enforces dryRun, duplicate policies (skip/suffix/error), merchant SSRF, riskAcknowledged & deposit checks', async () => {
    const env = setupEnv();
    const mchPoor = await env.createTestUserWithMerchant('mch_poor', {
      merchantName: '无押金商家',
      lockDepositCny: 0,
      requiredDepositCny: 50,
    });
    const mchRich = await env.createTestUserWithMerchant('mch_rich', {
      merchantName: '满押金商家',
      lockDepositCny: 100,
      requiredDepositCny: 50,
    });

    // 1. dryRun validates without persisting
    const dryRes = await executeBatchChannelImport({
      db: env.db,
      repo: env.repo,
      actor: { mode: 'operator' },
      dryRun: true,
      items: [
        { name: 'Op Node 1', baseUrl: 'https://op1.example.com', apiKey: 'sk-1' },
        { name: 'Op Node 2', baseUrl: 'https://op2.example.com', apiKey: 'sk-2' },
      ],
    });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.summary).toMatchObject({ total: 2, created: 0, valid: 2, skipped: 0, failed: 0 });
    expect(env.repo.listChannels()).toHaveLength(0);

    // 2. Real import + duplicate skip + suffix + error
    const first = await executeBatchChannelImport({
      db: env.db,
      repo: env.repo,
      actor: { mode: 'operator' },
      items: [
        { name: 'Shared Name', baseUrl: 'https://op1.example.com', apiKey: 'sk-1' },
      ],
    });
    expect(first.summary.created).toBe(1);

    const dupSkip = await executeBatchChannelImport({
      db: env.db,
      repo: env.repo,
      actor: { mode: 'operator' },
      onDuplicateName: 'skip',
      items: [
        { name: 'Shared Name', baseUrl: 'https://op2.example.com', apiKey: 'sk-2' },
      ],
    });
    expect(dupSkip.summary.skipped).toBe(1);
    expect(dupSkip.results[0]?.status).toBe('skipped');

    const dupSuffix = await executeBatchChannelImport({
      db: env.db,
      repo: env.repo,
      actor: { mode: 'operator' },
      onDuplicateName: 'suffix',
      items: [
        { name: 'Shared Name', baseUrl: 'https://op2.example.com', apiKey: 'sk-2' },
      ],
    });
    expect(dupSuffix.summary.created).toBe(1);
    expect(dupSuffix.results[0]?.name).toBe('Shared Name #2');

    // 3. Merchant security parity: SSRF, subscription_relay riskAck, deposit, upstreamChannelId, absolute overrides
    const merchantRes = await executeBatchChannelImport({
      db: env.db,
      repo: env.repo,
      actor: {
        mode: 'merchant',
        merchantId: mchPoor.merchant!.id,
        ownerUserId: mchPoor.user.id,
      },
      items: [
        // Private IP SSRF
        { name: 'SSRF Loopback', baseUrl: 'http://127.0.0.1:9999', visibility: 'private' },
        { name: 'SSRF Meta', baseUrl: 'http://169.254.169.254/latest', visibility: 'private' },
        // subscription_relay without riskAcknowledged
        { name: 'Sub No Ack', baseUrl: 'https://sub.example.com', sourceType: 'subscription_relay', visibility: 'private' },
        // public enabled without deposit -> error
        { name: 'Public No Deposit', baseUrl: 'https://pub.example.com', visibility: 'public', enabled: true },
        // public disabled without deposit -> allowed
        { name: 'Public Disabled', baseUrl: 'https://pub2.example.com', visibility: 'public', enabled: false, channelGroup: 'vip' },
        // upstreamChannelId rejected
        { name: 'Resale Not Allowed', baseUrl: 'https://r.example.com', upstreamChannelId: 'ch_abc', visibility: 'private' },
        // absolute endpointOverrides rejected
        {
          name: 'Abs Override',
          baseUrl: 'https://abs.example.com',
          visibility: 'private',
          endpointOverrides: { 'openai-chat': 'http://127.0.0.1:8080/v1/chat/completions' },
        },
      ],
    });
    expect(merchantRes.ok).toBe(false);
    expect(merchantRes.summary).toMatchObject({ total: 7, created: 1, failed: 6 });
    expect(merchantRes.results[0]?.status).toBe('error');
    expect(merchantRes.results[1]?.status).toBe('error');
    expect(merchantRes.results[2]?.error).toContain('风险告知');
    expect(merchantRes.results[3]?.error).toContain('保证金');
    expect(merchantRes.results[4]?.status).toBe('created');
    expect(merchantRes.results[5]?.status).toBe('error');
    expect(merchantRes.results[6]?.status).toBe('error');

    // Verify channelGroup forced to 'default' and ownerMerchantId forced to merchant
    const createdCh = env.repo.getChannelById(merchantRes.results[4]!.channelId!)!;
    expect(createdCh.channelGroup).toBe('default');
    expect(createdCh.ownerMerchantId).toBe(mchPoor.merchant!.id);
    expect(createdCh.allowPrivateTarget).toBe(false);

    // 4. Rich merchant with defaults.riskAcknowledged = true succeeds for public subscription_relay
    const richRes = await executeBatchChannelImport({
      db: env.db,
      repo: env.repo,
      actor: {
        mode: 'merchant',
        merchantId: mchRich.merchant!.id,
        ownerUserId: mchRich.user.id,
      },
      defaults: { riskAcknowledged: true },
      items: [
        {
          name: 'Rich Sub Channel',
          baseUrl: 'https://sub-ok.example.com',
          sourceType: 'subscription_relay',
          visibility: 'public',
          merchantMultiplier: 1.5,
        },
      ],
    });
    expect(richRes.ok).toBe(true);
    expect(richRes.summary.created).toBe(1);
    const richCh = env.repo.getChannelById(richRes.results[0]!.channelId!)!;
    expect(richCh.riskAcknowledgedAt).toBeTypeOf('number');

    // 5. Operator allowPrivateTarget restricted to mch_platform + self_hosted
    const opPrivRes = await executeBatchChannelImport({
      db: env.db,
      repo: env.repo,
      actor: { mode: 'operator' },
      items: [
        {
          name: 'Bad Private Payg',
          baseUrl: 'http://127.0.0.1:11434',
          sourceType: 'official_payg',
          allowPrivateTarget: true,
        },
        {
          name: 'Good Platform Ollama',
          baseUrl: 'http://127.0.0.1:11434',
          sourceType: 'self_hosted',
          ownerMerchantId: PLATFORM_MERCHANT_ID,
          allowPrivateTarget: true,
        },
      ],
    });
    expect(opPrivRes.results[0]?.status).toBe('error');
    expect(opPrivRes.results[1]?.status).toBe('created');
  });
});

describe('Stage 6-2: Concurrent Batch Testing & Cross-Merchant Isolation', () => {
  it('runs bounded concurrency=4 probes against mock HTTP upstream and enforces strict cross-merchant isolation', async () => {
    const env = setupEnv();
    const mchA = await env.createTestUserWithMerchant('merchant_a', {
      merchantName: '商家 A',
      lockDepositCny: 100,
    });
    const mchB = await env.createTestUserWithMerchant('merchant_b', {
      merchantName: '商家 B',
      lockDepositCny: 100,
    });

    let activeCount = 0;
    let maxObservedConcurrency = 0;
    const hitPaths: string[] = [];

    const mockUpstream = await startServer(async (req, res) => {
      activeCount += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
      hitPaths.push(`${req.method} ${req.url}`);
      await new Promise((r) => setTimeout(r, 35));
      activeCount -= 1;

      if (req.url?.startsWith('/ok/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }));
        return;
      }
      if (req.url === '/fallback/v1/models') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (req.url === '/fallback/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
        return;
      }
      res.writeHead(502);
      res.end('upstream failed');
    });

    const aChannels = Array.from({ length: 6 }, (_, i) =>
      env.repo.createChannel({
        name: `A-OK-${i + 1}`,
        providerPreset: 'custom',
        baseUrl: `${mockUpstream.origin}/ok`,
        protocols: ['openai-chat'],
        ownerMerchantId: mchA.merchant!.id,
      }),
    );
    const aFallback = env.repo.createChannel({
      name: 'A-Fallback',
      providerPreset: 'custom',
      baseUrl: `${mockUpstream.origin}/fallback`,
      protocols: ['openai-chat'],
      ownerMerchantId: mchA.merchant!.id,
    });
    const aFail = env.repo.createChannel({
      name: 'A-Fail',
      providerPreset: 'custom',
      baseUrl: `${mockUpstream.origin}/err`,
      protocols: ['openai-chat'],
      ownerMerchantId: mchA.merchant!.id,
    });
    const bSecret = env.repo.createChannel({
      name: 'B-Secret-Channel',
      providerPreset: 'custom',
      baseUrl: `${mockUpstream.origin}/ok/secret-b`,
      protocols: ['openai-chat'],
      ownerMerchantId: mchB.merchant!.id,
    });

    const ids = [...aChannels.map((c) => c.id), aFallback.id, aFail.id, bSecret.id, aChannels[0]!.id];

    // Merchant A calls HTTP route /api/merchant/channels/batch-test
    const resp = await env.app.request('http://127.0.0.1/api/merchant/channels/batch-test', {
      method: 'POST',
      headers: {
        cookie: mchA.cookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ channelIds: ids, concurrency: 4 }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      ok: boolean;
      summary: { total: number; passed: number; failed: number };
      results: Array<{
        channelId: string;
        name: string;
        status: string;
        ok: boolean;
        statusCode: number | null;
        error?: string;
      }>;
    };

    expect(body.ok).toBe(true);
    // Deduplicated: 6 ok + 1 fallback + 1 fail + 1 secret-b = 9
    expect(body.summary).toEqual({ total: 9, passed: 7, failed: 2 });
    expect(maxObservedConcurrency).toBeGreaterThan(1);
    expect(maxObservedConcurrency).toBeLessThanOrEqual(4);

    // Merchant B's channel MUST NOT be probed and returns not_found
    const bRes = body.results.find((r) => r.channelId === bSecret.id)!;
    expect(bRes.status).toBe('not_found');
    expect(bRes.ok).toBe(false);
    expect(bRes.name).toBe('');
    expect(bRes.error).toBe('渠道不存在或无权访问');
    expect(hitPaths.some((p) => p.includes('secret-b'))).toBe(false);

    // Unauthenticated returns 401; non-operator calling operator route returns 403
    const unauth = await env.app.request('http://127.0.0.1/api/merchant/channels/batch-test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channelIds: [aChannels[0]!.id] }),
    });
    expect(unauth.status).toBe(401);

    const forbidden = await env.app.request('http://127.0.0.1/api/channels/batch-test', {
      method: 'POST',
      headers: { cookie: mchA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ channelIds: [bSecret.id] }),
    });
    expect(forbidden.status).toBe(403);

    // Direct call with custom probeFn checks error sanitization for merchant callers
    const probed = await executeBatchChannelTests({
      repo: env.repo,
      actor: { mode: 'merchant', merchantId: mchA.merchant!.id, ownerUserId: mchA.user.id },
      channelIds: [bSecret.id],
      probeFn: async () => {
        throw new Error('should never invoke probeFn for unowned channel');
      },
    });
    expect(probed.results[0]?.status).toBe('not_found');
  });
});

describe('Stage 6-3: Merchant & Operator Reconciliation Export (CSV BOM, Formula Guard, Multi-Hop, Zero-Sum)', () => {
  it('neutralizes CSV formula injection while keeping plain negative numbers numeric', () => {
    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('@SUM(A1:A10)')).toBe("'@SUM(A1:A10)");
    expect(escapeCsvCell('+cmd|"/C calc"!A0')).toBe(`"'+cmd|""/C calc""!A0"`);
    expect(escapeCsvCell('-1+1')).toBe("'-1+1");
    expect(escapeCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(escapeCsvCell('  =HYPERLINK("x")')).toBe(`"'  =HYPERLINK(""x"")"`);
    expect(escapeCsvCell('-1.250000')).toBe('-1.250000');
    expect(escapeCsvCell(-2.5)).toBe('-2.5');

    const csv = toCsvWithBom(['备注', '金额'], [['=1+1', '-1.250000']]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain("'=1+1,-1.250000");
  });

  it('produces exact multi-hop + complaint reversal + settlement statements and CSV exports with masked buyers', async () => {
    const env = setupEnv();
    const op = await env.createTestUserWithMerchant('op_admin', { role: 'operator' });
    const buyer = await env.createTestUserWithMerchant('alice_secret_buyer', {
      initialBalanceCny: 500,
    });
    const mchRoot = await env.createTestUserWithMerchant('root_owner', {
      merchantName: '源头算力商',
      lockDepositCny: 100,
    });
    const mchReseller = await env.createTestUserWithMerchant('reseller_owner', {
      merchantName: '转卖渠道商',
      lockDepositCny: 80,
    });

    const { record: buyerKey, plaintextKey } = env.repo.createApiKey({
      name: 'Alice Secret Key',
      ownerUserId: buyer.user.id,
      memberId: buyer.wallet.id,
    });

    const chRoot = env.repo.createChannel({
      name: 'Root-Ch',
      providerPreset: 'custom',
      baseUrl: 'https://root.example.com',
      protocols: ['openai-chat'],
      ownerMerchantId: mchRoot.merchant!.id,
    });
    const chResale = env.repo.createChannel({
      name: 'Resale-Ch',
      providerPreset: 'custom',
      baseUrl: '',
      protocols: ['openai-chat'],
      ownerMerchantId: mchReseller.merchant!.id,
      upstreamChannelId: chRoot.id,
    });

    const now = Date.now();
    const req1 = 'req_multihop_1';
    const req2 = 'req_complaint_2';

    const insertReqLog = (id: string, createdAt: number) => {
      env.db.raw
        .prepare(
          `INSERT INTO request_logs (
            id, created_at, api_key_id, channel_id, served_channel_id, underlying_merchant_id,
            billing_hops_json, client_protocol, upstream_protocol, request_model, upstream_model,
            status_code, outcome, duration_ms, input_tokens, output_tokens, cost_cny
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'openai-chat', 'openai-chat', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 200, 'success', 200, 1000, 500, 3.0)`,
        )
        .run(
          id,
          createdAt,
          buyerKey.id,
          chResale.id,
          chRoot.id,
          mchRoot.merchant!.id,
          JSON.stringify([
            { hop: 0, channelId: chResale.id, merchantId: mchReseller.merchant!.id, grossCny: 1.0, costCny: 2.0, merchantEarningCny: 0.9, platformCommissionCny: 0.1 },
            { hop: 1, channelId: chRoot.id, merchantId: mchRoot.merchant!.id, grossCny: 2.0, costCny: 0, merchantEarningCny: 1.8, platformCommissionCny: 0.2 },
          ]),
        );
    };

    insertReqLog(req1, now - 3600_000);
    insertReqLog(req2, now - 1800_000);

    // Req 1: buyer -3.00 -> Reseller +0.90 (+0.10 comm), Root +1.80 (+0.20 comm) => exact zero-sum
    const req1Entries = env.ledger.insertEntries(
      [
        { requestId: req1, accountType: 'wallet', accountId: buyer.wallet.id, kind: 'usage_charge', amountCny: -3.0, hop: 0, note: '=1+1' },
        { requestId: req1, accountType: 'merchant_pending', accountId: mchReseller.merchant!.id, kind: 'merchant_earning', amountCny: 0.9, merchantId: mchReseller.merchant!.id, hop: 0, note: '@SUM(A1:A9)' },
        { requestId: req1, accountType: 'platform', accountId: 'platform', kind: 'platform_commission', amountCny: 0.1, merchantId: mchReseller.merchant!.id, hop: 0, note: 'hop0 comm' },
        { requestId: req1, accountType: 'merchant_pending', accountId: mchRoot.merchant!.id, kind: 'merchant_earning', amountCny: 1.8, merchantId: mchRoot.merchant!.id, hop: 1, note: '=1+1' },
        { requestId: req1, accountType: 'platform', accountId: 'platform', kind: 'platform_commission', amountCny: 0.2, merchantId: mchRoot.merchant!.id, hop: 1, note: 'hop1 comm' },
      ],
      { now: now - 3600_000 },
    );

    // Add settlement holds for Req 1 (Root pending, Reseller frozen)
    const rootEarnEntry = req1Entries.find((e) => e.merchantId === mchRoot.merchant!.id && e.kind === 'merchant_earning')!;
    const resellerEarnEntry = req1Entries.find((e) => e.merchantId === mchReseller.merchant!.id && e.kind === 'merchant_earning')!;
    env.db.raw
      .prepare(
        `INSERT INTO settlement_holds (id, ledger_entry_id, request_id, merchant_id, hop, amount_cny, status, created_at, matures_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('hold_root_1', rootEarnEntry.id, req1, mchRoot.merchant!.id, 1, 1.8, 'pending', now - 3600_000, now + 7 * 86_400_000);
    env.db.raw
      .prepare(
        `INSERT INTO settlement_holds (id, ledger_entry_id, request_id, merchant_id, hop, amount_cny, status, created_at, matures_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('hold_reseller_1', resellerEarnEntry.id, req1, mchReseller.merchant!.id, 0, 0.9, 'frozen', now - 3600_000, now + 7 * 86_400_000);

    // Req 2: buyer -2.00 -> Root +1.80 (+0.20 comm), then reversed by complaint + 3.00 deposit slash (exact zero-sum)
    env.ledger.insertEntries(
      [
        { requestId: req2, accountType: 'wallet', accountId: buyer.wallet.id, kind: 'usage_charge', amountCny: -2.0, hop: 0, note: 'req2' },
        { requestId: req2, accountType: 'merchant_pending', accountId: mchRoot.merchant!.id, kind: 'merchant_earning', amountCny: 1.8, merchantId: mchRoot.merchant!.id, hop: 1, note: 'req2 earn' },
        { requestId: req2, accountType: 'platform', accountId: 'platform', kind: 'platform_commission', amountCny: 0.2, merchantId: mchRoot.merchant!.id, hop: 1, note: 'req2 comm' },
        { requestId: req2, accountType: 'wallet', accountId: buyer.wallet.id, kind: 'complaint_refund', amountCny: 2.0, hop: 0, note: 'refund' },
        { requestId: req2, accountType: 'merchant_pending', accountId: mchRoot.merchant!.id, kind: 'complaint_reversal', amountCny: -1.8, merchantId: mchRoot.merchant!.id, hop: 1, note: 'reversal' },
        { requestId: req2, accountType: 'platform', accountId: 'platform', kind: 'complaint_commission_reversal', amountCny: -0.2, merchantId: mchRoot.merchant!.id, hop: 1, note: 'comm rev' },
        { requestId: req2, accountType: 'merchant_deposit', accountId: mchRoot.merchant!.id, kind: 'deposit_slash', amountCny: -3.0, merchantId: mchRoot.merchant!.id, hop: 1, note: 'slash' },
        { requestId: req2, accountType: 'wallet', accountId: buyer.wallet.id, kind: 'fraud_compensation', amountCny: 3.0, hop: 1, note: 'comp' },
      ],
      { now: now - 1800_000 },
    );

    // Add a T+7 settlement pair for Root (0.50 settled to wallet)
    env.ledger.insertEntries(
      [
        { accountType: 'merchant_pending', accountId: mchRoot.merchant!.id, kind: 'pending_settle', amountCny: -0.5, merchantId: mchRoot.merchant!.id, hop: 0, note: 'settled out' },
        { accountType: 'wallet', accountId: mchRoot.wallet.id, kind: 'pending_settle', amountCny: 0.5, merchantId: mchRoot.merchant!.id, hop: 0, note: 'settled in' },
      ],
      { now: now - 600_000 },
    );

    // Verify Merchant Root statement
    const rootStmt = buildMerchantReconciliationStatement({
      db: env.db,
      merchantId: mchRoot.merchant!.id,
      days: 30,
      now,
    });
    expect(rootStmt.summary).toMatchObject({
      grossEarningCny: 3.6,
      complaintReversalCny: 1.8,
      netEarningCny: 1.8,
      platformCommissionCny: 0.2,
      settledToWalletCny: 0.5,
      pendingHoldCny: 1.8,
      frozenHoldCny: 0,
      depositBalanceCny: 100,
      depositSlashedCny: 3.0,
      requestCount: 2,
    });
    expect(rootStmt.byChannel[0]?.channelId).toBe(chRoot.id);
    expect(rootStmt.byDay.length).toBeGreaterThanOrEqual(1);

    // Verify maskedBuyer NEVER leaks raw username, user_id, or apiKey
    const rootJson = JSON.stringify(rootStmt);
    expect(rootJson).not.toContain('alice_secret_buyer');
    expect(rootJson).not.toContain(buyer.user.id);
    expect(rootJson).not.toContain(plaintextKey);
    const req1Row = rootStmt.entries.find((e) => e.id === rootEarnEntry.id)!;
    expect(req1Row.maskedBuyer).toBe('al***er');
    expect(req1Row.holdStatus).toBe('pending');
    expect(req1Row.deliverAtIso).toBeTruthy();

    // Verify Merchant CSV via HTTP route
    const mchCsvRes = await env.app.request(
      'http://127.0.0.1/api/merchant/reconciliation/export?format=csv&days=30',
      { headers: { cookie: mchRoot.cookie } },
    );
    expect(mchCsvRes.status).toBe(200);
    expect(mchCsvRes.headers.get('content-type')).toContain('text/csv; charset=utf-8');
    expect(mchCsvRes.headers.get('content-disposition')).toMatch(
      /^attachment; filename="flash-studio-merchant-reconciliation-\d{8}\.csv"$/,
    );
    const mchCsvBuf = Buffer.from(await mchCsvRes.arrayBuffer());
    expect([mchCsvBuf[0], mchCsvBuf[1], mchCsvBuf[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const mchCsvText = mchCsvBuf.toString('utf8');
    expect(mchCsvText.startsWith('\uFEFF')).toBe(true);
    expect(mchCsvText).toContain("'=1+1");
    expect(mchCsvText).toContain('-1.800000');
    expect(mchCsvText).not.toContain("'-1.800000");
    expect(mchCsvText).not.toContain('alice_secret_buyer');

    // Verify Operator statement & zero-sum delta === 0
    const opStmt = buildOperatorReconciliationStatement({ db: env.db, days: 30, now });
    expect(opStmt.summary.ledgerZeroSumDeltaCny).toBe(0);
    expect(opStmt.summary.totalUserChargesCny).toBe(3.0);
    expect(opStmt.summary.totalMerchantNetEarningsCny).toBe(2.7);
    expect(opStmt.summary.totalPlatformCommissionCny).toBe(0.3);
    expect(opStmt.summary.totalFraudSlashesCny).toBe(3.0);
    expect(opStmt.byMerchant.length).toBe(2);

    // Operator HTTP CSV route
    const opCsvRes = await env.app.request(
      `http://127.0.0.1/api/reconciliation/export?format=csv&days=30&merchantId=${mchReseller.merchant!.id}`,
      { headers: { cookie: op.cookie } },
    );
    expect(opCsvRes.status).toBe(200);
    expect(opCsvRes.headers.get('content-type')).toContain('text/csv; charset=utf-8');
    expect(opCsvRes.headers.get('content-disposition')).toMatch(
      /^attachment; filename="flash-studio-reconciliation-\d{8}\.csv"$/,
    );
    const opCsvBuf = Buffer.from(await opCsvRes.arrayBuffer());
    expect([opCsvBuf[0], opCsvBuf[1], opCsvBuf[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const opCsv = opCsvBuf.toString('utf8');
    expect(opCsv.startsWith('\uFEFF')).toBe(true);
    expect(opCsv).toContain("'@SUM(A1:A9)");
    expect(formatMerchantReconciliationCsv(rootStmt).startsWith('\uFEFF')).toBe(true);
    expect(formatOperatorReconciliationCsv(opStmt).startsWith('\uFEFF')).toBe(true);

    // Verify JSON reconciliation routes too
    const mchJsonRes = await env.app.request(
      'http://127.0.0.1/api/merchant/reconciliation/export?format=json&days=30',
      { headers: { cookie: mchRoot.cookie } },
    );
    expect(mchJsonRes.status).toBe(200);
    const mchJsonBody = (await mchJsonRes.json()) as { summary: { netEarningCny: number } };
    expect(mchJsonBody.summary.netEarningCny).toBe(1.8);

    const opJsonRes = await env.app.request(
      'http://127.0.0.1/api/reconciliation/export?format=json&days=30',
      { headers: { cookie: op.cookie } },
    );
    expect(opJsonRes.status).toBe(200);
    const opJsonBody = (await opJsonRes.json()) as { summary: { ledgerZeroSumDeltaCny: number } };
    expect(opJsonBody.summary.ledgerZeroSumDeltaCny).toBe(0);

    // Verify batch-import HTTP routes (operator + merchant + 400 cap)
    const opImportRes = await env.app.request('http://127.0.0.1/api/channels/batch-import', {
      method: 'POST',
      headers: { cookie: op.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        format: 'lines',
        rawText: 'HTTP-Op-1 | https://op-http.example.com | sk-op1',
      }),
    });
    expect(opImportRes.status).toBe(200);
    const opImportBody = (await opImportRes.json()) as { ok: boolean; summary: { created: number } };
    expect(opImportBody.ok).toBe(true);
    expect(opImportBody.summary.created).toBe(1);

    const mchImportRes = await env.app.request('http://127.0.0.1/api/merchant/channels/batch-import', {
      method: 'POST',
      headers: { cookie: mchRoot.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        format: 'lines',
        rawText: 'https://mch-http.example.com | sk-m1',
        defaults: { namePrefix: '商家快导' },
      }),
    });
    expect(mchImportRes.status).toBe(200);
    const mchImportBody = (await mchImportRes.json()) as {
      ok: boolean;
      results: Array<{ name: string; status: string }>;
    };
    expect(mchImportBody.ok).toBe(true);
    expect(mchImportBody.results[0]).toMatchObject({ name: '商家快导 #1', status: 'created' });

    const capRes = await env.app.request('http://127.0.0.1/api/channels/batch-import', {
      method: 'POST',
      headers: { cookie: op.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        format: 'json',
        items: Array.from({ length: 51 }, (_, i) => ({ name: `X${i}`, baseUrl: 'https://x.example.com' })),
      }),
    });
    expect(capRes.status).toBe(400);
    const capBody = (await capRes.json()) as { error: string };
    expect(capBody.error).toBe('batch_limit_exceeded');
  });
});

describe('Stage 6-4: Marketplace Webhook Alerts & Deduplication', () => {
  it('fires all 4 marketplace alerts with structured details and deduplicates by deterministic dedupeKey', async () => {
    const env = setupEnv();
    const received: Array<Record<string, unknown>> = [];

    const webhookServer = await startServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    const currentSettings = env.db.getSystemSettings();
    env.db.updateSystemSettings({
      webhook: {
        ...currentSettings.webhook,
        enabled: true,
        provider: 'generic',
        url: `${webhookServer.origin}/hook`,
        minIntervalSec: 60,
        events: {
          ...currentSettings.webhook.events,
          quotaGuard: true,
          channelQuarantined: true,
        },
      },
    });

    const t0 = 1_800_000_000_000;
    const svc = new MarketplaceAlertService(env.notifier);

    // 1. Merchant application pending (fires once, deduplicated on second call)
    expect(
      notifyMerchantApplicationPending(
        env.notifier,
        {
          id: 'mapp_1001',
          userId: 'usr_1',
          applicantUsername: 'new_vendor',
          proposedName: '星辰算力',
          plannedSourceTypes: ['official_payg', 'self_hosted'],
        },
        t0,
      ),
    ).toBe(true);
    expect(
      svc.merchantApplicationPending(
        { id: 'mapp_1001', userId: 'usr_1', proposedName: '星辰算力' },
        t0 + 5_000,
      ),
    ).toBe(false);

    // 2. Deposit shortfall
    expect(
      notifyMerchantDepositShortfall(
        env.notifier,
        {
          merchantId: 'mch_01',
          merchantName: '低押金商',
          depositBalanceCny: 20,
          requiredDepositCny: 50,
          pausedChannelCount: 2,
        },
        t0,
      ),
    ).toBe(true);
    expect(
      svc.merchantDepositShortfall(
        { merchantId: 'mch_01', depositBalanceCny: 20, requiredDepositCny: 50 },
        t0 + 10_000,
      ),
    ).toBe(false);

    // 3. Channel inflation paused
    expect(
      notifyChannelInflationPaused(
        env.notifier,
        {
          channelId: 'ch_bad_1',
          channelName: '虚报节点',
          merchantId: 'mch_01',
          strikeCount: 5,
          driftPct: 48.2,
        },
        t0,
      ),
    ).toBe(true);
    expect(
      svc.channelInflationPaused({ channelId: 'ch_bad_1' }, t0 + 10_000),
    ).toBe(false);

    // 4. Merchant suspended cascade (fires at t0, deduplicated at t0+10s, re-fires at t0+65s)
    expect(
      notifyMerchantSuspendedCascade(
        env.notifier,
        {
          merchantId: 'mch_02',
          merchantName: '违规商家',
          disabledChannelCount: 3,
          affectedResaleCount: 2,
          reason: '多次虚报 Token',
        },
        t0,
      ),
    ).toBe(true);
    expect(
      svc.merchantSuspendedCascade({ merchantId: 'mch_02' }, t0 + 10_000),
    ).toBe(false);
    expect(
      svc.merchantSuspendedCascade({ merchantId: 'mch_02' }, t0 + 65_000),
    ).toBe(true);

    // Wait briefly for fire-and-forget webhook HTTP deliveries to settle
    await new Promise((r) => setTimeout(r, 150));

    expect(received).toHaveLength(5);
    const events = received.map((r) => ({
      event: r.event,
      title: r.title,
      kind: (r.details as Record<string, unknown>)?.kind,
    }));
    expect(events).toEqual([
      { event: 'channel_risk_warning', title: '新商家入驻申请待审核', kind: 'merchant_application_pending' },
      { event: 'quota_guard', title: '商家保证金不足预警', kind: 'merchant_deposit_shortfall' },
      { event: 'channel_quarantined', title: '渠道 Token 虚报自动暂停', kind: 'channel_inflation_paused' },
      { event: 'channel_risk_warning', title: '商家停用级联熔断通知', kind: 'merchant_suspended_cascade' },
      { event: 'channel_risk_warning', title: '商家停用级联熔断通知', kind: 'merchant_suspended_cascade' },
    ]);
  });
});

describe('Stage 6-5: Hydrogen Security, DoS, Tenant Isolation & Contract Alignment', () => {
  it('enforces Friends-Alpha merchantOnboarding=closed freeze, suspended merchant blocks, 413 payload limit & DoS bounds', async () => {
    const env = setupEnv();
    const mch = await env.createTestUserWithMerchant('frozen_mch', {
      merchantName: '内测商家',
      lockDepositCny: 100,
    });
    const op = await env.createTestUserWithMerchant('op_guard', { role: 'operator' });

    const ownedCh = env.repo.createChannel({
      name: 'Owned-Ch',
      providerPreset: 'custom',
      baseUrl: 'https://owned.example.com',
      protocols: ['openai-chat'],
      ownerMerchantId: mch.merchant!.id,
    });

    // 1. Friends-Alpha freeze flag: featureFlags.merchantSelfService = false blocks all /api/merchant/* Stage 6 endpoints with 403 feature_disabled
    env.db.updateSystemSettings({
      featureFlags: { ...env.db.getSystemSettings().featureFlags, merchantSelfService: false },
    });
    const frozenRes = await env.app.request('http://127.0.0.1/api/merchant/channels/batch-import', {
      method: 'POST',
      headers: { cookie: mch.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'lines', rawText: 'https://ok.example.com | sk-1' }),
    });
    expect(frozenRes.status).toBe(403);
    expect(((await frozenRes.json()) as { error: string }).error).toBe('feature_disabled');

    const frozenExportRes = await env.app.request('http://127.0.0.1/api/merchant/reconciliation/export?format=json', {
      headers: { cookie: mch.cookie },
    });
    expect(frozenExportRes.status).toBe(403);
    expect(((await frozenExportRes.json()) as { error: string }).error).toBe('feature_disabled');

    env.db.updateSystemSettings({
      featureFlags: { ...env.db.getSystemSettings().featureFlags, merchantSelfService: true },
    });

    // 2. Suspended merchant blocked on both batch-import and batch-test (403)
    env.identity.updateMerchant(mch.merchant!.id, { status: 'suspended' });
    const suspImport = await env.app.request('http://127.0.0.1/api/merchant/channels/batch-import', {
      method: 'POST',
      headers: { cookie: mch.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'lines', rawText: 'https://ok.example.com | sk-1' }),
    });
    expect(suspImport.status).toBe(403);
    expect(((await suspImport.json()) as { error: string }).error).toBe('merchant_suspended');

    const suspTest = await env.app.request('http://127.0.0.1/api/merchant/channels/batch-test', {
      method: 'POST',
      headers: { cookie: mch.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ channelIds: [ownedCh.id] }),
    });
    expect(suspTest.status).toBe(403);
    expect(((await suspTest.json()) as { error: string }).error).toBe('merchant_suspended');

    // 3. Oversized HTTP payload (> 512 KB) returns 413 payload_too_large
    const hugeBody = JSON.stringify({ format: 'lines', rawText: 'a'.repeat(550 * 1024) });
    const hugeRes = await env.app.request('http://127.0.0.1/api/channels/batch-import', {
      method: 'POST',
      headers: { cookie: op.cookie, 'content-type': 'application/json' },
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(413);
    expect(((await hugeRes.json()) as { error: string }).error).toBe('payload_too_large');

    // 4. Direct parser rejects >256KB text and >500 physical lines cleanly
    expect(() =>
      parseBatchChannelInput({ format: 'csv', rawText: `name,baseUrl\n${'x'.repeat(270_000)}` }),
    ).toThrow(BatchParseError);
    expect(() =>
      parseBatchChannelInput({ format: 'lines', rawText: '\n'.repeat(1005) }),
    ).toThrow(BatchParseError);

    // 5. Operator with allowPrivateTarget=false blocks private IP in absolute endpointOverrides & malformed maps
    const opOverrideRes = await executeBatchChannelImport({
      db: env.db,
      repo: env.repo,
      actor: { mode: 'operator' },
      items: [
        {
          name: 'Evil Abs Override',
          baseUrl: 'https://public.example.com',
          allowPrivateTarget: false,
          endpointOverrides: { 'openai-chat': 'http://127.0.0.1:8080/v1/chat/completions' },
        },
        {
          name: 'Bad Map Shape',
          baseUrl: 'https://public2.example.com',
          extraHeaders: 'not-an-object' as unknown as Record<string, string>,
        },
      ],
    });
    expect(opOverrideRes.ok).toBe(false);
    expect(opOverrideRes.summary.failed).toBe(2);
  });

  it('sanitizes error details for merchants, blocks foreign channel leakage & aligns reconciliation JSON keys', async () => {
    const env = setupEnv();
    const mchA = await env.createTestUserWithMerchant('iso_mch_a', {
      merchantName: '商家甲',
      lockDepositCny: 100,
    });
    const mchB = await env.createTestUserWithMerchant('iso_mch_b', {
      merchantName: '商家乙',
      lockDepositCny: 100,
    });

    // Sanitization checks: IPv4, IPv6, localhost, .internal redacted; timestamps & HTTP status untouched
    expect(sanitizeErrorForMerchant('connect ECONNREFUSED 10.20.30.40:8080')).toBe(
      'connect ECONNREFUSED [redacted-host]',
    );
    expect(sanitizeErrorForMerchant('connect ECONNREFUSED [::1]:11434')).toBe(
      'connect ECONNREFUSED [redacted-host]',
    );
    expect(sanitizeErrorForMerchant('getaddrinfo ENOTFOUND llm.internal:8000')).toBe(
      'getaddrinfo ENOTFOUND [redacted-host]',
    );
    expect(sanitizeErrorForMerchant('上游返回 HTTP 502 at 12:30:45')).toBe(
      '上游返回 HTTP 502 at 12:30:45',
    );

    const chA = env.repo.createChannel({
      name: 'Secret-Channel-A',
      providerPreset: 'custom',
      baseUrl: 'https://a.example.com',
      protocols: ['openai-chat'],
      ownerMerchantId: mchA.merchant!.id,
    });
    const chB = env.repo.createChannel({
      name: 'Owned-Channel-B',
      providerPreset: 'custom',
      baseUrl: 'https://b.example.com',
      protocols: ['openai-chat'],
      ownerMerchantId: mchB.merchant!.id,
    });

    // Probe error sanitization via custom probeFn
    const testRes = await executeBatchChannelTests({
      repo: env.repo,
      actor: { mode: 'merchant', merchantId: mchB.merchant!.id, ownerUserId: mchB.user.id },
      channelIds: [chB.id],
      probeFn: async () => ({
        ok: false,
        statusCode: null,
        latencyMs: 12,
        message: 'dial tcp 192.168.1.99:443: i/o timeout',
      }),
    });
    expect(testRes.results[0]?.status).toBe('failed');
    expect(testRes.results[0]?.message).toBe('dial tcp [redacted-host]: i/o timeout');

    // Foreign channel fallback protection in merchant reconciliation + requestCount contract alignment
    const now = Date.now();
    const reqId = 'req_foreign_guard';
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, served_channel_id, underlying_merchant_id,
          billing_hops_json, client_protocol, upstream_protocol, request_model, upstream_model,
          status_code, outcome, duration_ms, input_tokens, output_tokens, cost_cny
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'openai-chat', 'openai-chat', 'm', 'm', 200, 'success', 100, 10, 10, 1.0)`,
      )
      .run(reqId, now - 1000, chA.id, chA.id, mchA.merchant!.id, '[]');

    env.ledger.insertEntries(
      [
        { requestId: reqId, accountType: 'wallet', accountId: 'w_dummy', kind: 'usage_charge', amountCny: -1.0, hop: 0, note: ' =CMD()' },
        { requestId: reqId, accountType: 'merchant_pending', accountId: mchB.merchant!.id, kind: 'merchant_earning', amountCny: 0.9, merchantId: mchB.merchant!.id, hop: 0, note: '\n=HYPERLINK("x")' },
        { requestId: reqId, accountType: 'platform', accountId: 'platform', kind: 'platform_commission', amountCny: 0.1, merchantId: mchB.merchant!.id, hop: 0, note: 'comm' },
      ],
      { now: now - 1000 },
    );

    const stmtB = buildMerchantReconciliationStatement({ db: env.db, merchantId: mchB.merchant!.id, days: 30, now });
    expect(JSON.stringify(stmtB)).not.toContain('Secret-Channel-A');
    expect(JSON.stringify(stmtB)).not.toContain(chA.id);
    expect(stmtB.byChannel[0]?.requestCount).toBe(1);
    expect(stmtB.byDay[0]?.requestCount).toBe(1);

    const csvB = formatMerchantReconciliationCsv(stmtB);
    expect(csvB).toContain(`"'=HYPERLINK(""x"")"`);
    expect(escapeCsvCell('\n=HYPERLINK("x")')).toBe(`"'\n=HYPERLINK(""x"")"`);
    expect(escapeCsvCell(' =CMD()')).toBe("' =CMD()");
    expect(escapeCsvCell('-1.250000')).toBe('-1.250000');
  });
});
