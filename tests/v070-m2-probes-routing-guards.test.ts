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
  buildRoutePlan,
  collectExposedModelsFromEntries,
  filterChannelsByGroups,
  isModelAllowedForEntries,
  isPassthroughChannel,
  resolveChannelUpstreamModel,
  resolveEffectiveAllowedGroups,
  resolveEligibleChannelEntries,
} from '../server/core/router.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  UsagePoller,
  fetchDeepSeekBalance,
  fetchOpenAiBillingUsage,
  resolveEffectiveQuotaProbeType,
} from '../server/core/usage-poller.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v070-m2-'));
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

function setupApp() {
  const dataDir = createTempDir();
  const config = loadConfig({ dataDir, allowInProcessLoopback: true });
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

describe('v0.7.0 M2: multi-adapter balance probes, low-balance guard, multi-model routing & inbound circuit-breakers', () => {
  it('resolves effective quota probe types correctly for auto_poll and manual modes', () => {
    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'opencode-go',
          baseUrl: 'https://opencode.ai/zen/go/v1',
          quotaProbeType: 'none',
        },
        'manual',
      ),
    ).toBeNull();

    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'custom',
          baseUrl: 'https://example.com',
          quotaProbeType: 'deepseek-balance',
        },
        'auto_poll',
      ),
    ).toBe('deepseek-balance');

    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'opencode-go',
          baseUrl: 'https://opencode.ai/zen/go/v1',
          quotaProbeType: 'auto',
        },
        'auto_poll',
      ),
    ).toBe('opencode-go');

    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'custom',
          baseUrl: 'https://api.deepseek.com/v1',
          quotaProbeType: 'auto',
        },
        'auto_poll',
      ),
    ).toBe('deepseek-balance');

    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'openai-relay',
          baseUrl: 'https://relay.example.com/v1',
          quotaProbeType: 'auto',
        },
        'auto_poll',
      ),
    ).toBe('openai-billing');

    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'custom',
          baseUrl: 'https://custom.example.com/v1',
          quotaProbeType: 'auto',
        },
        'auto_poll',
      ),
    ).toBeNull();

    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'custom',
          baseUrl: 'https://custom.example.com/v1',
          quotaProbeType: 'auto',
        },
        'manual',
      ),
    ).toBe('openai-billing');
  });

  it('fetches DeepSeek balance & OpenAI billing (including 404 fallback, unlimited, error preservation & low-balance webhook)', async () => {
    let dsFail = false;
    let relayMode: 'v1' | 'fallback' | 'unlimited' = 'v1';
    const seenPaths: string[] = [];
    const webhookEvents: Array<Record<string, unknown>> = [];

    const mockUpstream = await startMockServer((req, res) => {
      const url = req.url || '/';
      seenPaths.push(url);
      if (url === '/ds-proxy/user/balance') {
        if (dsFail) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'transient outage' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              { currency: 'USD', total_balance: '10.00' },
              { currency: 'CNY', total_balance: '3.25' },
            ],
          }),
        );
        return;
      }

      if (relayMode === 'v1') {
        if (url === '/relay/v1/dashboard/billing/subscription') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ hard_limit_usd: 10 }));
          return;
        }
        if (url.startsWith('/relay/v1/dashboard/billing/usage?')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ total_usage: 958 })); // $9.58 -> remaining $0.42
          return;
        }
      } else if (relayMode === 'fallback') {
        if (url.startsWith('/relay/v1/dashboard/billing/')) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        if (url === '/relay/dashboard/billing/subscription') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ system_hard_limit_usd: 20 }));
          return;
        }
        if (url.startsWith('/relay/dashboard/billing/usage?')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ total_usage: 550 })); // $5.50 -> remaining $14.50
          return;
        }
      } else if (relayMode === 'unlimited') {
        if (url === '/relay/v1/dashboard/billing/subscription') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ unlimited_quota: true, hard_limit_usd: 0 }));
          return;
        }
        if (url.startsWith('/relay/v1/dashboard/billing/usage')) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'usage unavailable' }));
          return;
        }
      }

      if (url === '/webhook') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          webhookEvents.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const { db, repo, runtime, usagePoller, app } = setupApp();
    try {
      db.updateSystemSettings({
        relayQuota: {
          usdToCnyRate: 7.2,
          publicQuotaPageEnabled: true,
          exposeUpstreamPoolByDefault: true,
        },
        webhook: {
          enabled: true,
          provider: 'generic',
          url: `${mockUpstream.baseUrl}/webhook`,
          telegramChatId: '',
          minIntervalSec: 10,
          events: {
            allUnavailable: true,
            fallbackTier: true,
            channelCooldown: false,
            quotaGuard: true,
            budgetAlert: true,
            channelErrorRate: true,
          },
        },
      });

      const dsChannel = repo.createChannel({
        name: 'DS Official',
        providerPreset: 'deepseek-official',
        baseUrl: `${mockUpstream.baseUrl}/ds-proxy/v1`,
        apiKey: 'sk-ds-test',
        upstreamModel: 'deepseek-chat',
        protocols: ['openai-chat'],
        quotaProbeType: 'deepseek-balance',
        lowBalanceGuardCny: 5,
      });

      const dsSnap = await fetchDeepSeekBalance(dsChannel);
      expect(dsSnap.error).toBe('');
      expect(dsSnap.source).toBe('deepseek-balance');
      expect(dsSnap.balance).toEqual({
        currency: 'CNY',
        total: null,
        used: null,
        remaining: 3.25,
        unlimited: false,
      });

      // Refresh through UsagePoller -> triggers low-balance guard & webhook
      const refreshedDs = await usagePoller.refreshChannel(dsChannel);
      expect(refreshedDs?.balance?.remaining).toBe(3.25);
      const guardDs = runtime.evaluateQuotaGuard(
        dsChannel.id,
        dsChannel.quotaGuardPercent,
        Date.now(),
        dsChannel.lowBalanceGuardCny,
        7.2,
      );
      expect(guardDs.guarded).toBe(true);
      expect(guardDs.triggerWindow).toBe('balance');
      expect(guardDs.reason).toContain('¥3.25 <= ¥5.00');

      // Transient network error preserves previous balance
      dsFail = true;
      const blip = await usagePoller.refreshChannel(dsChannel);
      expect(blip?.error).toContain('HTTP 502');
      expect(blip?.balance?.remaining).toBe(3.25);
      expect(
        runtime.evaluateQuotaGuard(
          dsChannel.id,
          null,
          Date.now(),
          dsChannel.lowBalanceGuardCny,
          7.2,
        ).guarded,
      ).toBe(true);

      // OpenAI billing v1 -> USD remaining $0.42 ≈ ¥3.02 <= ¥5.00
      const relayChannel = repo.createChannel({
        name: 'OneAPI Relay',
        providerPreset: 'openai-relay',
        baseUrl: `${mockUpstream.baseUrl}/relay/v1`,
        apiKey: 'sk-relay-test',
        upstreamModel: '*',
        protocols: ['openai-chat'],
        quotaProbeType: 'openai-billing',
        lowBalanceGuardCny: 5,
      });

      const relaySnap = await usagePoller.refreshChannel(relayChannel);
      expect(relaySnap?.error).toBe('');
      expect(relaySnap?.source).toBe('openai-billing');
      expect(relaySnap?.balance).toEqual({
        currency: 'USD',
        total: 10,
        used: 9.58,
        remaining: 0.42,
        unlimited: false,
      });
      const guardRelay = runtime.evaluateQuotaGuard(
        relayChannel.id,
        null,
        Date.now(),
        relayChannel.lowBalanceGuardCny,
        7.2,
      );
      expect(guardRelay.guarded).toBe(true);
      expect(guardRelay.triggerWindow).toBe('balance');
      expect(guardRelay.reason).toContain('$0.42');
      expect(guardRelay.reason).toContain('¥3.02');

      // 15-minute bypass via clearCooldown lifts low-balance guard
      runtime.clearCooldown(relayChannel.id);
      expect(
        runtime.evaluateQuotaGuard(
          relayChannel.id,
          null,
          Date.now(),
          relayChannel.lowBalanceGuardCny,
          7.2,
        ).guarded,
      ).toBe(false);

      // 404 fallback to /dashboard/billing/*
      relayMode = 'fallback';
      const fallbackSnap = await fetchOpenAiBillingUsage(relayChannel);
      expect(fallbackSnap.error).toBe('');
      expect(fallbackSnap.balance).toEqual({
        currency: 'USD',
        total: 20,
        used: 5.5,
        remaining: 14.5,
        unlimited: false,
      });

      // Unlimited quota succeeds even if usage endpoint fails
      relayMode = 'unlimited';
      const unlimSnap = await fetchOpenAiBillingUsage(relayChannel);
      expect(unlimSnap.error).toBe('');
      expect(unlimSnap.balance?.unlimited).toBe(true);
      expect(unlimSnap.balance?.remaining).toBeNull();

      // Admin refresh-usage API supports non-OpenCode channels and rejects 'none'
      const noneChannel = repo.createChannel({
        name: 'Disabled Probe',
        providerPreset: 'custom',
        baseUrl: `${mockUpstream.baseUrl}/relay/v1`,
        apiKey: 'sk-none',
        upstreamModel: 'gpt-4o',
        protocols: ['openai-chat'],
        quotaProbeType: 'none',
      });
      const noneRes = await app.request(
        `/api/channels/${noneChannel.id}/refresh-usage`,
        { method: 'POST' },
      );
      expect(noneRes.status).toBe(400);

      relayMode = 'fallback';
      const refreshRes = await app.request(
        `/api/channels/${relayChannel.id}/refresh-usage`,
        { method: 'POST' },
      );
      expect(refreshRes.status).toBe(200);
      const refreshJson = (await refreshRes.json()) as {
        ok: boolean;
        quota: { balance: { remaining: number } };
      };
      expect(refreshJson.ok).toBe(true);
      expect(refreshJson.quota.balance.remaining).toBe(14.5);

      await new Promise((r) => setTimeout(r, 80));
      expect(webhookEvents.some((e) => e.event === 'quota_guard')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('supports single-channel multi-model passthrough (*), modelMap redirection, and low-balance routing avoidance', async () => {
    const seenModels: Array<{ path: string; model: string }> = [];
    const mockUpstream = await startMockServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model: string;
        };
        seenModels.push({ path: req.url || '/', model: body.model });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            model: body.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `echo:${body.model}` },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
        );
      });
    });

    const { db, repo, runtime, app } = setupApp();
    try {
      const settings = db.getSystemSettings();

      const lowBalanceRelay = repo.createChannel({
        name: 'Low Balance Relay',
        providerPreset: 'openai-relay',
        baseUrl: `${mockUpstream.baseUrl}/low`,
        apiKey: 'sk-low',
        upstreamModel: '*',
        protocols: ['openai-chat'],
        tier: 1,
        lowBalanceGuardCny: 10,
      });

      const healthyRelay = repo.createChannel({
        name: 'Healthy Relay',
        providerPreset: 'openai-relay',
        baseUrl: `${mockUpstream.baseUrl}/healthy`,
        apiKey: 'sk-healthy',
        upstreamModel: '*',
        modelMap: { 'claude-3-7-sonnet': 'claude-sonnet-4-20250514' },
        protocols: ['openai-chat'],
        tier: 2,
      });

      // Mark Tier 1 relay as low balance ($1 * 7.2 = ¥7.2 <= ¥10)
      runtime.setChannelQuota(lowBalanceRelay.id, {
        source: 'openai-billing',
        rolling: null,
        weekly: null,
        monthly: null,
        balance: {
          currency: 'USD',
          total: 10,
          used: 9,
          remaining: 1,
          unlimited: false,
        },
        fetchedAt: Date.now(),
        error: '',
      });

      expect(isPassthroughChannel(healthyRelay)).toBe(true);
      expect(
        resolveChannelUpstreamModel(healthyRelay, 'CLAUDE-3-7-SONNET'),
      ).toBe('claude-sonnet-4-20250514');
      expect(resolveChannelUpstreamModel(healthyRelay, 'gpt-4o-mini')).toBe(
        'gpt-4o-mini',
      );
      const relayEntries = resolveEligibleChannelEntries({
        allChannels: [lowBalanceRelay, healthyRelay],
        caller: {
          ownerUserId: null,
          getMerchantOwnerUserId: () => null,
        },
      }).eligibleEntries;
      expect(
        isModelAllowedForEntries('gpt-4o-mini', settings, relayEntries),
      ).toBe(true);
      expect(
        collectExposedModelsFromEntries(settings, relayEntries),
      ).toContain('claude-3-7-sonnet');

      const plan = buildRoutePlan({
        channels: [lowBalanceRelay, healthyRelay],
        clientProtocol: 'openai-chat',
        runtime,
        fingerprint: 'fp-1',
        requestModel: 'gpt-4o-mini',
        settings,
      });
      expect(plan.candidates.map((c) => c.channel.id)).toEqual([
        healthyRelay.id,
      ]);

      const { plaintextKey } = repo.createApiKey({ name: 'relay-user' });

      // 1. Passthrough arbitrary model (avoids low-balance Tier 1, hits Tier 2)
      const r1 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(r1.status).toBe(200);
      expect(seenModels[0]).toEqual({
        path: '/healthy/v1/chat/completions',
        model: 'gpt-4o-mini',
      });

      // 2. Mapped model redirects to target upstream model in payload, log & attemptTrace
      const r2 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-3-7-sonnet',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(r2.status).toBe(200);
      expect(seenModels[1]).toEqual({
        path: '/healthy/v1/chat/completions',
        model: 'claude-sonnet-4-20250514',
      });

      const logs = repo.queryRequestLogs({ limit: 5 }).items;
      expect(logs[0]!.upstreamModel).toBe('claude-sonnet-4-20250514');
      expect(logs[0]!.attemptTrace[0]?.upstreamModel).toBe(
        'claude-sonnet-4-20250514',
      );
      expect(logs[1]!.upstreamModel).toBe('gpt-4o-mini');
    } finally {
      db.close();
    }
  });

  it('enforces channel group intersection, key expiry, member disable, member model allowlist & cost circuit-breakers', async () => {
    let upstreamHits = 0;
    const hitChannels: string[] = [];

    const mockUpstream = await startMockServer((req, res) => {
      upstreamHits += 1;
      hitChannels.push(req.url || '/');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-ok',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 200 },
        }),
      );
    });

    const { db, repo, app } = setupApp();
    try {
      const privateMonthly = repo.createChannel({
        name: 'Private Monthly',
        providerPreset: 'opencode-go',
        baseUrl: `${mockUpstream.baseUrl}/monthly`,
        apiKey: 'sk-m',
        upstreamModel: 'deepseek-v4.1-flash',
        channelGroup: 'monthly-go',
        protocols: ['openai-chat'],
        tier: 1,
      });
      const sharedRelay = repo.createChannel({
        name: 'Shared Relay',
        providerPreset: 'openai-relay',
        baseUrl: `${mockUpstream.baseUrl}/relay`,
        apiKey: 'sk-r',
        upstreamModel: 'deepseek-v4.1-flash',
        modelMap: { 'gpt-4o': 'gpt-4o' },
        channelGroup: 'relay',
        protocols: ['openai-chat'],
        tier: 2,
      });

      // Unit check for group intersection
      expect(
        resolveEffectiveAllowedGroups(
          { allowedGroups: ['relay', 'monthly-go'] },
          { allowedGroups: ['RELAY'] },
        ),
      ).toEqual({ restricted: true, groups: ['relay'] });
      expect(
        filterChannelsByGroups([privateMonthly, sharedRelay], {
          restricted: true,
          groups: ['relay'],
        }).map((c) => c.id),
      ).toEqual([sharedRelay.id]);

      const member = repo.createMember({
        name: 'Team A',
        enabled: true,
        allowedGroups: ['relay', 'vip'],
        allowedModels: ['deepseek-*'],
        totalCostLimitCny: 10,
        dailyCostLimitCny: 5,
        enforceTotalCostLimit: true,
        enforceDailyCostLimit: true,
      });

      // 1. Group isolation: key allows ['relay', 'monthly-go'], member allows ['relay', 'vip'] -> intersection is ['relay']
      const teamKey = repo.createApiKey({
        name: 'Team A Key',
        memberId: member.id,
        allowedGroups: ['relay', 'monthly-go'],
      });

      // /v1/models reflects group + member model allowlist
      const modelsRes = await app.request('/v1/models', {
        headers: { authorization: `Bearer ${teamKey.plaintextKey}` },
      });
      expect(modelsRes.status).toBe(200);
      const modelIds = (
        (await modelsRes.json()) as { data: Array<{ id: string }> }
      ).data.map((m) => m.id);
      expect(modelIds).toContain('deepseek-v4.1-flash');
      expect(modelIds).not.toContain('gpt-4o'); // blocked by member.allowedModels

      // Chat request hits 'relay' channel, NOT Tier 1 'monthly-go'
      const okRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${teamKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(okRes.status).toBe(200);
      expect(hitChannels).toEqual(['/relay/v1/chat/completions']);

      // 2. Member allowedModels rejects gpt-4o with 403
      const deniedModelRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${teamKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(deniedModelRes.status).toBe(403);

      // 3. Disjoint group intersection -> 403 permission_error
      const disjointKey = repo.createApiKey({
        name: 'Disjoint Group Key',
        memberId: member.id,
        allowedGroups: ['monthly-go'], // member only allows ['relay', 'vip']
      });
      const disjointRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${disjointKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(disjointRes.status).toBe(403);

      // 4. Expired key -> 401 authentication_error + rejection log
      const expiredKey = repo.createApiKey({
        name: 'Expired Key',
        expiresAt: Date.now() - 10_000,
      });
      const expiredRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${expiredKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(expiredRes.status).toBe(401);
      const expiredLogs = repo.queryRequestLogs({
        apiKeyId: expiredKey.record.id,
        limit: 5,
      }).items;
      expect(expiredLogs.length).toBeGreaterThanOrEqual(1);
      expect(expiredLogs[0]!.statusCode).toBe(401);

      // 5. Member total cost circuit-breaker -> 429
      repo.adjustMemberUsage(member.id, { setUsedCostCny: 10 });
      const memberTotalBlocked = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${teamKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(memberTotalBlocked.status).toBe(429);

      // Reset member total used, test member daily cost circuit-breaker -> 429
      repo.adjustMemberUsage(member.id, { setUsedCostCny: 0 });
      repo.insertRequestLog({
        apiKeyId: teamKey.record.id,
        channelId: sharedRelay.id,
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
        outputTokens: 100,
        costCny: 6.0,
      });
      const memberDailyBlocked = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${teamKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(memberDailyBlocked.status).toBe(429);

      // 6. Member disabled -> 403
      repo.updateMember(member.id, { enabled: false });
      const disabledMemberRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${teamKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(disabledMemberRes.status).toBe(403);

      // 7. Standalone key total cost hard circuit-breaker -> 429
      const cappedKey = repo.createApiKey({
        name: 'Capped Key',
        totalCostLimitCny: 2,
        enforceTotalCostLimit: true,
      });
      repo.adjustApiKeyUsage(cappedKey.record.id, { setUsedCostCny: 2.5 });
      const cappedRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cappedKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(cappedRes.status).toBe(429);

      // None of the blocked requests ever hit the upstream!
      expect(upstreamHits).toBe(1);
    } finally {
      db.close();
    }
  });
});
