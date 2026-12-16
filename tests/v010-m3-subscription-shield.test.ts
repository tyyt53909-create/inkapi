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
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { AlertNotifier } from '../server/core/notifier.js';
import { computeSampleCost } from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

interface MockServerHandle {
  url: string;
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  __clearMockOrigins();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startMockServer(
  handler: http.RequestListener,
): Promise<MockServerHandle> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const handle: MockServerHandle = {
    url: __regMockOrigin(`http://127.0.0.1:${port}`),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  cleanups.push(() => handle.close());
  return handle;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function setupGateway() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v010-m3-'));
  const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
  const db = new FlashDatabase(config.dbPath);
  db.updateSystemSettings({
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const ledger = new LedgerRepository(db);
  const runtime = new RuntimeState();
  const notifier = new AlertNotifier(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    notifier,
    startedAt: Date.now(),
  });
  const { plaintextKey: adminKey } = repo.createApiKey({
    name: 'Operator Key',
    ownerUserId: repo.getBootstrapAdminUserId(),
  });

  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { config, db, repo, identity, ledger, runtime, notifier, app, adminKey };
}

function sendChatOk(res: http.ServerResponse, label: string) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: `chat-${label}`,
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: `ok:${label}` },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 },
    }),
  );
}

describe('v0.10.0 M3: Subscription Account Protection Shield, Quarantine & S3-D5 Parity', () => {
  it('enforces maxActiveSessions = 2 by steering 3rd session to idle account #2 while keeping sessions #1 & #2 sticky on account #1', async () => {
    const srv1 = await startMockServer(async (req, res) => {
      await readBody(req);
      sendChatOk(res, 'sub-1');
    });
    const srv2 = await startMockServer(async (req, res) => {
      await readBody(req);
      sendChatOk(res, 'sub-2');
    });

    const { repo, app, adminKey } = setupGateway();
    const ch1 = repo.createChannel({
      name: 'Sub Account #1',
      providerPreset: 'codex-sub-relay',
      baseUrl: srv1.url,
      apiKey: 'sk-sub-1',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
      weight: 200,
      protectionPolicy: {
        preset: 'custom',
        maxActiveSessions: 2,
        sessionIdleReleaseSec: 900,
        minIntervalMs: 0,
        jitterMs: 0,
      },
    });
    const ch2 = repo.createChannel({
      name: 'Sub Account #2',
      providerPreset: 'codex-sub-relay',
      baseUrl: srv2.url,
      apiKey: 'sk-sub-2',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
      weight: 100,
      protectionPolicy: {
        preset: 'custom',
        maxActiveSessions: 2,
        sessionIdleReleaseSec: 900,
        minIntervalMs: 0,
        jitterMs: 0,
      },
    });

    const send = (sid: string) =>
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminKey}`,
          'content-type': 'application/json',
          'x-session-id': sid,
        },
        body: JSON.stringify({
          model: 'gpt-5-codex',
          messages: [{ role: 'user', content: `hello from ${sid}` }],
        }),
      });

    // Session 1 & Session 2 both land on Sub #1 (weight 200 > 100)
    const r1 = await send('sess-A');
    expect(r1.status).toBe(200);
    expect(decodeURIComponent(r1.headers.get('x-flash-studio-channel') ?? '')).toBe(
      ch1.name,
    );

    const r2 = await send('sess-B');
    expect(r2.status).toBe(200);
    expect(decodeURIComponent(r2.headers.get('x-flash-studio-channel') ?? '')).toBe(
      ch1.name,
    );

    // 3rd concurrent session automatically routes to idle Sub #2!
    const r3 = await send('sess-C');
    expect(r3.status).toBe(200);
    expect(decodeURIComponent(r3.headers.get('x-flash-studio-channel') ?? '')).toBe(
      ch2.name,
    );

    // Existing Session 1 & Session 2 STILL stick to Sub #1!
    const r1Again = await send('sess-A');
    expect(r1Again.status).toBe(200);
    expect(r1Again.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(
      decodeURIComponent(r1Again.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(ch1.name);

    const r2Again = await send('sess-B');
    expect(r2Again.status).toBe(200);
    expect(r2Again.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(
      decodeURIComponent(r2Again.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(ch1.name);

    // Verify GET /api/channels exposes runtime.subscriptionProtection telemetry
    const listRes = await app.request('http://127.0.0.1/api/channels');
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      channels: Array<{
        id: string;
        runtime?: {
          subscriptionProtection?: {
            activeSessions: number;
            maxActiveSessions: number;
            window5hRequests: number;
            guardedForNewSession: boolean;
          } | null;
        };
      }>;
    };
    const pub1 = listJson.channels.find((c) => c.id === ch1.id)!;
    expect(pub1.runtime?.subscriptionProtection?.activeSessions).toBe(2);
    expect(pub1.runtime?.subscriptionProtection?.maxActiveSessions).toBe(2);
    expect(pub1.runtime?.subscriptionProtection?.window5hRequests).toBe(4);
    expect(pub1.runtime?.subscriptionProtection?.guardedForNewSession).toBe(true);
  });

  it('waits inline <= 800ms to keep sticky account, switches immediately to idle account when > 800ms, and returns 429 with retry-after when all channels exceed wait cap', async () => {
    const srv1 = await startMockServer(async (req, res) => {
      await readBody(req);
      sendChatOk(res, 'paced-1');
    });
    const srv2 = await startMockServer(async (req, res) => {
      await readBody(req);
      sendChatOk(res, 'paced-2');
    });

    const { repo, runtime, app, adminKey } = setupGateway();
    const ch1 = repo.createChannel({
      name: 'Paced Sub #1',
      providerPreset: 'codex-sub-relay',
      baseUrl: srv1.url,
      apiKey: 'sk-p1',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
      weight: 200,
      protectionPolicy: {
        preset: 'custom',
        maxActiveSessions: 5,
        minIntervalMs: 0,
        jitterMs: 0,
        maxInlineWaitMs: 800,
      },
    });
    const ch2 = repo.createChannel({
      name: 'Paced Sub #2',
      providerPreset: 'codex-sub-relay',
      baseUrl: srv2.url,
      apiKey: 'sk-p2',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
      weight: 100,
      protectionPolicy: {
        preset: 'custom',
        maxActiveSessions: 5,
        minIntervalMs: 0,
        jitterMs: 0,
        maxInlineWaitMs: 800,
      },
    });

    const send = (sid: string) =>
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminKey}`,
          'content-type': 'application/json',
          'x-session-id': sid,
        },
        body: JSON.stringify({
          model: 'gpt-5-codex',
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });

    // Bind sticky session to Sub #1
    const first = await send('paced-sess-1');
    expect(first.status).toBe(200);
    expect(decodeURIComponent(first.headers.get('x-flash-studio-channel') ?? '')).toBe(
      ch1.name,
    );

    // 1. Short pacing <= 800ms (120ms): waits inline and keeps sticky on Sub #1!
    runtime.scheduleNextPacedAt(ch1.id, 120);
    const t0 = Date.now();
    const inlineRes = await send('paced-sess-1');
    const elapsedInline = Date.now() - t0;
    expect(inlineRes.status).toBe(200);
    expect(inlineRes.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(
      decodeURIComponent(inlineRes.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(ch1.name);
    expect(elapsedInline).toBeGreaterThanOrEqual(80);

    // 2. Long pacing > 800ms (1500ms) while Sub #2 is idle: immediately switches to Sub #2 without waiting!
    runtime.scheduleNextPacedAt(ch1.id, 1500);
    const t1 = Date.now();
    const switchRes = await send('paced-sess-1');
    const elapsedSwitch = Date.now() - t1;
    expect(switchRes.status).toBe(200);
    expect(
      decodeURIComponent(switchRes.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(ch2.name);
    expect(elapsedSwitch).toBeLessThan(500);

    // 3. Both accounts heavily paced (> 2500ms cap) -> 429 rate_limit_error with retry-after!
    runtime.scheduleNextPacedAt(ch1.id, 6000);
    runtime.scheduleNextPacedAt(ch2.id, 6000);
    const blockedRes = await send('paced-sess-2');
    expect(blockedRes.status).toBe(429);
    expect(Number(blockedRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(5);
  });

  it('scrubs gateway User-Agent & internal headers on subscription_relay (Audit Fix #3) and strips x-flash-studio-channel for non-operator keys across all paths (Audit Fix #4)', async () => {
    const capturedHeaders: Array<http.IncomingHttpHeaders> = [];
    let mode: 'json' | 'sse' | 'err400' = 'json';

    const subSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      capturedHeaders.push({ ...req.headers });
      if (mode === 'err400') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              message: 'Invalid temperature parameter',
            },
          }),
        );
        return;
      }
      if (mode === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          'data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      sendChatOk(res, 'ua-scrub');
    });

    const { repo, identity, app } = setupGateway();
    repo.createChannel({
      name: 'Secret Sub Pool Alpha',
      providerPreset: 'codex-sub-relay',
      baseUrl: subSrv.url,
      apiKey: 'sk-sub-secret',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      extraHeaders: {
        'X-Forwarded-For': '10.0.0.1',
        'X-Real-IP': '10.0.0.1',
        'X-Flash-Trace': 'leak',
      },
      protectionPolicy: {
        preset: 'custom',
        minIntervalMs: 0,
        jitterMs: 0,
        stripGatewayUserAgent: true,
      },
    });

    const userWallet = repo.createMember({
      name: 'Normal User Wallet',
      totalCostLimitCny: 50,
    });
    const normalUser = await identity.createUser({
      username: 'normal-dev',
      password: 'password123',
      role: 'user',
      walletMemberId: userWallet.id,
    });
    const { plaintextKey: userKey } = repo.createApiKey({
      name: 'Normal User Key',
      memberId: userWallet.id,
      ownerUserId: normalUser.id,
    });

    // 1. Incoming flash-studio UA -> replaced with neutral openai-node/4.77.0, internal headers stripped
    mode = 'json';
    const rJson = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
        'user-agent': 'flash-studio/0.10.0',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'check UA' }],
      }),
    });
    expect(rJson.status).toBe(200);
    expect(rJson.headers.get('x-flash-studio-source')).toBe('subscription_relay');
    expect(rJson.headers.get('x-flash-studio-channel')).toBeNull();
    expect(capturedHeaders[0]?.['user-agent']).toBe('openai-node/4.77.0');
    expect(capturedHeaders[0]?.['x-forwarded-for']).toBeUndefined();
    expect(capturedHeaders[0]?.['x-real-ip']).toBeUndefined();
    expect(capturedHeaders[0]?.['x-flash-trace']).toBeUndefined();

    // 2. Whitelisted native client UA (claude-code/1.0.24) is preserved on streaming path, channel header still stripped
    mode = 'sse';
    const rSse = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
        'user-agent': 'claude-code/1.0.24',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        stream: true,
        messages: [{ role: 'user', content: 'stream check' }],
      }),
    });
    expect(rSse.status).toBe(200);
    await rSse.text();
    expect(rSse.headers.get('x-flash-studio-source')).toBe('subscription_relay');
    expect(rSse.headers.get('x-flash-studio-channel')).toBeNull();
    expect(capturedHeaders[1]?.['user-agent']).toBe('claude-code/1.0.24');

    // 3. Upstream non-retryable 400 error path also strips x-flash-studio-channel for non-operator key
    mode = 'err400';
    const rErr = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'err check' }],
      }),
    });
    expect(rErr.status).toBe(400);
    expect(rErr.headers.get('x-flash-studio-source')).toBe('subscription_relay');
    expect(rErr.headers.get('x-flash-studio-channel')).toBeNull();
  });

  it('quarantines banned subscription account with zero-downtime failover, evicts sticky, skips background prober, and restores via /unquarantine', async () => {
    let sub1Mode: 'ok' | 'banned403' | 'waf403' = 'ok';
    let sub1ProbeHits = 0;

    const sub1Srv = await startMockServer(async (req, res) => {
      if (req.method === 'GET') {
        sub1ProbeHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4' }] }));
        return;
      }
      await readBody(req);
      if (sub1Mode === 'banned403') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              type: 'forbidden',
              message: 'Your account has been suspended for violating terms.',
            },
          }),
        );
        return;
      }
      if (sub1Mode === 'waf403') {
        res.writeHead(403, {
          'content-type': 'text/html',
          'cf-mitigated': 'challenge',
        });
        res.end('<!doctype html><html><title>Just a moment...</title></html>');
        return;
      }
      sendChatOk(res, 'sub1-recovered');
    });

    const backupSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      sendChatOk(res, 'backup-payg');
    });

    const webhookEvents: Array<{ event: string; title: string }> = [];
    const webhookSrv = await startMockServer(async (req, res) => {
      const raw = await readBody(req);
      const parsed = JSON.parse(raw || '{}') as { event?: string; title?: string };
      webhookEvents.push({
        event: parsed.event ?? '',
        title: parsed.title ?? '',
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    const { db, repo, runtime, notifier, app, adminKey } = setupGateway();
    db.updateSystemSettings({
      webhook: {
        enabled: true,
        provider: 'generic',
        url: webhookSrv.url,
        telegramChatId: '',
        minIntervalSec: 10,
        events: {
          allUnavailable: true,
          fallbackTier: true,
          channelCooldown: true,
          quotaGuard: true,
          budgetAlert: true,
          channelErrorRate: true,
          channelQuarantined: true,
        },
      },
    });

    const sub1 = repo.createChannel({
      name: 'Claude Sub #1',
      providerPreset: 'claude-sub-relay',
      baseUrl: sub1Srv.url,
      apiKey: 'sk-sub-1',
      upstreamModel: 'claude-sonnet-4',
      modelPatterns: ['claude-sonnet-4'],
      protocols: ['openai-chat'],
      tier: 1,
      protectionPolicy: { preset: 'custom', minIntervalMs: 0, jitterMs: 0 },
    });
    const backup = repo.createChannel({
      name: 'Official Backup',
      providerPreset: 'custom',
      baseUrl: backupSrv.url,
      apiKey: 'sk-backup',
      upstreamModel: 'claude-sonnet-4',
      modelPatterns: ['claude-sonnet-4'],
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'official_payg',
    });

    // Establish sticky session on sub1 first
    const rInit = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
        'x-session-id': 'ban-sess-1',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        messages: [{ role: 'user', content: 'turn 1' }],
      }),
    });
    expect(rInit.status).toBe(200);
    expect(
      decodeURIComponent(rInit.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(sub1.name);

    // Now sub1 returns 403 account suspended -> seamless 200 failover to backup, sub1 quarantined!
    sub1Mode = 'banned403';
    const rBan = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
        'x-session-id': 'ban-sess-1',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        messages: [{ role: 'user', content: 'turn 2' }],
      }),
    });
    expect(rBan.status).toBe(200);
    expect(rBan.headers.get('x-flash-studio-attempts')).toBe('2');
    expect(
      decodeURIComponent(rBan.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(backup.name);

    // Persisted quarantine in SQLite + sticky evicted
    const persisted = repo.getChannelById(sub1.id)!;
    expect(persisted.healthStatus).toBe('quarantined');
    expect(persisted.quarantineReason).toContain('account_suspended');
    expect(runtime.getSubscriptionActiveSessionCount(sub1.id)).toBe(0);

    // Wait briefly for fire-and-forget webhook delivery
    await new Promise((r) => setTimeout(r, 60));
    expect(webhookEvents.some((e) => e.event === 'channel_quarantined')).toBe(
      true,
    );

    // BackgroundMaintenance.runRecoveryProbePass strictly skips quarantined channel!
    runtime.markFailure(sub1.id, {
      statusCode: 403,
      error: 'expired cooldown',
      retryAfterMs: 1,
      now: Date.now() - 10_000,
    });
    const maintenance = new BackgroundMaintenance(db, repo, runtime, notifier);
    const probeResults = await maintenance.runRecoveryProbePass(Date.now());
    expect(probeResults.find((p) => p.channelId === sub1.id)).toBeUndefined();
    expect(sub1ProbeHits).toBe(0);

    // Playground also excludes quarantined channel (routes to backup instead)
    const pgRes = await app.request('http://127.0.0.1/api/playground/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        protocol: 'openai-chat',
        prompt: 'ping',
      }),
    });
    expect(pgRes.status).toBe(200);
    const pgJson = (await pgRes.json()) as { ok: boolean; channelName: string };
    expect(pgJson.ok).toBe(true);
    expect(pgJson.channelName).toBe(backup.name);

    // Recover sub1 upstream and release via POST /api/channels/:id/unquarantine
    sub1Mode = 'ok';
    const unqRes = await app.request(
      `http://127.0.0.1/api/channels/${sub1.id}/unquarantine`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runTest: true }),
      },
    );
    expect(unqRes.status).toBe(200);
    const unqJson = (await unqRes.json()) as {
      ok: boolean;
      channel: { healthStatus: string };
    };
    expect(unqJson.ok).toBe(true);
    expect(unqJson.channel.healthStatus).toBe('healthy');

    // Traffic now returns to Tier 1 sub1!
    const rRecovered = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
        'x-session-id': 'post-unq-sess',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        messages: [{ role: 'user', content: 'welcome back' }],
      }),
    });
    expect(rRecovered.status).toBe(200);
    expect(
      decodeURIComponent(rRecovered.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(sub1.name);

    // Verify L2 WAF challenge puts channel into 60-min cooldown + concurrency cap = 1 (not quarantined)
    sub1Mode = 'waf403';
    const rWaf = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        messages: [{ role: 'user', content: 'waf test' }],
      }),
    });
    expect(rWaf.status).toBe(200);
    expect(
      decodeURIComponent(rWaf.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(backup.name);
    expect(repo.getChannelById(sub1.id)!.healthStatus).toBe('healthy');
    expect(runtime.isInCooldown(sub1.id)).toBe(true);
    expect(runtime.getEffectiveMaxConcurrency(sub1)).toBe(1);
  });

  it('prevents mass quarantine via OutageCorrelationTracker when 3 of 4 same-preset accounts return 401 within 5 minutes', async () => {
    const failingSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'token_revoked', message: 'Token revoked' },
        }),
      );
    });
    const backupSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      sendChatOk(res, 'tier2-safe');
    });

    const { db, repo, runtime, app, adminKey } = setupGateway();
    db.updateSystemSettings({ maxFailoverAttempts: 6 });

    const subs = [1, 2, 3, 4].map((idx) =>
      repo.createChannel({
        name: `Claude Pool #${idx}`,
        providerPreset: 'claude-sub-relay',
        baseUrl: failingSrv.url,
        apiKey: `sk-sub-${idx}`,
        upstreamModel: 'claude-sonnet-4',
        modelPatterns: ['claude-sonnet-4'],
        protocols: ['openai-chat'],
        tier: 1,
        weight: 100 - idx,
        protectionPolicy: { preset: 'custom', minIntervalMs: 0, jitterMs: 0 },
      }),
    );
    repo.createChannel({
      name: 'Official Fallback',
      providerPreset: 'custom',
      baseUrl: backupSrv.url,
      apiKey: 'sk-backup',
      upstreamModel: 'claude-sonnet-4',
      modelPatterns: ['claude-sonnet-4'],
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'official_payg',
    });

    // Single request traverses all 4 failing Tier 1 accounts and lands 200 OK on Tier 2 fallback!
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        messages: [{ role: 'user', content: 'outage test' }],
      }),
    });
    expect(res.status).toBe(200);
    expect(
      decodeURIComponent(res.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe('Official Fallback');

    // First 2 accounts (<= 50%) quarantined; 3rd & 4th (> 50% & >= 3) degraded to 15-min cooldown!
    expect(repo.getChannelById(subs[0]!.id)!.healthStatus).toBe('quarantined');
    expect(repo.getChannelById(subs[1]!.id)!.healthStatus).toBe('quarantined');
    expect(repo.getChannelById(subs[2]!.id)!.healthStatus).toBe('healthy');
    expect(runtime.isInCooldown(subs[2]!.id)).toBe(true);
    expect(repo.getChannelById(subs[3]!.id)!.healthStatus).toBe('healthy');
    expect(runtime.isInCooldown(subs[3]!.id)).toBe(true);
  });

  it('hydrates 5h/7d subscription windows across restart, enforces S3-D5 user allowedSourceTypes, and preserves v0.7.2 cost parity & v0.8.0 zero-sum ledger', async () => {
    let subHits = 0;
    let selfHostedHits = 0;

    const subSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      subHits += 1;
      sendChatOk(res, 'sub-tier1');
    });
    const localSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      selfHostedHits += 1;
      sendChatOk(res, 'local-vllm');
    });

    const { db, repo, identity, ledger, app, adminKey } = setupGateway();

    const subCh = repo.createChannel({
      name: 'Sub Tier 1',
      providerPreset: 'codex-sub-relay',
      baseUrl: subSrv.url,
      apiKey: 'sk-sub',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      protectionPolicy: { preset: 'custom', minIntervalMs: 0, jitterMs: 0 },
    });
    const localCh = repo.createChannel({
      name: 'Self-Hosted vLLM',
      providerPreset: 'vllm',
      baseUrl: localSrv.url,
      apiKey: '',
      authType: 'none',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'self_hosted',
      merchantMultiplier: 1.5,
    });

    // 1. Admin hits Tier 1 subscription_relay twice
    for (let i = 0; i < 2; i += 1) {
      const r = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: `sub turn ${i}` }],
        }),
      });
      expect(r.status).toBe(200);
    }
    expect(subHits).toBe(2);

    // 2. Simulate gateway restart with fresh RuntimeState + hydrateSubscriptionWindows(repo)
    const freshRuntime = new RuntimeState();
    const hydratedCount = freshRuntime.hydrateSubscriptionWindows(repo);
    expect(hydratedCount).toBe(2);
    const usage = freshRuntime.getSubscriptionWindowUsage(subCh.id);
    expect(usage.requests5h).toBe(2);
    expect(usage.tokens5h).toBe(1000); // 2 * (400 + 100)
    expect(usage.dailyRequests).toBe(2);

    // 3. S3-D5: User restricts allowedSourceTypes to ['official_payg', 'self_hosted'] -> strictly bypasses subscription_relay!
    const userWallet = repo.createMember({
      name: 'S3D5 Buyer Wallet',
      totalCostLimitCny: 100,
    });
    const buyer = await identity.createUser({
      username: 's3d5-buyer',
      password: 'password123',
      role: 'user',
      walletMemberId: userWallet.id,
      allowedSourceTypes: ['official_payg', 'self_hosted'],
    });
    const { plaintextKey: buyerKey } = repo.createApiKey({
      name: 'S3D5 Buyer Key',
      memberId: userWallet.id,
      ownerUserId: buyer.id,
    });

    const buyerRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'only self-hosted or official' }],
      }),
    });
    expect(buyerRes.status).toBe(200);
    expect(buyerRes.headers.get('x-flash-studio-source')).toBe('self_hosted');
    expect(buyerRes.headers.get('x-flash-studio-channel')).toBeNull();
    expect(selfHostedHits).toBe(1);
    expect(subHits).toBe(2);

    // 4. Verify v0.7.2 cost parity & v0.8.0 global zero-sum ledger invariant
    const latestLog = repo.queryRequestLogs({ limit: 1 }).items[0]!;
    expect(latestLog.channelId).toBe(localCh.id);
    const expectedBase = computeSampleCost(
      {
        createdAt: latestLog.createdAt,
        inputTokens: latestLog.inputTokens,
        cacheReadTokens: latestLog.cacheReadTokens,
        cacheWriteTokens: latestLog.cacheWriteTokens,
        outputTokens: latestLog.outputTokens,
        tier: 2,
        sourceType: 'official_payg',
        requestModel: latestLog.requestModel,
        upstreamModel: latestLog.upstreamModel,
      },
      db.getSystemSettings().modelPricing,
    );
    expect(latestLog.costCny).toBeCloseTo(
      expectedBase.estimatedPaygCostCny * localCh.merchantMultiplier,
      5,
    );

    const ledgerSummary = ledger.getSummary();
    expect(ledgerSummary.totals.netBalanceCny).toBe(0);
    expect(ledgerSummary.totalEntries).toBeGreaterThan(0);
  });

  it('releases channel/key slots and pendingCost on client abort during inline pacing wait, excludes quarantined channels from /v1/quota & /v1/models, and bounds RuntimeState memory under 10,000 sessions', async () => {
    let subHits = 0;
    const subSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      subHits += 1;
      sendChatOk(res, 'should-not-hit');
    });

    const { repo, runtime, app } = setupGateway();
    const wallet = repo.createMember({
      name: 'Quota & Abort Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey, record: keyRec } = repo.createApiKey({
      name: 'Quota & Abort Key',
      memberId: wallet.id,
      ownerUserId: repo.getBootstrapAdminUserId(),
      maxConcurrency: 1,
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
      exposeUpstreamQuota: true,
    });

    const ch1 = repo.createChannel({
      name: 'Pacing Abort Sub #1',
      providerPreset: 'codex-sub-relay',
      baseUrl: subSrv.url,
      apiKey: 'sk-sub-abort',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
      protectionPolicy: {
        preset: 'custom',
        minIntervalMs: 0,
        jitterMs: 0,
        maxInlineWaitMs: 800,
      },
    });
    const ch2 = repo.createChannel({
      name: 'Healthy Payg #2',
      providerPreset: 'custom',
      baseUrl: subSrv.url,
      apiKey: 'sk-payg-2',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'official_payg',
    });

    // 1. Bind sticky first, then client aborts during 500ms inline pacing wait -> 499, zero upstream hit on aborted turn, zero leaks
    const bindRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
        'x-session-id': 'abort-pace',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'bind sticky first' }],
      }),
    });
    expect(bindRes.status).toBe(200);
    expect(subHits).toBe(1);

    runtime.scheduleNextPacedAt(ch1.id, 500);
    const ac = new AbortController();
    setTimeout(() => ac.abort('user cancelled wait'), 40);
    const abortRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      signal: ac.signal,
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
        'x-session-id': 'abort-pace',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'abort during wait' }],
      }),
    });
    expect(abortRes.status).toBe(499);
    expect(subHits).toBe(1);
    expect(runtime.getActiveCount(ch1.id)).toBe(0);
    expect(runtime.getKeyActiveCount(keyRec.id)).toBe(0);
    expect(runtime.getKeyPendingCost(keyRec.id)).toBe(0);
    expect(runtime.getMemberPendingCost(wallet.id)).toBe(0);

    // 2. /v1/quota & /v1/models exclude quarantined channels
    runtime.setChannelQuota(ch1.id, {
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
    runtime.setChannelQuota(ch2.id, {
      source: 'openai-billing',
      rolling: null,
      weekly: null,
      monthly: null,
      balance: {
        currency: 'USD',
        total: 50,
        used: 10,
        remaining: 40,
        unlimited: false,
      },
      fetchedAt: Date.now(),
      error: '',
    });
    repo.quarantineChannel(ch1.id, 'account_suspended: test');

    const quotaRes = await app.request('/v1/quota', {
      headers: { authorization: `Bearer ${plaintextKey}` },
    });
    expect(quotaRes.status).toBe(200);
    const quotaJson = (await quotaRes.json()) as {
      upstreamPool: {
        summary: { remainingUsd: number; totalChannels: number };
        channels: Array<{ id: string }>;
      };
    };
    expect(quotaJson.upstreamPool.channels.map((c) => c.id)).toEqual([ch2.id]);
    expect(quotaJson.upstreamPool.summary.totalChannels).toBe(1);
    expect(quotaJson.upstreamPool.summary.remainingUsd).toBe(40);

    const modelsRes = await app.request('/v1/models', {
      headers: { authorization: `Bearer ${plaintextKey}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      data: Array<{ id: string }>;
    };
    const modelIds = modelsJson.data.map((m) => m.id);
    expect(modelIds).toContain('deepseek-chat');
    expect(modelIds).not.toContain('gpt-5-codex');

    // 3. Memory bounds under 10,000 distinct sessions
    const baseNow = Date.now();
    for (let i = 0; i < 10_000; i += 1) {
      const sk = `sess-mem-${i}`;
      runtime.setStickyChannel(sk, ch2.id, 3600, baseNow + i);
      runtime.touchSubscriptionSession(ch1.id, sk, 900, baseNow + i);
      runtime.recordSubscriptionUsage(ch1.id, {
        tokens: 100,
        costCny: 0.01,
        now: baseNow + (i % 600) * 1000,
      });
    }
    expect(runtime.getStickyCount(baseNow + 10_000)).toBeLessThanOrEqual(2000);
    expect(
      runtime.getSubscriptionActiveSessionCount(ch1.id, baseNow + 10_000),
    ).toBeLessThanOrEqual(1000);
    const usage = runtime.getSubscriptionWindowUsage(ch1.id, baseNow + 600_000);
    expect(usage.requests5h).toBe(10_001);
    expect(usage.tokens5h).toBe(1_000_500);
  });

  it('staggers concurrent requests via reservePacingWaitMs, preserves sticky on saturation/95%-soft-guard overflow, excludes quarantined channels in outage count, and sanitizes non-operator 502/stream errors', async () => {
    const arriveTimestamps: number[] = [];
    let primaryMode: 'ok' | 'fail502' | 'stream_drop' | 'sub_ban' = 'ok';

    const subSrv1 = await startMockServer(async (req, res) => {
      await readBody(req);
      arriveTimestamps.push(Date.now());
      if (primaryMode === 'fail502') {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('Internal upstream 10.99.88.77:8080 connection refused');
        return;
      }
      if (primaryMode === 'stream_drop') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          'data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
        );
        req.socket.destroy();
        return;
      }
      if (primaryMode === 'sub_ban') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'account_suspended', message: 'suspended' } }));
        return;
      }
      sendChatOk(res, 'from-sub1');
    });
    const subSrv2 = await startMockServer(async (req, res) => {
      await readBody(req);
      if (primaryMode === 'fail502') {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('Backup upstream http://127.0.0.1:9999 connection reset');
        return;
      }
      if (primaryMode === 'sub_ban') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'account_suspended', message: 'suspended' } }));
        return;
      }
      sendChatOk(res, 'from-sub2');
    });

    const { db, repo, runtime, identity, app, adminKey } = setupGateway();
    db.updateSystemSettings({ maxFailoverAttempts: 3 });

    const sub1 = repo.createChannel({
      name: 'Shield-Sub-1',
      providerPreset: 'codex-sub-relay',
      baseUrl: subSrv1.url,
      apiKey: 'sk-s1',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
      protectionPolicy: {
        preset: 'custom',
        maxActiveSessions: 5,
        minIntervalMs: 140,
        jitterMs: 0,
        maxInlineWaitMs: 600,
        guardPercent: 85,
        windows: { rolling5hMaxRequests: 100 },
      },
    });

    const userWallet = repo.createMember({
      name: 'User Wallet',
      totalCostLimitCny: 50,
    });
    const normalUser = await identity.createUser({
      username: 'sub-user',
      password: 'password123',
      role: 'user',
      walletMemberId: userWallet.id,
    });
    const { plaintextKey: userKey } = repo.createApiKey({
      name: 'User Key',
      memberId: userWallet.id,
      ownerUserId: normalUser.id,
    });

    // 1. Concurrent requests on single subscription_relay stagger via pre-acquire reservePacingWaitMs
    const [r1, r2] = await Promise.all([
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminKey}`,
          'content-type': 'application/json',
          'x-session-id': 'concurrent-stagger-sess',
        },
        body: JSON.stringify({
          model: 'gpt-5-codex',
          messages: [{ role: 'user', content: 'ping 1' }],
        }),
      }),
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminKey}`,
          'content-type': 'application/json',
          'x-session-id': 'concurrent-stagger-sess',
        },
        body: JSON.stringify({
          model: 'gpt-5-codex',
          messages: [{ role: 'user', content: 'ping 2' }],
        }),
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(arriveTimestamps).toHaveLength(2);
    expect(Math.abs(arriveTimestamps[1]! - arriveTimestamps[0]!)).toBeGreaterThanOrEqual(90);
    runtime.clearSubscriptionPacing(sub1.id);

    // 2. Sticky soft guard (95% <= util < 100%): still runs when sub1 is sole candidate, shifts while preserving sticky when idle cleaner peer exists
    for (let i = 0; i < 95; i += 1) {
      runtime.recordSubscriptionUsage(sub1.id, { tokens: 10, costCny: 0.001 });
    }
    const soleSoftRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
        'x-session-id': 'concurrent-stagger-sess',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'finish sticky 95%' }],
      }),
    });
    expect(soleSoftRes.status).toBe(200);
    runtime.clearSubscriptionPacing(sub1.id);

    const sub2 = repo.createChannel({
      name: 'Shield-Sub-2',
      providerPreset: 'codex-sub-relay',
      baseUrl: subSrv2.url,
      apiKey: 'sk-s2',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
      protectionPolicy: {
        preset: 'custom',
        maxActiveSessions: 5,
        minIntervalMs: 0,
        jitterMs: 0,
        maxInlineWaitMs: 600,
      },
    });
    const peerSoftRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
        'x-session-id': 'concurrent-stagger-sess',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'prefer cleaner peer' }],
      }),
    });
    expect(peerSoftRes.status).toBe(200);
    expect(decodeURIComponent(peerSoftRes.headers.get('x-flash-studio-channel') ?? '')).toBe(
      sub2.name,
    );
    expect(peerSoftRes.headers.get('x-flash-studio-sticky')).toBe('0');
    // Confirm original sticky session to sub1 was preserved (putting sub2 in brief cooldown resumes sub1 with sticky=1)
    runtime.markFailure(sub2.id, { statusCode: 429, error: 'brief cooldown', retryAfterMs: 5_000 });
    const preservedStickyRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
        'x-session-id': 'concurrent-stagger-sess',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'verify preserved sticky' }],
      }),
    });
    expect(preservedStickyRes.status).toBe(200);
    expect(preservedStickyRes.headers.get('x-flash-studio-sticky')).toBe('1');
    runtime.clearCooldown(sub2.id);

    // 3. Non-operator error sanitization on 502/stream failure hides internal upstream IP/URLs
    primaryMode = 'fail502';
    const user502 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'trigger 502' }],
      }),
    });
    expect(user502.status).toBe(502);
    const errText502 = await user502.text();
    expect(errText502).not.toContain('10.99.88.77');
    expect(errText502).not.toContain('127.0.0.1');

    // Clear sub1 window usage & cooldown, then test outage tracker excluding already-quarantined channels
    const sub3 = repo.createChannel({
      name: 'Already Quarantined Sibling 3',
      providerPreset: 'codex-sub-relay',
      baseUrl: subSrv2.url,
      apiKey: 'sk-s3',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
    });
    const sub4 = repo.createChannel({
      name: 'Already Quarantined Sibling 4',
      providerPreset: 'codex-sub-relay',
      baseUrl: subSrv2.url,
      apiKey: 'sk-s4',
      upstreamModel: 'gpt-5-codex',
      modelPatterns: ['gpt-5-codex'],
      protocols: ['openai-chat'],
      tier: 1,
    });
    repo.quarantineChannel(sub3.id, 'old');
    repo.quarantineChannel(sub4.id, 'old');
    runtime.clearCooldown(sub1.id);
    runtime.clearCooldown(sub2.id);

    // 4. With sub3 & sub4 already quarantined, active group total is 2 (< 3) so sub1/sub2 real 403 bans quarantine instead of suppressing!
    primaryMode = 'sub_ban';
    await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'ban check' }],
      }),
    });
    expect(repo.getChannelById(sub2.id)?.healthStatus).toBe('quarantined');
  });
});
