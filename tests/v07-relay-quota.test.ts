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
import {
  buildKeyQuotaReport,
  type KeyQuotaReport,
  type OpenAiBillingSubscriptionResponse,
  type OpenAiBillingUsageResponse,
} from '../server/core/quota-billing.js';
import {
  buildRoutePlan,
  collectExposedModelsFromEntries,
} from '../server/core/router.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  UsagePoller,
  fetchDeepSeekBalance,
  fetchOpenAiBillingUsage,
  parseStrictFiniteNumber,
} from '../server/core/usage-poller.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v07-reg-'): string {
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

async function readJsonBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function setupGateway(opts?: { webDistDir?: string }) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    ...(opts?.webDistDir ? { webDistDir: opts.webDistDir } : {}),
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const usagePoller = new UsagePoller(repo, runtime, undefined, db);
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    usagePoller,
    startedAt: Date.now(),
  });
  return { config, db, repo, runtime, usagePoller, app };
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

describe('v0.7.0 Relay & Quota Review Regressions', () => {
  it('P0-1: enforces totalCostLimitCny = 0 across circuit-breaker, /v1/quota, billing APIs, and blocks negative deduct on unlimited wallets', async () => {
    let upstreamHits = 0;
    const upstream = await startMockServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ok',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'hi' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const { app, repo, runtime } = setupGateway();
    const ch = repo.createChannel({
      name: 'Relay Pool',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-up',
      upstreamModel: '*',
      protocols: ['openai-chat'],
    });
    runtime.setChannelQuota(ch.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: 100,
        used: 10,
        remaining: 90,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: '',
    });

    // 1. Key with totalCostLimitCny deducted to 0 immediately trips 429 & stays in key_total mode
    const createdKeyRes = await app.request('/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Zeroed Key',
        totalCostLimitCny: 10,
        enforceTotalCostLimit: true,
        exposeUpstreamQuota: true,
      }),
    });
    expect(createdKeyRes.status).toBe(201);
    const createdKeyJson = (await createdKeyRes.json()) as {
      key: { id: string; totalCostLimitCny: number };
      plaintextKey: string;
    };

    const deductRes = await app.request(
      `/api/keys/${createdKeyJson.key.id}/adjust-usage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addTotalLimitCny: -10 }),
      },
    );
    expect(deductRes.status).toBe(200);
    const deductedKey = (await deductRes.json()) as {
      key: { totalCostLimitCny: number };
    };
    expect(deductedKey.key.totalCostLimitCny).toBe(0);

    // Chat request blocked with 429 immediately without calling upstream
    const chatBlocked = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${createdKeyJson.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(chatBlocked.status).toBe(429);
    expect(upstreamHits).toBe(0);

    // /v1/quota & /v1/dashboard/billing/subscription report key_total with $0 remaining (not falling through to upstream_pool)
    const quotaRes = await app.request('/v1/quota', {
      headers: { Authorization: `Bearer ${createdKeyJson.plaintextKey}` },
    });
    expect(quotaRes.status).toBe(200);
    const quota = (await quotaRes.json()) as KeyQuotaReport;
    expect(quota.billingMode).toBe('key_total');
    expect(quota.limits.totalCostLimitCny).toBe(0);
    expect(quota.limits.remainingTotalCostCny).toBe(0);
    expect(quota.effectiveUsd.hardLimitUsd).toBe(0);
    expect(quota.effectiveUsd.remainingUsd).toBe(0);
    expect(quota.effectiveUsd.unlimited).toBe(false);

    const subRes = await app.request('/v1/dashboard/billing/subscription', {
      headers: { Authorization: `Bearer ${createdKeyJson.plaintextKey}` },
    });
    expect(subRes.status).toBe(200);
    const sub = (await subRes.json()) as OpenAiBillingSubscriptionResponse;
    expect(sub.hard_limit_usd).toBe(0);
    expect(sub.unlimited_quota).toBe(false);
    expect(sub.flash_studio.mode).toBe('key_total');

    // 2. Direct creation with totalCostLimitCny: 0 is allowed for both member & key
    const zeroMemberRes = await app.request('/api/members', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Zero Wallet Team',
        totalCostLimitCny: 0,
        enforceTotalCostLimit: true,
      }),
    });
    expect(zeroMemberRes.status).toBe(201);
    const zeroMember = (
      (await zeroMemberRes.json()) as {
        member: { id: string; totalCostLimitCny: number };
      }
    ).member;
    expect(zeroMember.totalCostLimitCny).toBe(0);

    const memberKey = repo.createApiKey({
      name: 'Member Zero Key',
      memberId: zeroMember.id,
      exposeUpstreamQuota: true,
    });
    const memberBlocked = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${memberKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'blocked' }],
      }),
    });
    expect(memberBlocked.status).toBe(429);
    expect(upstreamHits).toBe(0);

    const memberQuotaRes = await app.request('/v1/quota', {
      headers: { Authorization: `Bearer ${memberKey.plaintextKey}` },
    });
    const memberQuota = (await memberQuotaRes.json()) as KeyQuotaReport;
    expect(memberQuota.billingMode).toBe('member_total');
    expect(memberQuota.limits.memberTotalCostLimitCny).toBe(0);
    expect(memberQuota.limits.memberRemainingTotalCostCny).toBe(0);
    expect(memberQuota.effectiveUsd.hardLimitUsd).toBe(0);
    expect(memberQuota.effectiveUsd.remainingUsd).toBe(0);

    // 3. Negative deduction on unlimited (null) key & member returns 400 and preserves null
    const unlimitedKey = repo.createApiKey({ name: 'Unlimited Key' });
    const badKeyDeduct = await app.request(
      `/api/keys/${unlimitedKey.record.id}/adjust-usage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addTotalLimitCny: -5 }),
      },
    );
    expect(badKeyDeduct.status).toBe(400);
    expect(await badKeyDeduct.text()).toContain('未设置总额度上限时无法执行扣减');
    expect(repo.getApiKeyById(unlimitedKey.record.id)!.totalCostLimitCny).toBeNull();

    const unlimitedMember = repo.createMember({ name: 'Unlimited Team' });
    const badMemDeduct = await app.request(
      `/api/members/${unlimitedMember.id}/adjust-usage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addTotalLimitCny: -20 }),
      },
    );
    expect(badMemDeduct.status).toBe(400);
    expect(await badMemDeduct.text()).toContain('未设置总额度上限时无法执行扣减');
    expect(repo.getMemberById(unlimitedMember.id)!.totalCostLimitCny).toBeNull();

    // Positive top-up on unlimited wallet still initializes limit cleanly
    const goodTopUp = await app.request(
      `/api/members/${unlimitedMember.id}/adjust-usage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addTotalLimitCny: 25 }),
      },
    );
    expect(goodTopUp.status).toBe(200);
    expect(repo.getMemberById(unlimitedMember.id)!.totalCostLimitCny).toBe(25);
  });

  it('P1-1: rejects null/empty/boolean numeric values in balance probes instead of coercing to 0', async () => {
    expect(parseStrictFiniteNumber(null)).toBeNull();
    expect(parseStrictFiniteNumber(undefined)).toBeNull();
    expect(parseStrictFiniteNumber('')).toBeNull();
    expect(parseStrictFiniteNumber('   ')).toBeNull();
    expect(parseStrictFiniteNumber(false)).toBeNull();
    expect(parseStrictFiniteNumber(true)).toBeNull();
    expect(parseStrictFiniteNumber(Number.NaN)).toBeNull();
    expect(parseStrictFiniteNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseStrictFiniteNumber(0)).toBe(0);
    expect(parseStrictFiniteNumber('0')).toBe(0);
    expect(parseStrictFiniteNumber(' 12.34 ')).toBe(12.34);

    const malformedServer = await startMockServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/ds/user/balance') {
        res.end(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              { currency: 'CNY', total_balance: '' },
              { currency: 'USD', total_balance: null },
            ],
          }),
        );
        return;
      }
      if (req.url === '/null-sub/v1/dashboard/billing/subscription') {
        res.end(
          JSON.stringify({
            hard_limit_usd: null,
            system_hard_limit_usd: '',
            unlimited_quota: false,
          }),
        );
        return;
      }
      if (req.url === '/null-usage/v1/dashboard/billing/subscription') {
        res.end(
          JSON.stringify({
            hard_limit_usd: 20,
            unlimited_quota: false,
          }),
        );
        return;
      }
      if (req.url?.startsWith('/null-usage/v1/dashboard/billing/usage')) {
        res.end(JSON.stringify({ total_usage: '' }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    const dsSnap = await fetchDeepSeekBalance({
      id: 'ch_ds',
      providerPreset: 'deepseek-official',
      baseUrl: `${malformedServer.baseUrl}/ds`,
      apiKey: 'sk-ds',
      authType: 'bearer',
      authHeaderName: '',
      extraHeaders: {},
    });
    expect(dsSnap.balance).toBeNull();
    expect(dsSnap.error).not.toBe('');

    const nullSubSnap = await fetchOpenAiBillingUsage({
      id: 'ch_sub',
      providerPreset: 'openai-relay',
      baseUrl: `${malformedServer.baseUrl}/null-sub/v1`,
      apiKey: 'sk-sub',
      authType: 'bearer',
      authHeaderName: '',
      extraHeaders: {},
    });
    expect(nullSubSnap.balance).toBeNull();
    expect(nullSubSnap.error).toContain('hard_limit_usd');

    const nullUsageSnap = await fetchOpenAiBillingUsage({
      id: 'ch_usage',
      providerPreset: 'openai-relay',
      baseUrl: `${malformedServer.baseUrl}/null-usage/v1`,
      apiKey: 'sk-usage',
      authType: 'bearer',
      authHeaderName: '',
      extraHeaders: {},
    });
    expect(nullUsageSnap.balance).toBeNull();
    expect(nullUsageSnap.error).toContain('total_usage');
  });

  it('P1-2: activates lowBalanceGuardCny = 0 to avoid depleted channels at runtime', () => {
    const { db, repo, runtime } = setupGateway();
    const depleted = repo.createChannel({
      name: 'Depleted T1',
      providerPreset: 'openai-relay',
      baseUrl: 'https://depleted.example.com/v1',
      apiKey: 'sk-1',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      tier: 1,
      lowBalanceGuardCny: 0,
    });
    const backup = repo.createChannel({
      name: 'Backup T2',
      providerPreset: 'openai-relay',
      baseUrl: 'https://backup.example.com/v1',
      apiKey: 'sk-2',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      tier: 2,
      lowBalanceGuardCny: 0,
    });

    runtime.setChannelQuota(depleted.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: 10,
        used: 10,
        remaining: 0,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: '',
    });
    runtime.setChannelQuota(backup.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: 10,
        used: 2,
        remaining: 8,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: '',
    });

    const evalDepleted = runtime.evaluateQuotaGuard(
      depleted.id,
      null,
      Date.now(),
      0,
      7.2,
    );
    expect(evalDepleted.guarded).toBe(true);
    expect(evalDepleted.triggerWindow).toBe('balance');

    const evalBackup = runtime.evaluateQuotaGuard(
      backup.id,
      null,
      Date.now(),
      0,
      7.2,
    );
    expect(evalBackup.guarded).toBe(false);

    const plan = buildRoutePlan({
      channels: [depleted, backup],
      clientProtocol: 'openai-chat',
      runtime,
      fingerprint: 'fp-zero-guard',
      requestModel: 'gpt-4o-mini',
      settings: db.getSystemSettings(),
    });
    expect(plan.candidates.map((c) => c.channel.id)).toEqual([backup.id]);
    expect(plan.quotaGuardedCount).toBe(1);
  });

  it('P1-3 & P1-4: clears stale quota on channel edit/merge-import and preserves fetchedAt when refresh errors', async () => {
    let failProbe = false;
    const probeServer = await startMockServer((req, res) => {
      if (failProbe) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream_down' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/user/balance') {
        res.end(
          JSON.stringify({
            is_available: true,
            balance_infos: [{ currency: 'CNY', total_balance: '88.50' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    const { app, repo, runtime, usagePoller } = setupGateway();
    const ch = repo.createChannel({
      name: 'DeepSeek Mutable',
      providerPreset: 'deepseek-official',
      baseUrl: probeServer.baseUrl,
      apiKey: 'sk-ds-ok',
      upstreamModel: 'deepseek-chat',
      protocols: ['openai-chat'],
      quotaProbeType: 'deepseek-balance',
    });

    // 1. P1-4: successful fetch records fetchedAt, subsequent error preserves both balance & original fetchedAt
    const first = await usagePoller.refreshChannel(ch, { manual: true });
    expect(first?.error).toBe('');
    expect(first?.balance?.remaining).toBe(88.5);
    const originalFetchedAt = first!.fetchedAt;

    await new Promise((r) => setTimeout(r, 15));
    failProbe = true;
    const second = await usagePoller.refreshChannel(ch, { manual: true });
    expect(second?.error).toContain('HTTP 500');
    expect(second?.balance?.remaining).toBe(88.5);
    expect(second?.fetchedAt).toBe(originalFetchedAt);

    // 2. P1-3 (PATCH baseUrl): clears stale memory snapshot immediately
    const patchUrlRes = await app.request(`/api/channels/${ch.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `${probeServer.baseUrl}/v2`,
      }),
    });
    expect(patchUrlRes.status).toBe(200);
    expect(runtime.getChannelQuota(ch.id)).toBeNull();

    // Re-seed quota and disable probe via PATCH -> clears again
    runtime.setChannelQuota(ch.id, first!);
    const patchNoneRes = await app.request(`/api/channels/${ch.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quotaProbeType: 'none' }),
    });
    expect(patchNoneRes.status).toBe(200);
    expect(runtime.getChannelQuota(ch.id)).toBeNull();

    // 3. P1-3 (POST /api/settings/import merge): changing baseUrl / probeType clears stale quota
    runtime.setChannelQuota(ch.id, first!);
    const importRes = await app.request('/api/settings/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        dryRun: false,
        bundle: {
          schemaVersion: 2,
          channels: [
            {
              name: 'DeepSeek Mutable',
              providerPreset: 'deepseek-official',
              baseUrl: `${probeServer.baseUrl}/v3`,
              apiKey: '',
              authType: 'bearer',
              upstreamModel: 'deepseek-chat',
              protocols: ['openai-chat'],
              quotaProbeType: 'none',
            },
          ],
        },
      }),
    });
    expect(importRes.status).toBe(200);
    expect(runtime.getChannelQuota(ch.id)).toBeNull();
  });

  it('P1-5: selects smart test model for passthrough (*) channels (explicit > modelMap > modelPatterns > fallback)', async () => {
    const probedModels: string[] = [];
    const upstream = await startMockServer(async (req, res) => {
      const body = await readJsonBody(req);
      probedModels.push(String(body.model ?? ''));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'probe-ok',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const { app, repo } = setupGateway();

    // Case 1: passthrough with modelMap
    const chMapped = repo.createChannel({
      name: 'Passthrough Mapped',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-1',
      upstreamModel: '*',
      modelMap: { 'claude-3-7-sonnet': 'claude-sonnet-4-20250514' },
      modelPatterns: ['gpt-4o-mini'],
      protocols: ['openai-chat'],
    });
    const res1 = await app.request(`/api/channels/${chMapped.id}/test`, {
      method: 'POST',
    });
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as { ok: boolean; model: string };
    expect(json1.ok).toBe(true);
    expect(json1.model).toBe('claude-sonnet-4-20250514');

    // Case 2: passthrough without modelMap, concrete pattern after wildcard
    const chPattern = repo.createChannel({
      name: 'Passthrough Pattern',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-2',
      upstreamModel: '*',
      modelPatterns: ['claude-*', 'gpt-4o-mini'],
      protocols: ['openai-chat'],
    });
    const res2 = await app.request(`/api/channels/${chPattern.id}/test`, {
      method: 'POST',
    });
    expect(res2.status).toBe(200);
    const json2 = (await res2.json()) as { ok: boolean; model: string };
    expect(json2.ok).toBe(true);
    expect(json2.model).toBe('gpt-4o-mini');

    // Case 3: explicit model in JSON body overrides defaults
    const res3 = await app.request(`/api/channels/${chPattern.id}/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'o3-mini' }),
    });
    expect(res3.status).toBe(200);
    const json3 = (await res3.json()) as { ok: boolean; model: string };
    expect(json3.ok).toBe(true);
    expect(json3.model).toBe('o3-mini');

    expect(probedModels).toEqual([
      'claude-sonnet-4-20250514',
      'gpt-4o-mini',
      'o3-mini',
    ]);
  });

  it('P1-6: invalidates today cost caches for key and member immediately when priceMultiplier changes', () => {
    const { db, repo } = setupGateway();
    const member = repo.createMember({ name: 'Multiplier Team' });
    const { record: key } = repo.createApiKey({
      name: 'Multiplier Key',
      memberId: member.id,
      priceMultiplier: 1.0,
    });

    // Insert a legacy-style row with cost_cny = 0 so resolveLoggedRowCost dynamically applies key.price_multiplier
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
          translated, request_model, upstream_model, stream, status_code, outcome,
          attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, cost_cny, error_summary, attempt_trace_json
        ) VALUES ('req_mult_1', ?, ?, NULL, 'openai-chat', 'openai-chat', 0, 'deepseek-v4.1-flash',
          'deepseek-v4.1-flash', 0, 200, 'success', 1, 0, 100, 200, 1000000, 0, 0, 0, 0, '', '[]')`,
      )
      .run(now, key.id);

    // Warm both caches at multiplier 1.0
    const beforeKeyCost = repo.getApiKeyTodayEstimatedCost(
      key.id,
      now,
    ).estimatedCostCny;
    const beforeMemCost = repo.getMemberTodayEstimatedCost(
      member.id,
      now,
    ).estimatedCostCny;
    expect(beforeKeyCost).toBeGreaterThan(0);
    expect(beforeMemCost).toBeCloseTo(beforeKeyCost, 4);

    // Update multiplier to 2.0 -> caches must invalidate immediately
    repo.updateApiKey(key.id, { priceMultiplier: 2.0 });

    const afterKeyCost = repo.getApiKeyTodayEstimatedCost(
      key.id,
      now,
    ).estimatedCostCny;
    const afterMemCost = repo.getMemberTodayEstimatedCost(
      member.id,
      now,
    ).estimatedCostCny;
    expect(afterKeyCost).toBeCloseTo(beforeKeyCost * 2, 2);
    expect(afterMemCost).toBeCloseTo(beforeMemCost * 2, 2);
  });

  it('P1-7: excludes pre-upstream gateway blocks (attempts === 0) from permanent used_requests ledger and migration backfill', async () => {
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ok-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
      );
    });

    const { app, repo } = setupGateway();
    repo.createChannel({
      name: 'Main Upstream',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-up',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
    });

    const member = repo.createMember({
      name: 'Ledger Guard Team',
      totalCostLimitCny: 100,
    });

    // 1. Expired key -> 401 (attempts === 0)
    const expKey = repo.createApiKey({
      name: 'Expired Key',
      memberId: member.id,
      expiresAt: Date.now() - 10_000,
    });
    const r401 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${expKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'expired' }],
      }),
    });
    expect(r401.status).toBe(401);
    expect(repo.getApiKeyById(expKey.record.id)!.usedRequests).toBe(0);

    // 2. Disallowed model -> 403 (attempts === 0), then allowed model -> 200 (attempts === 1)
    const restrictedKey = repo.createApiKey({
      name: 'Restricted Key',
      memberId: member.id,
      allowedModels: ['deepseek-v4.1-flash'],
    });
    const r403 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${restrictedKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'forbidden' }],
      }),
    });
    expect(r403.status).toBe(403);
    expect(repo.getApiKeyById(restrictedKey.record.id)!.usedRequests).toBe(0);

    // 3. Over total limit -> 429 (attempts === 0)
    const zeroKey = repo.createApiKey({
      name: 'Zero Key',
      memberId: member.id,
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const r429 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${zeroKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'blocked' }],
      }),
    });
    expect(r429.status).toBe(429);
    expect(repo.getApiKeyById(zeroKey.record.id)!.usedRequests).toBe(0);
    expect(repo.getMemberById(member.id)!.usedRequests).toBe(0);

    // 4. Actual upstream call increments usedRequests by 1
    const r200 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${restrictedKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'real call' }],
      }),
    });
    expect(r200.status).toBe(200);
    expect(repo.getApiKeyById(restrictedKey.record.id)!.usedRequests).toBe(1);
    expect(repo.getMemberById(member.id)!.usedRequests).toBe(1);

    // 5. Legacy DB migration backfill also ignores attempts === 0 rows
    const dir = createTempDir('flash-studio-v07-bf-');
    const dbPath = path.join(dir, 'legacy-bf.sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider_preset TEXT NOT NULL DEFAULT 'custom',
        provider_label TEXT NOT NULL DEFAULT '',
        base_url TEXT NOT NULL,
        api_key_enc TEXT NOT NULL DEFAULT '',
        auth_type TEXT NOT NULL DEFAULT 'bearer',
        auth_header_name TEXT NOT NULL DEFAULT '',
        upstream_model TEXT NOT NULL,
        protocols_json TEXT NOT NULL DEFAULT '["openai-chat"]',
        endpoint_overrides_json TEXT NOT NULL DEFAULT '{}',
        extra_headers_json TEXT NOT NULL DEFAULT '{}',
        tier INTEGER NOT NULL DEFAULT 1,
        weight INTEGER NOT NULL DEFAULT 100,
        max_concurrency INTEGER NOT NULL DEFAULT 6,
        enabled INTEGER NOT NULL DEFAULT 1,
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        daily_token_soft_limit INTEGER,
        last_used_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE request_logs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        api_key_id TEXT,
        channel_id TEXT,
        client_protocol TEXT NOT NULL,
        upstream_protocol TEXT NOT NULL DEFAULT '',
        translated INTEGER NOT NULL DEFAULT 0,
        request_model TEXT NOT NULL,
        upstream_model TEXT NOT NULL DEFAULT '',
        stream INTEGER NOT NULL DEFAULT 0,
        status_code INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        sticky_hit INTEGER NOT NULL DEFAULT 0,
        ttft_ms INTEGER,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        error_summary TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    legacy
      .prepare(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, enabled, created_at)
         VALUES ('k_bf', 'Backfill Key', 'h_bf', 'fs-sk-bf', 1, 1700000000000)`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, client_protocol, request_model,
          status_code, outcome, attempts, duration_ms, input_tokens, output_tokens
        ) VALUES
          ('r_pre', 1700000001000, 'k_bf', 'openai-chat', 'deepseek-v4.1-flash', 429, 'error', 0, 2, 0, 0),
          ('r_ok',  1700000002000, 'k_bf', 'openai-chat', 'deepseek-v4.1-flash', 200, 'success', 1, 300, 1000, 500)`,
      )
      .run();
    legacy.close();

    const migratedDb = new FlashDatabase(dbPath);
    openDbs.push(migratedDb);
    const migratedRepo = new FlashRepository(migratedDb, 'secret');
    const migratedKey = migratedRepo.getApiKeyById('k_bf')!;
    expect(migratedKey.usedRequests).toBe(1);
    expect(migratedKey.usedTokens).toBe(1500);
  });

  it('P1-8: hides default publicModelId on /v1/models and /v1/quota when group has only dedicated-model channels', async () => {
    const { app, db, repo } = setupGateway();
    const settings = db.getSystemSettings();

    // Empty channel list still exposes default pool models
    expect(collectExposedModelsFromEntries(settings, [])).toContain(
      settings.publicModelId,
    );

    // Group "claude-vip" only contains dedicated-model channels
    repo.createChannel({
      name: 'Claude Dedicated',
      providerPreset: 'custom',
      baseUrl: 'https://claude.example.com/v1',
      apiKey: 'sk-c',
      upstreamModel: 'claude-sonnet-4',
      modelPatterns: ['claude-*'],
      modelMap: { 'sonnet-fast': 'claude-sonnet-4' },
      channelGroup: 'claude-vip',
      protocols: ['anthropic'],
    });
    // Separate default group channel
    repo.createChannel({
      name: 'Default Flash',
      providerPreset: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'sk-f',
      upstreamModel: 'deepseek-v4.1-flash',
      channelGroup: 'default',
      protocols: ['openai-chat'],
    });

    const vipKey = repo.createApiKey({
      name: 'Claude Group Key',
      allowedGroups: ['claude-vip'],
    });

    const modelsRes = await app.request('/v1/models', {
      headers: { Authorization: `Bearer ${vipKey.plaintextKey}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelIds = (
      (await modelsRes.json()) as { data: Array<{ id: string }> }
    ).data.map((m) => m.id);
    expect(modelIds).toContain('claude-sonnet-4');
    expect(modelIds).toContain('sonnet-fast');
    expect(modelIds).not.toContain(settings.publicModelId);
    expect(modelIds).not.toContain('deepseek-flash');

    const quotaRes = await app.request('/v1/quota', {
      headers: { Authorization: `Bearer ${vipKey.plaintextKey}` },
    });
    expect(quotaRes.status).toBe(200);
    const quota = (await quotaRes.json()) as KeyQuotaReport;
    expect(quota.limits.exposedModels).toContain('claude-sonnet-4');
    expect(quota.limits.exposedModels).toContain('sonnet-fast');
    expect(quota.limits.exposedModels).not.toContain(settings.publicModelId);
  });

  it('P2-1 / P2-2 / P2-5: preserves fractional cent precision in billing usage, reports key usedUsd on all-unlimited pool, and returns 404 JSON on unknown /dashboard/billing/* paths', async () => {
    const fakeDist = createTempDir('flash-studio-v07-dist-');
    fs.writeFileSync(
      path.join(fakeDist, 'index.html'),
      '<!doctype html><html><body>SPA</body></html>',
    );

    const { app, db, repo, runtime } = setupGateway({ webDistDir: fakeDist });

    // P2-1: micro-cost ($0.0012 = 0.00864 CNY at 7.2 rate) retains fractional cents (0.12) without rounding to 0
    const microKey = repo.createApiKey({
      name: 'Micro Usage Key',
      totalCostLimitCny: 7.2, // $1.00
    });
    repo.adjustApiKeyUsage(microKey.record.id, { setUsedCostCny: 0.00864 });

    const usageRes = await app.request('/v1/dashboard/billing/usage', {
      headers: { Authorization: `Bearer ${microKey.plaintextKey}` },
    });
    expect(usageRes.status).toBe(200);
    const usageJson = (await usageRes.json()) as OpenAiBillingUsageResponse;
    expect(usageJson.flash_studio.used_usd).toBe(0.0012);
    expect(usageJson.total_usage).toBe(0.12);

    // Cascade round-trip through fetchOpenAiBillingUsage recovers exact used_usd = 0.0012
    const bridge = await startMockServer(async (req, res) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }
      const r = await app.request(req.url || '/', {
        method: req.method,
        headers,
      });
      res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
      res.end(await r.text());
    });

    const cascadeSnap = await fetchOpenAiBillingUsage({
      id: 'ch_cascade',
      providerPreset: 'openai-relay',
      baseUrl: `${bridge.baseUrl}/v1`,
      apiKey: microKey.plaintextKey,
      authType: 'bearer',
      authHeaderName: '',
      extraHeaders: {},
    });
    expect(cascadeSnap.error).toBe('');
    expect(cascadeSnap.balance?.used).toBe(0.0012);
    expect(cascadeSnap.balance?.remaining).toBe(0.9988);

    // P2-2: all-unlimited upstream_pool reports key's own usedUsd instead of hardcoded 0
    const chUnlim = repo.createChannel({
      name: 'Unlimited Upstream',
      providerPreset: 'openai-relay',
      baseUrl: 'https://unlim.example.com/v1',
      apiKey: 'sk-u',
      upstreamModel: '*',
      channelGroup: 'unlim-grp',
      protocols: ['openai-chat'],
    });
    runtime.setChannelQuota(chUnlim.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: null,
        used: 99,
        remaining: null,
        unlimited: true,
      },
      fetchedAt: Date.now(),
      error: '',
    });
    const unlimKey = repo.createApiKey({
      name: 'Unlim Key With Spend',
      allowedGroups: ['unlim-grp'],
      exposeUpstreamQuota: true,
    });
    repo.adjustApiKeyUsage(unlimKey.record.id, { setUsedCostCny: 7.2 }); // $1.00

    const unlimReport = buildKeyQuotaReport({
      apiKey: repo.getApiKeyById(unlimKey.record.id)!,
      member: null,
      repo,
      runtime,
      settings: db.getSystemSettings(),
    });
    expect(unlimReport.billingMode).toBe('upstream_pool');
    expect(unlimReport.effectiveUsd.unlimited).toBe(true);
    expect(unlimReport.effectiveUsd.usedUsd).toBe(1);

    // P2-5: unknown /dashboard/billing/* path returns 404 JSON instead of SPA index.html
    const unknownBilling = await app.request('/dashboard/billing/unknown', {
      headers: { Authorization: `Bearer ${microKey.plaintextKey}` },
    });
    expect(unknownBilling.status).toBe(404);
    expect(unknownBilling.headers.get('content-type')).toContain(
      'application/json',
    );
    const unknownBody = (await unknownBilling.json()) as { error: string };
    expect(unknownBody.error).toBe('not_found');

    // Non-billing SPA route (e.g. /quota) still serves index.html
    const spaRes = await app.request('/quota');
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain('SPA');
  });
});
