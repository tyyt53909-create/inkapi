import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import {
  UsagePoller,
  fetchNewApiTokenUsage,
  fetchSub2ApiUsage,
  probeChannelQuotaOnce,
  resolveEffectiveQuotaProbeType,
} from '../server/core/usage-poller.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startMockServer(
  handler: http.RequestListener,
  registerLoopback = true,
): Promise<{ baseUrl: string }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  servers.push(srv);
  const addr = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  if (registerLoopback) {
    registerTestLoopbackOrigin(baseUrl);
  }
  return { baseUrl };
}

describe('Relay quota pool probes (New-API / Sub2API / Multi-key aggregation)', () => {
  it('resolves effective quota probe types for sub2api-relay and new-api-relay presets', () => {
    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'sub2api-relay',
          baseUrl: 'https://sub2api.example.com',
          quotaProbeType: 'auto',
        },
        'auto_poll',
      ),
    ).toBe('sub2api');

    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'new-api-relay',
          baseUrl: 'https://newapi.example.com/v1',
          quotaProbeType: 'auto',
        },
        'auto_poll',
      ),
    ).toBe('new-api');

    expect(
      resolveEffectiveQuotaProbeType(
        {
          providerPreset: 'claude-sub-relay',
          baseUrl: 'https://relay.example.com',
          quotaProbeType: 'auto',
        },
        'auto_poll',
      ),
    ).toBe('sub2api');
  });

  it('fetches New-API native /api/usage/token with 500000 quota/USD conversion and falls back to OpenAI billing on 404', async () => {
    let mode: 'native' | 'fallback' = 'native';
    const futureSec = Math.floor((Date.now() + 5 * 86_400_000) / 1000);

    const upstream = await startMockServer((req, res) => {
      const url = req.url || '/';
      if (url === '/api/usage/token') {
        if (mode === 'fallback') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: true,
            message: 'ok',
            data: {
              object: 'token_usage',
              name: 'Team Pool Key',
              total_granted: 10_000_000, // $20
              total_used: 2_500_000, // $5
              total_available: 7_500_000, // $15
              unlimited_quota: false,
              expires_at: futureSec,
            },
          }),
        );
        return;
      }

      if (url === '/v1/dashboard/billing/subscription') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ hard_limit_usd: 30 }));
        return;
      }

      if (url.startsWith('/v1/dashboard/billing/usage')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ total_usage: 650 })); // $6.50
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const spec = {
      id: 'ch_newapi',
      providerPreset: 'new-api-relay' as const,
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-newapi-test-1234',
      authType: 'bearer' as const,
      authHeaderName: '',
      extraHeaders: {},
    };

    const nativeSnap = await fetchNewApiTokenUsage(spec);
    expect(nativeSnap.error).toBe('');
    expect(nativeSnap.source).toBe('new-api');
    expect(nativeSnap.balance).toMatchObject({
      currency: 'USD',
      total: 20,
      used: 5,
      remaining: 15,
      unlimited: false,
      planName: 'Team Pool Key',
    });
    expect(nativeSnap.balance?.expiresAt).toBe(futureSec * 1000);

    mode = 'fallback';
    const fallbackSnap = await fetchNewApiTokenUsage(spec);
    expect(fallbackSnap.error).toBe('');
    expect(fallbackSnap.source).toBe('new-api');
    expect(fallbackSnap.balance).toEqual({
      currency: 'USD',
      total: 30,
      used: 6.5,
      remaining: 23.5,
      unlimited: false,
    });
  });

  it('fetches Sub2API /v1/usage for both balance and subscription window modes, and falls back cleanly', async () => {
    let mode: 'balance' | 'subscription' | 'fallback-billing' = 'balance';

    const upstream = await startMockServer((req, res) => {
      const url = req.url || '/';
      if (url === '/v1/usage') {
        if (mode === 'balance') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              remaining: 18.25,
              used: 6.75,
              total: 25,
              unit: 'USD',
              planName: 'Pro Pool',
            }),
          );
          return;
        }
        if (mode === 'subscription') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              subscription: {
                planName: 'Sub2API Monthly',
                daily_limit_usd: 10,
                daily_usage_usd: 4,
                weekly_limit_usd: 50,
                weekly_usage_usd: 20,
                monthly_limit_usd: 100,
                monthly_usage_usd: 35,
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      if (url === '/usage') {
        res.writeHead(404);
        res.end();
        return;
      }

      if (url === '/v1/dashboard/billing/subscription') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ hard_limit_usd: 50 }));
        return;
      }
      if (url.startsWith('/v1/dashboard/billing/usage')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ total_usage: 1200 })); // $12
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const spec = {
      id: 'ch_sub2api',
      providerPreset: 'sub2api-relay' as const,
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-sub2api-test-5678',
      authType: 'bearer' as const,
      authHeaderName: '',
      extraHeaders: {},
    };

    const balSnap = await fetchSub2ApiUsage(spec);
    expect(balSnap.error).toBe('');
    expect(balSnap.source).toBe('sub2api');
    expect(balSnap.balance).toMatchObject({
      currency: 'USD',
      total: 25,
      used: 6.75,
      remaining: 18.25,
      unlimited: false,
      planName: 'Pro Pool',
    });

    mode = 'subscription';
    const subSnap = await fetchSub2ApiUsage(spec);
    expect(subSnap.error).toBe('');
    expect(subSnap.rolling?.percent).toBe(40);
    expect(subSnap.weekly?.percent).toBe(40);
    expect(subSnap.monthly?.percent).toBe(35);
    expect(subSnap.balance).toMatchObject({
      currency: 'USD',
      total: 100,
      used: 35,
      remaining: 65,
      planName: 'Sub2API Monthly',
    });

    mode = 'fallback-billing';
    const fbSnap = await fetchSub2ApiUsage(spec);
    expect(fbSnap.error).toBe('');
    expect(fbSnap.balance).toEqual({
      currency: 'USD',
      total: 50,
      used: 12,
      remaining: 38,
      unlimited: false,
    });
  });

  it('aggregates multi-key pool remaining balances, masks keys, skips depleted keys, and supports probe-quota + refresh-all-usage', async () => {
    const balancesByKey: Record<
      string,
      { granted: number; used: number; available: number }
    > = {
      'sk-pool-key-alpha-111111': {
        granted: 5_000_000, // $10
        used: 1_000_000, // $2
        available: 4_000_000, // $8
      },
      'sk-pool-key-empty-222222': {
        granted: 5_000_000, // $10
        used: 5_000_000, // $10
        available: 0, // depleted!
      },
      'sk-pool-key-gamma-333333': {
        granted: 10_000_000, // $20
        used: 2_500_000, // $5
        available: 7_500_000, // $15
      },
    };

    const upstream = await startMockServer((req, res) => {
      const auth = req.headers.authorization || '';
      const key = auth.replace(/^Bearer\s+/i, '').trim();
      if (req.url === '/api/usage/token') {
        const entry = balancesByKey[key];
        if (!entry) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: false, message: 'invalid key' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: true,
            message: 'ok',
            data: {
              object: 'token_usage',
              total_granted: entry.granted,
              total_used: entry.used,
              total_available: entry.available,
              unlimited_quota: false,
              expires_at: 0,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-relay-pool-'));
    tempDirs.push(dir);
    const config = loadConfig({
      dataDir: dir,
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    try {
      const repo = new FlashRepository(db, config.secret);
      const runtime = new RuntimeState();
      const usagePoller = new UsagePoller(repo, runtime, undefined, db);
      const app = createApp({ config, db, repo, runtime, usagePoller });

      const channel = repo.createChannel({
        name: 'New-API 多 Key 用量池',
        providerPreset: 'new-api-relay',
        baseUrl: `${upstream.baseUrl}/v1`,
        apiKeys: [
          'sk-pool-key-alpha-111111',
          'sk-pool-key-empty-222222',
          'sk-pool-key-gamma-333333',
        ],
        protocols: ['openai-chat'],
        quotaProbeType: 'new-api',
        sourceType: 'subscription_relay',
      });

      // 1. Direct multi-key pool probe aggregates $8 + $0 + $15 = $23 remaining out of $40 total
      const direct = await probeChannelQuotaOnce(channel, 'new-api', 7.2);
      expect(direct.snapshot.error).toBe('');
      expect(direct.snapshot.balance).toEqual({
        currency: 'USD',
        total: 40,
        used: 17,
        remaining: 23,
        unlimited: false,
      });
      expect(direct.snapshot.keyBalances).toHaveLength(3);
      expect(direct.snapshot.keyBalances![1]!.depleted).toBe(true);
      expect(direct.snapshot.keyBalances![0]!.maskedKey).not.toContain('alpha-111111');
      expect(direct.depletedKeyIndices.has(1)).toBe(true);
      expect(direct.depletedKeyIndices.size).toBe(1);

      // 2. Refresh via UsagePoller updates runtime keyPool depleted set and auto-skips depleted key #1
      await usagePoller.refreshChannel(channel, { manual: true });
      const summary = runtime.keyPool.getPoolSummary(channel.id, 3);
      expect(summary).toEqual({
        totalKeys: 3,
        healthyKeys: 2,
        cooledKeys: 0,
        depletedKeys: 1,
      });

      const pickedIndices = new Set<number>();
      for (let i = 0; i < 6; i += 1) {
        const picked = runtime.keyPool.selectApiKey(channel);
        pickedIndices.add(picked.keyIndex);
      }
      expect(pickedIndices.has(1)).toBe(false);
      expect(pickedIndices.has(0)).toBe(true);
      expect(pickedIndices.has(2)).toBe(true);

      // 3. POST /api/channels/refresh-all-usage works
      const refreshAllRes = await app.request('/api/channels/refresh-all-usage', {
        method: 'POST',
      });
      expect(refreshAllRes.status).toBe(200);
      const refreshAllJson = (await refreshAllRes.json()) as { ok: boolean };
      expect(refreshAllJson.ok).toBe(true);

      // 4. POST /api/channels/probe-quota works for previewing a multi-key pool
      const probeOkRes = await app.request('/api/channels/probe-quota', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: `${upstream.baseUrl}/v1`,
          apiKeys: ['sk-pool-key-alpha-111111', 'sk-pool-key-gamma-333333'],
          providerPreset: 'new-api-relay',
          sourceType: 'subscription_relay',
          quotaProbeType: 'new-api',
        }),
      });
      expect(probeOkRes.status).toBe(200);
      const probeOkJson = (await probeOkRes.json()) as {
        ok: boolean;
        quota: {
          balance: { remaining: number; total: number };
          keyBalances: Array<{ maskedKey: string; remaining: number }>;
        };
      };
      expect(probeOkJson.ok).toBe(true);
      expect(probeOkJson.quota.balance.remaining).toBe(23);
      expect(probeOkJson.quota.balance.total).toBe(30);
      expect(probeOkJson.quota.keyBalances).toHaveLength(2);

      // 5. Same-origin channelId key reuse works without sending keys in request body
      const probeReuseRes = await app.request('/api/channels/probe-quota', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channelId: channel.id,
          baseUrl: `${upstream.baseUrl}/v1`,
          providerPreset: 'new-api-relay',
          sourceType: 'subscription_relay',
          quotaProbeType: 'new-api',
        }),
      });
      expect(probeReuseRes.status).toBe(200);
      const probeReuseJson = (await probeReuseRes.json()) as {
        ok: boolean;
        quota: { balance: { remaining: number }; keyBalances: unknown[] };
      };
      expect(probeReuseJson.ok).toBe(true);
      expect(probeReuseJson.quota.balance.remaining).toBe(23);
      expect(probeReuseJson.quota.keyBalances).toHaveLength(3);

      // 6. Unregistered loopback SSRF target must be rejected
      const blockedServer = await startMockServer((_req, res) => {
        res.writeHead(200);
        res.end('{}');
      }, false);
      const blockedRes = await app.request('/api/channels/probe-quota', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: blockedServer.baseUrl,
          apiKey: 'sk-pool-key-alpha-111111',
          providerPreset: 'new-api-relay',
          sourceType: 'subscription_relay',
          quotaProbeType: 'new-api',
        }),
      });
      expect(blockedRes.status).toBe(400);
    } finally {
      db.close();
    }
  });
});
