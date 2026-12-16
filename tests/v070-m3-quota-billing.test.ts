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
import { AlertNotifier } from '../server/core/notifier.js';
import {
  UNLIMITED_HARD_LIMIT_USD,
  buildKeyQuotaReport,
  buildOpenAiSubscriptionResponse,
  buildOpenAiUsageResponse,
  type KeyQuotaReport,
  type OpenAiBillingSubscriptionResponse,
  type OpenAiBillingUsageResponse,
} from '../server/core/quota-billing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  UsagePoller,
  fetchOpenAiBillingUsage,
} from '../server/core/usage-poller.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v070-m3-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, baseUrl: __regMockOrigin(`http://127.0.0.1:${port}`) };
}

async function startHonoHttpServer(
  app: ReturnType<typeof createApp>,
): Promise<{ server: http.Server; baseUrl: string }> {
  return startMockServer(async (req, res) => {
    const host = req.headers.host || '127.0.0.1';
    const url = `http://${host}${req.url || '/'}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else if (v !== undefined) {
        headers.set(k, v);
      }
    }
    const resp = await app.fetch(new Request(url, { method: req.method, headers }));
    res.statusCode = resp.status;
    resp.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    const buf = Buffer.from(await resp.arrayBuffer());
    res.end(buf);
  });
}

function setupApp(envAdminPassword?: string) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    envAdminPassword,
  });
  const db = new FlashDatabase(config.dbPath);
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const notifier = new AlertNotifier(db);
  const usagePoller = new UsagePoller(repo, runtime, notifier, db);
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    notifier,
    usagePoller,
    startedAt: Date.now(),
  });
  return { config, db, repo, runtime, notifier, usagePoller, app };
}

afterEach(async () => {
  __clearMockOrigins();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.7.0 M3: downstream quota & billing loop (Scheme 1)', () => {
  it('follows all 6 Scheme 1 billing priority levels accurately', () => {
    const { db, repo, runtime } = setupApp();
    // Rate = 7.2 CNY/USD
    db.updateSystemSettings({
      relayQuota: {
        usdToCnyRate: 7.2,
        publicQuotaPageEnabled: true,
        exposeUpstreamPoolByDefault: true,
      },
    });
    const settings = db.getSystemSettings();

    // Create upstream channels in default group
    const chUsd = repo.createChannel({
      name: 'Relay USD',
      providerPreset: 'openai-relay',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-secret-relay-key',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      channelGroup: 'default',
    });
    const chDs = repo.createChannel({
      name: 'DeepSeek Official',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-secret-ds-key',
      upstreamModel: 'deepseek-chat',
      protocols: ['openai-chat'],
      channelGroup: 'default',
    });

    // Relay USD: remaining 74.5, used 25.5 -> total 100
    runtime.setChannelQuota(chUsd.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: 100,
        used: 25.5,
        remaining: 74.5,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: '',
    });
    // DeepSeek CNY-only: remaining 72 CNY = $10 USD, used null -> 0
    runtime.setChannelQuota(chDs.id, {
      source: 'deepseek-balance',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'CNY',
        total: null,
        used: null,
        remaining: 72,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: '',
    });

    // Member with both total & daily limits
    const member = repo.createMember({
      name: 'Team Alpha',
      totalCostLimitCny: 720, // $100
      dailyCostLimitCny: 144, // $20
    });
    repo.adjustMemberUsage(member.id, { setUsedCostCny: 144 }); // $20 used

    // 1. Level 1: key_total wins over member_total, key_daily, member_daily, upstream_pool
    const k1 = repo.createApiKey({
      name: 'k1-key-total',
      memberId: member.id,
      totalCostLimitCny: 72, // $10
      dailyCostSoftLimitCny: 36, // $5
      exposeUpstreamQuota: true,
    });
    repo.adjustApiKeyUsage(k1.record.id, { setUsedCostCny: 14.4 }); // $2 used
    const r1 = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(k1.record.id)!,
      member: repo.getMemberById(member.id)!,
      repo,
      runtime,
      settings,
    });
    expect(r1.billingMode).toBe('key_total');
    expect(r1.effectiveUsd.hardLimitUsd).toBe(10);
    expect(r1.effectiveUsd.usedUsd).toBe(2);
    expect(r1.effectiveUsd.remainingUsd).toBe(8);
    expect(r1.effectiveUsd.unlimited).toBe(false);
    expect(r1.limits.remainingTotalCostCny).toBe(57.6);
    expect(r1.limits.memberRemainingTotalCostCny).toBe(576);

    // 2. Level 2: member_total wins when key has no total limit (even if key has daily limit)
    const k2 = repo.createApiKey({
      name: 'k2-member-total',
      memberId: member.id,
      dailyCostSoftLimitCny: 36,
      exposeUpstreamQuota: true,
    });
    const r2 = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(k2.record.id)!,
      member: repo.getMemberById(member.id)!,
      repo,
      runtime,
      settings,
    });
    expect(r2.billingMode).toBe('member_total');
    expect(r2.effectiveUsd.hardLimitUsd).toBe(100);
    expect(r2.effectiveUsd.usedUsd).toBe(20);
    expect(r2.effectiveUsd.remainingUsd).toBe(80);
    expect(r2.effectiveUsd.unlimited).toBe(false);

    // 3. Level 3: key_daily wins over member_daily when neither key nor member has total limit
    const memberDailyOnly = repo.createMember({
      name: 'Team Beta',
      dailyCostLimitCny: 144, // $20/day
    });
    const k3 = repo.createApiKey({
      name: 'k3-key-daily',
      memberId: memberDailyOnly.id,
      dailyCostSoftLimitCny: 36, // $5/day
      exposeUpstreamQuota: true,
    });
    repo.insertRequestLog({
      apiKeyId: k3.record.id,
      channelId: chUsd.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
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
      costCny: 7.2, // $1 today
    });
    const r3 = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(k3.record.id)!,
      member: repo.getMemberById(memberDailyOnly.id)!,
      repo,
      runtime,
      settings,
    });
    expect(r3.billingMode).toBe('key_daily');
    expect(r3.effectiveUsd.hardLimitUsd).toBe(5);
    expect(r3.effectiveUsd.usedUsd).toBe(1);
    expect(r3.effectiveUsd.remainingUsd).toBe(4);
    expect(r3.usage.todayRequests).toBe(1);
    expect(r3.usage.todayTokens).toBe(1500);
    expect(r3.usage.todayCostCny).toBe(7.2);

    // 4. Level 4: member_daily wins when key has no total or daily limit
    const k4 = repo.createApiKey({
      name: 'k4-member-daily',
      memberId: memberDailyOnly.id,
      exposeUpstreamQuota: true,
    });
    const r4 = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(k4.record.id)!,
      member: repo.getMemberById(memberDailyOnly.id)!,
      repo,
      runtime,
      settings,
    });
    expect(r4.billingMode).toBe('member_daily');
    expect(r4.effectiveUsd.hardLimitUsd).toBe(20);
    expect(r4.effectiveUsd.usedUsd).toBe(1); // from k3 under same member today
    expect(r4.effectiveUsd.remainingUsd).toBe(19);

    // 5a. Level 5: upstream_pool (finite mixed USD + DeepSeek CNY)
    const k5 = repo.createApiKey({
      name: 'k5-upstream-pool',
      exposeUpstreamQuota: true,
    });
    const r5 = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(k5.record.id)!,
      member: null,
      repo,
      runtime,
      settings,
    });
    expect(r5.billingMode).toBe('upstream_pool');
    // chUsd: remaining 74.5, used 25.5; chDs: remaining 10, used 0
    // => used = 25.5, remaining = 84.5, total = 110
    expect(r5.effectiveUsd.usedUsd).toBe(25.5);
    expect(r5.effectiveUsd.remainingUsd).toBe(84.5);
    expect(r5.effectiveUsd.hardLimitUsd).toBe(110);
    expect(r5.effectiveUsd.hardLimitUsd - r5.effectiveUsd.usedUsd).toBe(
      r5.effectiveUsd.remainingUsd,
    );
    expect(r5.effectiveUsd.unlimited).toBe(false);
    expect(r5.upstreamPool.exposed).toBe(true);
    expect(r5.upstreamPool.summary?.knownCount).toBe(2);
    expect(r5.upstreamPool.summary?.finiteCount).toBe(2);
    expect(r5.upstreamPool.summary?.remainingCny).toBe(608.4);

    // 5b. Level 5: upstream_pool with ONLY unlimited channels
    const chUnlim = repo.createChannel({
      name: 'Unlimited Pool',
      providerPreset: 'openai-relay',
      baseUrl: 'https://unlim.example.com/v1',
      apiKey: 'sk-unlim',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      channelGroup: 'vip-unlim',
    });
    runtime.setChannelQuota(chUnlim.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: null,
        used: 12.34,
        remaining: null,
        unlimited: true,
      },
      fetchedAt: Date.now(),
      error: '',
    });
    const k5u = repo.createApiKey({
      name: 'k5-unlim-pool',
      allowedGroups: ['vip-unlim'],
      exposeUpstreamQuota: true,
    });
    const r5u = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(k5u.record.id)!,
      member: null,
      repo,
      runtime,
      settings,
    });
    expect(r5u.billingMode).toBe('upstream_pool');
    expect(r5u.effectiveUsd.unlimited).toBe(true);
    expect(r5u.effectiveUsd.hardLimitUsd).toBe(UNLIMITED_HARD_LIMIT_USD);
    expect(r5u.effectiveUsd.usedUsd).toBe(0);
    expect(r5u.effectiveUsd.remainingUsd).toBeNull();
    expect(r5u.upstreamPool.summary?.unlimitedCount).toBe(1);
    expect(r5u.upstreamPool.summary?.finiteCount).toBe(0);

    // 6. Level 6: unlimited fallback (when exposeUpstreamQuota is false OR no known balances)
    const k6Hidden = repo.createApiKey({
      name: 'k6-hidden-pool',
      exposeUpstreamQuota: false,
    });
    repo.adjustApiKeyUsage(k6Hidden.record.id, { setUsedCostCny: 3.6 }); // $0.50
    const r6 = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(k6Hidden.record.id)!,
      member: null,
      repo,
      runtime,
      settings,
    });
    expect(r6.billingMode).toBe('unlimited');
    expect(r6.effectiveUsd.unlimited).toBe(true);
    expect(r6.effectiveUsd.hardLimitUsd).toBe(UNLIMITED_HARD_LIMIT_USD);
    expect(r6.effectiveUsd.usedUsd).toBe(0.5);
    expect(r6.effectiveUsd.remainingUsd).toBeNull();
    expect(r6.upstreamPool.exposed).toBe(false);
    expect(r6.upstreamPool.summary).toBeNull();
    expect(r6.upstreamPool.channels).toEqual([]);

    const k6EmptyGroup = repo.createApiKey({
      name: 'k6-empty-group',
      allowedGroups: ['no-such-group'],
      exposeUpstreamQuota: true,
    });
    const r6Empty = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(k6EmptyGroup.record.id)!,
      member: null,
      repo,
      runtime,
      settings,
    });
    expect(r6Empty.billingMode).toBe('unlimited');
    expect(r6Empty.effectiveUsd.unlimited).toBe(true);
  });

  it('strictly desensitizes /v1/quota and filters channels by group and model whitelist', async () => {
    const { app, repo, runtime } = setupApp();

    const secretKeyA = 'sk-super-secret-upstream-key-alpha-9999';
    const secretUrlA = 'https://private-relay-secret.internal/v1';
    const secretHeaderVal = 'x-internal-token-xyz-777';

    // Channel A: group=prod, passthrough '*'
    const chA = repo.createChannel({
      name: 'Prod Relay',
      providerPreset: 'openai-relay',
      providerLabel: '中转站 A',
      baseUrl: secretUrlA,
      apiKey: secretKeyA,
      extraHeaders: { 'x-secret': secretHeaderVal },
      upstreamModel: '*',
      protocols: ['openai-chat'],
      channelGroup: 'prod',
    });
    // Channel B: group=prod, dedicated to claude-* only (should be filtered out for gpt-* key)
    const chB = repo.createChannel({
      name: 'Prod Claude Only',
      providerPreset: 'custom',
      providerLabel: 'Claude 专线',
      baseUrl: 'https://claude-only.internal/v1',
      apiKey: 'sk-claude-secret',
      upstreamModel: 'claude-sonnet-4',
      modelPatterns: ['claude-*'],
      protocols: ['anthropic'],
      channelGroup: 'prod',
    });
    // Channel C: group=private (should be excluded by group filter)
    const chC = repo.createChannel({
      name: 'Private Monthly',
      providerPreset: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'sk-private-monthly',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      channelGroup: 'private',
    });
    // Channel D: group=prod, disabled (should be excluded)
    repo.createChannel({
      name: 'Disabled Channel',
      providerPreset: 'openai-relay',
      baseUrl: 'https://disabled.internal/v1',
      apiKey: 'sk-disabled',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      channelGroup: 'prod',
      enabled: false,
    });

    runtime.setChannelQuota(chA.id, {
      source: 'openai-billing',
      rolling: { status: 'ok', percent: 42, resetsAt: null },
      weekly: { status: 'ok', percent: 18, resetsAt: null },
      monthly: null,
      balance: {
        currency: 'USD',
        total: 50,
        used: 10,
        remaining: 40,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: 'raw-secret-upstream-error-leak-check',
    });
    runtime.setChannelQuota(chB.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: 200,
        used: 0,
        remaining: 200,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: '',
    });
    runtime.setChannelQuota(chC.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: 999,
        used: 0,
        remaining: 999,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: '',
    });
    runtime.markFailure(chA.id, {
      statusCode: 502,
      error: 'secret-cooldown-upstream-error',
    });

    const created = repo.createApiKey({
      name: 'gpt-prod-key',
      allowedGroups: ['prod'],
      allowedModels: ['gpt-*'],
      exposeUpstreamQuota: true,
    });

    const resp = await app.request('/v1/quota', {
      headers: { Authorization: `Bearer ${created.plaintextKey}` },
    });
    expect(resp.status).toBe(200);
    const rawText = await resp.text();

    // Strict desensitization: none of the sensitive values may appear anywhere
    expect(rawText).not.toContain(secretKeyA);
    expect(rawText).not.toContain('sk-super');
    expect(rawText).not.toContain(secretUrlA);
    expect(rawText).not.toContain('private-relay-secret');
    expect(rawText).not.toContain(secretHeaderVal);
    expect(rawText).not.toContain('raw-secret-upstream-error-leak-check');
    expect(rawText).not.toContain('secret-cooldown-upstream-error');
    expect(rawText).not.toContain('apiKeyMasked');
    expect(rawText).not.toContain('baseUrl');
    expect(rawText).not.toContain('extraHeaders');

    const report = JSON.parse(rawText) as KeyQuotaReport;
    expect(report.billingMode).toBe('upstream_pool');
    // Only chA passes group='prod' + allowedModels=['gpt-*'] (passthrough keeps chA, excludes chB/chC/disabled)
    expect(report.upstreamPool.channels).toHaveLength(1);
    const chView = report.upstreamPool.channels[0]!;
    expect(chView.id).toBe(chA.id);
    expect(chView.name).toBe('Prod Relay');
    expect(chView.providerLabel).toBe('中转站 A');
    expect(chView.channelGroup).toBe('prod');
    expect(chView.status).toBe('cooldown');
    expect(chView.rollingPercent).toBe(42);
    expect(chView.weeklyPercent).toBe(18);
    expect(chView.monthlyPercent).toBeNull();
    expect(report.upstreamPool.summary?.remainingUsd).toBe(40);
    expect(report.upstreamPool.summary?.totalUsd).toBe(50);

    // Ensure no unexpected keys on DesensitizedUpstreamChannelQuota
    expect(Object.keys(chView).sort()).toEqual([
      'balance',
      'channelGroup',
      'fetchedAt',
      'id',
      'monthlyPercent',
      'name',
      'providerLabel',
      'rollingPercent',
      'status',
      'tier',
      'weeklyPercent',
    ]);
  });

  it('serves /v1/dashboard/billing/* and top-level /dashboard/billing/* aliases with identical auth & payload', async () => {
    // Enable admin password to verify billing endpoints bypass admin cookie/CSRF middleware
    const { app, repo } = setupApp('super-admin-password');
    const expiresAt = Date.now() + 3600 * 1000;
    const key = repo.createApiKey({
      name: 'billing-key',
      totalCostLimitCny: 72, // $10
      expiresAt,
    });
    repo.adjustApiKeyUsage(key.record.id, { setUsedCostCny: 18 }); // $2.50 -> 250 cents

    // Both /v1/dashboard/billing/* and /dashboard/billing/* work with Bearer and x-api-key
    const subV1 = await app.request('/v1/dashboard/billing/subscription', {
      headers: { Authorization: `Bearer ${key.plaintextKey}` },
    });
    const subAlias = await app.request('/dashboard/billing/subscription', {
      headers: { 'x-api-key': key.plaintextKey },
    });
    expect(subV1.status).toBe(200);
    expect(subAlias.status).toBe(200);

    const subJson1 = (await subV1.json()) as OpenAiBillingSubscriptionResponse;
    const subJson2 = (await subAlias.json()) as OpenAiBillingSubscriptionResponse;
    expect(subJson1).toEqual(subJson2);
    expect(subJson1.object).toBe('billing_subscription');
    expect(subJson1.has_payment_method).toBe(true);
    expect(subJson1.canceled).toBe(false);
    expect(subJson1.canceled_at).toBeNull();
    expect(subJson1.delinquent).toBeNull();
    expect(subJson1.access_until).toBe(Math.floor(expiresAt / 1000));
    expect(subJson1.hard_limit_usd).toBe(10);
    expect(subJson1.system_hard_limit_usd).toBe(10);
    expect(subJson1.soft_limit_usd).toBe(10);
    expect(subJson1.unlimited_quota).toBe(false);
    expect(subJson1.flash_studio).toEqual({
      mode: 'key_total',
      currency: 'USD',
      usd_to_cny_rate: 7.2,
    });

    const usageV1 = await app.request(
      '/v1/dashboard/billing/usage?start_date=2026-01-01&end_date=2026-12-31',
      { headers: { Authorization: `Bearer ${key.plaintextKey}` } },
    );
    const usageAlias = await app.request('/dashboard/billing/usage', {
      headers: { 'x-api-key': key.plaintextKey },
    });
    expect(usageV1.status).toBe(200);
    expect(usageAlias.status).toBe(200);
    const usageJson1 = (await usageV1.json()) as OpenAiBillingUsageResponse;
    const usageJson2 = (await usageAlias.json()) as OpenAiBillingUsageResponse;
    expect(usageJson1).toEqual(usageJson2);
    expect(usageJson1.object).toBe('list');
    expect(usageJson1.total_usage).toBe(250); // $2.50 in US cents
    expect(usageJson1.daily_costs).toEqual([]);
    expect(usageJson1.flash_studio).toEqual({
      mode: 'key_total',
      used_usd: 2.5,
      used_cny: 18,
    });

    // Missing / invalid key -> 401 on both paths
    const badAlias = await app.request('/dashboard/billing/subscription');
    expect(badAlias.status).toBe(401);

    // Expired key -> 401 on top-level alias too
    const expiredKey = repo.createApiKey({
      name: 'expired-key',
      expiresAt: Date.now() - 10_000,
    });
    const expRes = await app.request('/dashboard/billing/subscription', {
      headers: { Authorization: `Bearer ${expiredKey.plaintextKey}` },
    });
    expect(expRes.status).toBe(401);

    // Disabled member -> 403 on top-level alias too
    const disabledMember = repo.createMember({
      name: 'Disabled Team',
      enabled: false,
    });
    const memberKey = repo.createApiKey({
      name: 'disabled-member-key',
      memberId: disabledMember.id,
    });
    const memRes = await app.request('/dashboard/billing/usage', {
      headers: { Authorization: `Bearer ${memberKey.plaintextKey}` },
    });
    expect(memRes.status).toBe(403);
  });

  it('throttles /v1/quota?refresh=1 to 30s per channel and respects exposeUpstreamQuota', async () => {
    let subHits = 0;
    let usageHits = 0;
    let otherGroupHits = 0;

    const upstream = await startMockServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/group-a/v1/dashboard/billing/subscription')) {
        subHits += 1;
        res.end(
          JSON.stringify({
            hard_limit_usd: 60,
            unlimited_quota: false,
          }),
        );
        return;
      }
      if (req.url?.startsWith('/group-a/v1/dashboard/billing/usage')) {
        usageHits += 1;
        res.end(JSON.stringify({ total_usage: 1500 })); // $15 used -> $45 remaining
        return;
      }
      if (req.url?.startsWith('/group-b/')) {
        otherGroupHits += 1;
        res.end(JSON.stringify({ hard_limit_usd: 99, total_usage: 0 }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    const { app, repo } = setupApp();
    repo.createChannel({
      name: 'Group A Relay',
      providerPreset: 'openai-relay',
      baseUrl: `${upstream.baseUrl}/group-a/v1`,
      apiKey: 'sk-a',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      channelGroup: 'group-a',
      quotaProbeType: 'openai-billing',
    });
    repo.createChannel({
      name: 'Group B Relay',
      providerPreset: 'openai-relay',
      baseUrl: `${upstream.baseUrl}/group-b/v1`,
      apiKey: 'sk-b',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      channelGroup: 'group-b',
      quotaProbeType: 'openai-billing',
    });

    // Key with exposeUpstreamQuota = false must NOT trigger any upstream fetch
    const hiddenKey = repo.createApiKey({
      name: 'hidden-key',
      allowedGroups: ['group-a'],
      exposeUpstreamQuota: false,
    });
    const rHidden = await app.request('/v1/quota?refresh=1', {
      headers: { Authorization: `Bearer ${hiddenKey.plaintextKey}` },
    });
    expect(rHidden.status).toBe(200);
    expect(subHits).toBe(0);
    expect(usageHits).toBe(0);

    // Key with exposeUpstreamQuota = true triggers refresh for group-a only
    const openKey = repo.createApiKey({
      name: 'open-key',
      allowedGroups: ['group-a'],
      exposeUpstreamQuota: true,
    });
    const r1 = await app.request('/v1/quota?refresh=1', {
      headers: { Authorization: `Bearer ${openKey.plaintextKey}` },
    });
    expect(r1.status).toBe(200);
    const data1 = (await r1.json()) as KeyQuotaReport;
    expect(subHits).toBe(1);
    expect(usageHits).toBe(1);
    expect(otherGroupHits).toBe(0);
    expect(data1.billingMode).toBe('upstream_pool');
    expect(data1.effectiveUsd.hardLimitUsd).toBe(60);
    expect(data1.effectiveUsd.usedUsd).toBe(15);
    expect(data1.effectiveUsd.remainingUsd).toBe(45);

    // Second immediate ?refresh=1 is throttled by the 30s window
    const r2 = await app.request('/v1/quota?refresh=1', {
      headers: { Authorization: `Bearer ${openKey.plaintextKey}` },
    });
    expect(r2.status).toBe(200);
    expect(subHits).toBe(1);
    expect(usageHits).toBe(1);
  });

  it('supports Flash Studio cascade self-check via fetchOpenAiBillingUsage', async () => {
    const { app, repo } = setupApp();
    const childKey = repo.createApiKey({
      name: 'cascade-downstream-key',
      totalCostLimitCny: 360, // $50
    });
    repo.adjustApiKeyUsage(childKey.record.id, { setUsedCostCny: 90 }); // $12.50 used -> $37.50 remaining

    const live = await startHonoHttpServer(app);

    // Probe with /v1 baseUrl (like standard OpenAI relay config)
    const snapV1 = await fetchOpenAiBillingUsage({
      id: 'ch_cascade_1',
      providerPreset: 'openai-relay',
      baseUrl: `${live.baseUrl}/v1`,
      apiKey: childKey.plaintextKey,
      authType: 'bearer',
      authHeaderName: '',
      extraHeaders: {},
    });
    expect(snapV1.error).toBe('');
    expect(snapV1.balance).toEqual({
      currency: 'USD',
      total: 50,
      used: 12.5,
      remaining: 37.5,
      unlimited: false,
    });

    // Also verify buildOpenAiSubscriptionResponse / buildOpenAiUsageResponse match
    const snapDirect = await fetchOpenAiBillingUsage({
      id: 'ch_cascade_2',
      providerPreset: 'openai-relay',
      baseUrl: live.baseUrl,
      apiKey: childKey.plaintextKey,
      authType: 'bearer',
      authHeaderName: '',
      extraHeaders: {},
    });
    expect(snapDirect.error).toBe('');
    expect(snapDirect.balance).toEqual({
      currency: 'USD',
      total: 50,
      used: 12.5,
      remaining: 37.5,
      unlimited: false,
    });
  });

  it('exposes publicQuotaPageEnabled on GET /api/auth/status and /api/auth/me', async () => {
    const { app, db } = setupApp('admin-secret');

    const s1 = await app.request('/api/auth/status');
    expect(s1.status).toBe(200);
    const j1 = (await s1.json()) as {
      authenticated: boolean;
      passwordConfigured: boolean;
      publicQuotaPageEnabled: boolean;
    };
    expect(j1.passwordConfigured).toBe(true);
    expect(j1.publicQuotaPageEnabled).toBe(true);

    const me1 = await app.request('/api/auth/me');
    expect(me1.status).toBe(200);
    const meJson = (await me1.json()) as { publicQuotaPageEnabled: boolean };
    expect(meJson.publicQuotaPageEnabled).toBe(true);

    // Disable public quota page via settings
    db.updateSystemSettings({
      relayQuota: {
        usdToCnyRate: 7.2,
        publicQuotaPageEnabled: false,
        exposeUpstreamPoolByDefault: true,
      },
    });

    const s2 = await app.request('/api/auth/status');
    expect(s2.status).toBe(200);
    const j2 = (await s2.json()) as { publicQuotaPageEnabled: boolean };
    expect(j2.publicQuotaPageEnabled).toBe(false);
  });

  it('formats OpenAI subscription access_until as 0 when expiresAt is null', () => {
    const { db, repo, runtime } = setupApp();
    const key = repo.createApiKey({
      name: 'no-expiry-key',
      totalCostLimitCny: 72,
    });
    const report = buildKeyQuotaReport({
      apiKey: key.record,
      member: null,
      repo,
      runtime,
      settings: db.getSystemSettings(),
    });
    const sub = buildOpenAiSubscriptionResponse(report);
    const usage = buildOpenAiUsageResponse(report);
    expect(sub.access_until).toBe(0);
    expect(sub.hard_limit_usd).toBe(10);
    expect(usage.total_usage).toBe(0);
  });
});
