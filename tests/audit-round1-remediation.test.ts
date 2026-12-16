import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig, type ConfigOverrides } from '../server/config.js';
import {
  DEFAULT_SAFE_MODEL_PRICING,
  resolvePricingRule,
} from '../server/core/pricing.js';
import {
  DEFAULT_DEAD_LETTER_FILENAME,
  persistRequestLogWithRetryAndDeadLetter,
  replayDeadLetterRequestLogs,
} from '../server/core/proxy/dead-letter-logs.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearOutboundDnsCache,
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { createSilentWavBuffer } from '../server/protocols/audio-handler.js';
import { createStage6OpsRoutes } from '../server/routes/stage6-ops.js';

const tempDirs: string[] = [];
const activeDbs: FlashDatabase[] = [];
const activeServers: http.Server[] = [];

function createTestEnv(overrides: ConfigOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-audit-r1-'));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    dbPath: path.join(dir, 'test.db'),
    secret: 'audit-round1-secret-0123456789abcdef',
    host: '127.0.0.1',
    nodeEnv: 'development',
    allowInProcessLoopback: true,
    ...overrides,
  });
  const db = new FlashDatabase(config.dbPath);
  activeDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const app = createApp({
    config,
    db,
    startedAt: Date.now(),
    repo,
    identity,
    runtime,
  });
  return { dir, config, db, repo, identity, runtime, app };
}

async function startMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { server, baseUrl };
}

function enableMetrics(db: FlashDatabase): void {
  const cur = db.getSystemSettings();
  db.updateSystemSettings({
    observability: { ...cur.observability, metricsEnabled: true },
  });
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  clearOutboundDnsCache();
  vi.restoreAllMocks();
  for (const s of activeServers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const db of activeDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('Audit Round 1 Remediation (P0-A, P0-B, P1-A, P1-B, P2-1..4)', () => {
  it('P0-A: rejects multi-hop spoofed X-Forwarded-For in isLoopbackRequest and blocks passwordless /metrics in production or non-loopback host', async () => {
    // 1. Local dev loopback without password: multi-hop X-Forwarded-For with non-loopback hop MUST NOT bypass!
    const devEnv = createTestEnv({
      host: '127.0.0.1',
      nodeEnv: 'development',
    });
    enableMetrics(devEnv.db);

    // Clean loopback request works in dev when no password is configured
    const okDevChannels = await devEnv.app.request(
      'http://127.0.0.1/api/channels',
    );
    expect(okDevChannels.status).toBe(200);

    const okDevMetrics = await devEnv.app.request('http://127.0.0.1/metrics');
    expect(okDevMetrics.status).toBe(200);

    // Multi-hop spoofed XFF: external first hop + loopback last hop -> blocked!
    const spoofedFirst = await devEnv.app.request(
      'http://127.0.0.1/api/channels',
      {
        headers: { 'x-forwarded-for': '203.0.113.5, 127.0.0.1' },
      },
    );
    expect(spoofedFirst.status).toBe(403);
    expect(((await spoofedFirst.json()) as { error: string }).error).toBe(
      'admin_password_required',
    );

    // Multi-hop spoofed XFF: loopback first hop + external second hop -> ALSO blocked!
    const spoofedSecond = await devEnv.app.request(
      'http://127.0.0.1/api/channels',
      {
        headers: { 'x-forwarded-for': '127.0.0.1, 203.0.113.5' },
      },
    );
    expect(spoofedSecond.status).toBe(403);
    expect(((await spoofedSecond.json()) as { error: string }).error).toBe(
      'admin_password_required',
    );

    // Empty XFF header -> blocked!
    const emptyXff = await devEnv.app.request('http://127.0.0.1/api/channels', {
      headers: { 'x-forwarded-for': ' , ' },
    });
    expect(emptyXff.status).toBe(403);

    // Multi-hop spoofed XFF on /metrics -> 401!
    const spoofedMetrics = await devEnv.app.request(
      'http://127.0.0.1/metrics',
      {
        headers: { 'x-forwarded-for': '203.0.113.5, 127.0.0.1' },
      },
    );
    expect(spoofedMetrics.status).toBe(401);

    // All-loopback XFF hops -> still allowed in dev
    const allLoopbackXff = await devEnv.app.request(
      'http://127.0.0.1/metrics',
      {
        headers: { 'x-forwarded-for': '127.0.0.1, ::1' },
      },
    );
    expect(allLoopbackXff.status).toBe(200);

    // 2. Production env on 127.0.0.1 MUST reject passwordless /metrics & /metrics/otel
    const prodEnv = createTestEnv({
      host: '127.0.0.1',
      nodeEnv: 'production',
    });
    enableMetrics(prodEnv.db);
    const prodMetrics = await prodEnv.app.request('http://127.0.0.1/metrics');
    expect(prodMetrics.status).toBe(401);
    const prodOtel = await prodEnv.app.request('http://127.0.0.1/metrics/otel');
    expect(prodOtel.status).toBe(401);

    // 3. Non-loopback bind host (0.0.0.0) in dev MUST reject passwordless /metrics & /metrics/otel
    const bindAllEnv = createTestEnv({
      host: '0.0.0.0',
      nodeEnv: 'development',
    });
    enableMetrics(bindAllEnv.db);
    const bindAllMetrics = await bindAllEnv.app.request(
      'http://127.0.0.1/metrics',
    );
    expect(bindAllMetrics.status).toBe(401);
    const bindAllOtel = await bindAllEnv.app.request(
      'http://127.0.0.1/metrics/otel',
    );
    expect(bindAllOtel.status).toBe(401);
  });

  it('P0-B: blocks mustChangePassword=true on email auth, stage6-ops, and session /metrics while allowing exempt password-change/logout/status endpoints', async () => {
    const env = createTestEnv({ envAdminPassword: 'admin-secret-password' });
    enableMetrics(env.db);
    const curSettings = env.db.getSystemSettings();
    env.db.updateSystemSettings({
      featureFlags: { ...curSettings.featureFlags, merchantSelfService: true },
    });

    // Create operator with mustChangePassword=true and merchant ownership
    const opUser = await env.identity.createUser({
      username: 'force_op_user',
      password: 'temp-op-password',
      role: 'operator',
      mustChangePassword: true,
    });
    env.identity.createMerchant({
      name: 'Temp Merchant',
      ownerUserId: opUser.id,
      status: 'active',
    });

    const loginRes = await env.app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'force_op_user',
        password: 'temp-op-password',
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // 1. Blocked: /api/auth/email/start & /api/auth/email/confirm
    const emailStartRes = await env.app.request(
      'http://127.0.0.1/api/auth/email/start',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ email: 'attacker@example.com', purpose: 'bind' }),
      },
    );
    expect(emailStartRes.status).toBe(403);
    expect(((await emailStartRes.json()) as { error: string }).error).toBe(
      'password_change_required',
    );

    const emailConfirmRes = await env.app.request(
      'http://127.0.0.1/api/auth/email/confirm',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          email: 'attacker@example.com',
          code: '123456',
          purpose: 'bind',
        }),
      },
    );
    expect(emailConfirmRes.status).toBe(403);
    expect(((await emailConfirmRes.json()) as { error: string }).error).toBe(
      'password_change_required',
    );

    // Unauthenticated password reset email/start is NOT blocked by mustChangePassword middleware
    const anonEmailReset = await env.app.request(
      'http://127.0.0.1/api/auth/email/start',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.com', purpose: 'reset' }),
      },
    );
    expect(anonEmailReset.status).toBe(200);

    // 2. Blocked: stage6-ops merchant & operator endpoints (both via createApp and standalone mount)
    const stage6MerchantViaApp = await env.app.request(
      'http://127.0.0.1/api/merchant/reconciliation/export?format=json',
      { headers: { cookie } },
    );
    expect(stage6MerchantViaApp.status).toBe(403);
    expect(
      ((await stage6MerchantViaApp.json()) as { error: string }).error,
    ).toBe('password_change_required');

    const standaloneStage6 = createStage6OpsRoutes({
      db: env.db,
      repo: env.repo,
      identity: env.identity,
    });
    const standaloneMerchant = await standaloneStage6.request(
      'http://127.0.0.1/api/merchant/reconciliation/export?format=json',
      { headers: { cookie } },
    );
    expect(standaloneMerchant.status).toBe(403);
    expect(((await standaloneMerchant.json()) as { error: string }).error).toBe(
      'password_change_required',
    );

    const standaloneOp = await standaloneStage6.request(
      'http://127.0.0.1/api/reconciliation/export?format=json',
      { headers: { cookie } },
    );
    expect(standaloneOp.status).toBe(403);
    expect(((await standaloneOp.json()) as { error: string }).error).toBe(
      'password_change_required',
    );

    // 3. Blocked: /metrics and /metrics/otel with session cookie
    const metricsRes = await env.app.request('http://127.0.0.1/metrics', {
      headers: { cookie },
    });
    expect(metricsRes.status).toBe(403);
    expect(((await metricsRes.json()) as { error: string }).error).toBe(
      'password_change_required',
    );

    const otelRes = await env.app.request('http://127.0.0.1/metrics/otel', {
      headers: { cookie },
    });
    expect(otelRes.status).toBe(403);
    expect(((await otelRes.json()) as { error: string }).error).toBe(
      'password_change_required',
    );

    // 4. Exempt endpoints still work: /api/auth/me, /api/auth/status, /api/auth/logout, /api/auth/change-password
    expect(
      (await env.app.request('http://127.0.0.1/api/auth/me', { headers: { cookie } }))
        .status,
    ).toBe(200);
    expect(
      (
        await env.app.request('http://127.0.0.1/api/auth/status', {
          headers: { cookie },
        })
      ).status,
    ).toBe(200);

    // Test logout works on a separate session while mustChangePassword=true
    const login2 = await env.app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'force_op_user',
        password: 'temp-op-password',
      }),
    });
    const cookie2 = (login2.headers.get('set-cookie') ?? '').split(';')[0]!;
    const logoutRes = await env.app.request('http://127.0.0.1/api/auth/logout', {
      method: 'POST',
      headers: { cookie: cookie2 },
    });
    expect(logoutRes.status).toBe(200);

    // Change password succeeds and unblocks /metrics and stage6-ops
    const changeRes = await env.app.request(
      'http://127.0.0.1/api/auth/change-password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          currentPassword: 'temp-op-password',
          newPassword: 'new-strong-op-password',
        }),
      },
    );
    expect(changeRes.status).toBe(200);

    const unblockedMetrics = await env.app.request('http://127.0.0.1/metrics', {
      headers: { cookie },
    });
    expect(unblockedMetrics.status).toBe(200);

    const unblockedStage6 = await env.app.request(
      'http://127.0.0.1/api/merchant/reconciliation/export?format=json',
      { headers: { cookie } },
    );
    expect(unblockedStage6.status).toBe(200);
  });

  it('P1-A: caps non-stream omitted max_tokens to affordableOutTokens under 65,536 across protocols and prevents single/concurrent overrun while keeping rich & streaming requests unmutated', async () => {
    const env = createTestEnv();
    const seenPayloads: Array<{ path: string; body: Record<string, unknown> }> = [];

    const upstream = await startMockUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as Record<string, unknown>;
        const reqPath = req.url ?? '';
        seenPayloads.push({ path: reqPath, body: parsed });

        if (parsed.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_stream',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: 'ok' } }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Delay briefly so concurrent requests overlap in flight
        setTimeout(() => {
          if (reqPath.includes('/v1/responses')) {
            const cap =
              typeof parsed.max_output_tokens === 'number'
                ? parsed.max_output_tokens
                : 50;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'resp_1',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: 'ok' }],
                  },
                ],
                usage: {
                  input_tokens: 10,
                  output_tokens: Math.min(cap, 20),
                  total_tokens: 10 + Math.min(cap, 20),
                },
              }),
            );
            return;
          }
          if (reqPath.includes(':generateContent')) {
            const genCfg = parsed.generationConfig as
              | Record<string, unknown>
              | undefined;
            const cap =
              typeof genCfg?.maxOutputTokens === 'number'
                ? genCfg.maxOutputTokens
                : 50;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                candidates: [
                  {
                    content: { role: 'model', parts: [{ text: 'ok' }] },
                    finishReason: 'STOP',
                  },
                ],
                usageMetadata: {
                  promptTokenCount: 10,
                  candidatesTokenCount: Math.min(cap, 20),
                  totalTokenCount: 10 + Math.min(cap, 20),
                },
              }),
            );
            return;
          }
          if (reqPath.includes('/v1/messages')) {
            const cap =
              typeof parsed.max_tokens === 'number' ? parsed.max_tokens : 50;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
                usage: {
                  input_tokens: 10,
                  output_tokens: Math.min(cap, 20),
                },
              }),
            );
            return;
          }

          // OpenAI chat: simulate an upstream that always generates up to max_tokens (or 10,000 if uncapped!)
          const cap =
            typeof parsed.max_tokens === 'number' ? parsed.max_tokens : 10_000;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl_1',
              object: 'chat.completion',
              choices: [
                { index: 0, message: { role: 'assistant', content: 'ok' } },
              ],
              usage: {
                prompt_tokens: 10,
                completion_tokens: cap,
                total_tokens: 10 + cap,
              },
            }),
          );
        }, 40);
      });
    });

    // Claude Opus pricing: input 108/M, output 540/M
    env.repo.createChannel({
      name: 'Multi-Proto Opus',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-opus-test',
      upstreamModel: 'claude-opus-4-6',
      modelPatterns: ['claude-opus-4-6'],
      protocols: ['openai-chat', 'openai-responses', 'anthropic', 'gemini'],
      sourceType: 'official_payg',
    });

    // 1. Micro-wallet (¥0.05 on Opus -> affordableOutTokens ~88 tokens < 65,536)
    // Concurrent burst of 4 non-stream requests omitting max_tokens:
    // Only 1 should succeed (because it reserves all ~88 affordable tokens), others rejected 429,
    // and total spent MUST NOT exceed ¥0.05!
    const microWallet = env.repo.createMember({
      name: 'micro_burst_wallet',
      totalCostLimitCny: 0.05,
      enforceTotalCostLimit: true,
    });
    const microKey = env.repo.createApiKey({
      name: 'micro-burst-key',
      memberId: microWallet.id,
    }).plaintextKey;

    const burstResponses = await Promise.all(
      Array.from({ length: 4 }, () =>
        env.app.request('http://127.0.0.1/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${microKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-opus-4-6',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        }),
      ),
    );
    const burstStatuses = burstResponses.map((r) => r.status).sort();
    expect(burstStatuses.filter((s) => s === 200).length).toBe(1);
    expect(burstStatuses.filter((s) => s === 429).length).toBe(3);

    const chatPayload = seenPayloads.find((p) =>
      p.path.includes('/v1/chat/completions'),
    );
    expect(chatPayload).toBeDefined();
    expect(typeof chatPayload!.body.max_tokens).toBe('number');
    expect(chatPayload!.body.max_tokens as number).toBeGreaterThan(0);
    expect(chatPayload!.body.max_tokens as number).toBeLessThan(100);

    const microAfter = env.repo.getMemberById(microWallet.id)!;
    expect(microAfter.usedCostCny).toBeLessThanOrEqual(0.05 + 1e-6);

    // 2. Protocol-specific cap injection: openai-responses -> max_output_tokens, gemini -> generationConfig.maxOutputTokens
    const protoWallet = env.repo.createMember({
      name: 'proto_cap_wallet',
      totalCostLimitCny: 0.2,
      enforceTotalCostLimit: true,
    });
    const protoKey = env.repo.createApiKey({
      name: 'proto-cap-key',
      memberId: protoWallet.id,
    }).plaintextKey;

    const respApi = await env.app.request('http://127.0.0.1/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${protoKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-6',
        input: 'hello',
      }),
    });
    expect(respApi.status).toBe(200);
    const respPayload = seenPayloads.find((p) =>
      p.path.includes('/v1/responses'),
    );
    expect(typeof respPayload?.body.max_output_tokens).toBe('number');
    expect(respPayload!.body.max_output_tokens as number).toBeLessThan(400);

    const geminiApi = await env.app.request(
      'http://127.0.0.1/v1beta/models/claude-opus-4-6:generateContent',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': protoKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        }),
      },
    );
    expect(geminiApi.status).toBe(200);
    const geminiPayload = seenPayloads.find((p) =>
      p.path.includes(':generateContent'),
    );
    const gemGenCfg = geminiPayload?.body.generationConfig as
      | Record<string, unknown>
      | undefined;
    expect(typeof gemGenCfg?.maxOutputTokens).toBe('number');
    expect(gemGenCfg!.maxOutputTokens as number).toBeLessThan(400);

    const anthropicApi = await env.app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': protoKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-6',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(anthropicApi.status).toBe(200);
    const anthropicPayload = seenPayloads.find((p) =>
      p.path.includes('/v1/messages'),
    );
    expect(typeof anthropicPayload?.body.max_tokens).toBe('number');
    expect(anthropicPayload!.body.max_tokens as number).toBeLessThan(400);

    // 3. Streaming request on tight wallet MUST NOT inject max_tokens
    const streamPayloadStart = seenPayloads.length;
    const streamRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${protoKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-opus-4-6',
          stream: true,
          messages: [{ role: 'user', content: 'stream me' }],
        }),
      },
    );
    expect(streamRes.status).toBe(200);
    await streamRes.text();
    const streamSeen = seenPayloads[streamPayloadStart];
    expect(streamSeen).toBeDefined();
    expect('max_tokens' in streamSeen!.body).toBe(false);

    // 4. Sufficiently funded wallet (¥50 on Opus -> ~92,592 affordable tokens >= 65,536) MUST NOT inject max_tokens
    const richWallet = env.repo.createMember({
      name: 'rich_wallet',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const richKey = env.repo.createApiKey({
      name: 'rich-key',
      memberId: richWallet.id,
    }).plaintextKey;

    const richPayloadStart = seenPayloads.length;
    const richRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${richKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-opus-4-6',
          messages: [{ role: 'user', content: 'long answer' }],
        }),
      },
    );
    expect(richRes.status).toBe(200);
    const richSeen = seenPayloads[richPayloadStart];
    expect(richSeen).toBeDefined();
    expect('max_tokens' in richSeen!.body).toBe(false);
  });

  it('P1-B: redacts all secret formats in dead-letter NDJSON, makes omitted entry.id replay strictly idempotent, and propagates config.dataDir', async () => {
    const env = createTestEnv();
    const deadLetterPath = path.join(env.dir, DEFAULT_DEAD_LETTER_FILENAME);

    const insertSpy = vi
      .spyOn(env.repo, 'insertRequestLog')
      .mockImplementation(() => {
        const err = new Error(
          'SQLITE_BUSY while calling https://api.example.com/v1?key=AIzaSySuperSecretKey123456&api_key=sk-proj-abc123456&token=tok_secret_999&secret=sec_val_888 with Bearer my-bearer-jwt-token',
        ) as Error & { code: string };
        err.code = 'SQLITE_BUSY';
        throw err;
      });

    // Entry WITHOUT `id`, containing secrets in errorSummary and attemptTrace
    const res = persistRequestLogWithRetryAndDeadLetter(
      env.repo,
      {
        apiKeyId: null,
        channelId: null,
        clientProtocol: 'openai-chat',
        upstreamProtocol: 'openai-chat',
        translated: false,
        requestModel: 'gpt-4o',
        upstreamModel: 'gpt-4o',
        stream: false,
        statusCode: 502,
        outcome: 'error',
        attempts: 1,
        stickyHit: false,
        ttftMs: null,
        durationMs: 12,
        inputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        errorSummary:
          'Auth failed: Bearer leakedBearerToken999 fs-sk-clientSecret123 fs-admin-opSecret456 sk-ant-rawKey789 AIzaSyStandaloneGeminiKey99',
        attemptTrace: [
          {
            attempt: 1,
            channelId: 'ch_1',
            channelName: 'chan',
            upstreamProtocol: 'gemini',
            upstreamModel: 'gemini-2.5-pro',
            statusCode: 401,
            latencyMs: 10,
            ok: false,
            error:
              'POST https://generativelanguage.googleapis.com/v1beta?key=AIzaSyGeminiRawKey987654&token=tkn123&secret=s3cr3t&api_key=ak456 failed with sk-live-xyz987',
          },
        ],
      },
      { dataDir: env.dir, retryDelaysMs: [1] },
    );

    expect(res.persisted).toBe(false);
    expect(res.deadLettered).toBe(true);
    expect(fs.existsSync(deadLetterPath)).toBe(true);

    const rawNdjson = fs.readFileSync(deadLetterPath, 'utf8');
    // Assert zero raw secrets remain anywhere in dead-letter file
    for (const leaked of [
      'AIzaSySuperSecretKey123456',
      'sk-proj-abc123456',
      'tok_secret_999',
      'sec_val_888',
      'my-bearer-jwt-token',
      'leakedBearerToken999',
      'fs-sk-clientSecret123',
      'fs-admin-opSecret456',
      'sk-ant-rawKey789',
      'AIzaSyStandaloneGeminiKey99',
      'AIzaSyGeminiRawKey987654',
      'tkn123',
      's3cr3t',
      'ak456',
      'sk-live-xyz987',
    ]) {
      expect(rawNdjson).not.toContain(leaked);
    }
    expect(rawNdjson).toContain('Bearer [REDACTED]');
    expect(rawNdjson).toContain('fs-sk-[REDACTED]');
    expect(rawNdjson).toContain('fs-admin-[REDACTED]');
    expect(rawNdjson).toContain('sk-[REDACTED]');
    expect(rawNdjson).toContain('AIza[REDACTED]');
    expect(rawNdjson).not.toContain('[REDACTED]]');

    // Saved record MUST have a fixed `req_...` ID for idempotent replay
    const parsedLine = JSON.parse(rawNdjson.trim()) as {
      entry: { id?: string };
    };
    expect(parsedLine.entry.id).toMatch(/^req_[0-9a-f]{12}$/);

    // Duplicate the exact NDJSON line and replay -> strictly 1 row inserted, 2nd skipped!
    fs.writeFileSync(deadLetterPath, `${rawNdjson.trim()}\n${rawNdjson.trim()}\n`);
    insertSpy.mockRestore();

    const replay1 = replayDeadLetterRequestLogs(env.repo, deadLetterPath);
    expect(replay1).toEqual({ replayed: 1, skipped: 1, failed: 0 });
    const countRow = env.db.raw
      .prepare('SELECT COUNT(*) as cnt FROM request_logs WHERE id = ?')
      .get(parsedLine.entry.id!) as { cnt: number };
    expect(countRow.cnt).toBe(1);

    // Verify `dataDir` propagation in auth-budget.ts (expired key on /v1/chat/completions)
    // and gemini-routes.ts (expired key on /v1beta/models/...:generateContent)
    const expiredKey = env.repo.createApiKey({
      name: 'expired-dl-key',
      expiresAt: Date.now() - 10_000,
    }).plaintextKey;

    vi.spyOn(env.repo, 'insertRequestLog').mockImplementation(() => {
      throw new Error('disk full');
    });

    const expChat = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${expiredKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(expChat.status).toBe(401);

    const expGemini = await env.app.request(
      'http://127.0.0.1/v1beta/models/gemini-2.5-pro:generateContent',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': expiredKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        }),
      },
    );
    expect(expGemini.status).toBe(401);

    expect(fs.existsSync(deadLetterPath)).toBe(true);
    const dlLines = fs
      .readFileSync(deadLetterPath, 'utf8')
      .trim()
      .split('\n');
    expect(dlLines.length).toBe(2);
    const protos = dlLines.map(
      (l) => (JSON.parse(l) as { entry: { clientProtocol: string } }).entry.clientProtocol,
    );
    expect(protos).toEqual(['openai-chat', 'gemini']);
  });

  it('P2-1 & P2-2 & P2-4: probes redeem_code_usages for migration 0002, matches *o1* default pricing presets, and warns on short FLASH_STUDIO_SECRET', () => {
    // P2-1: Legacy DB with redeem_codes + redeem_code_usages and cleared schema_migrations
    const env = createTestEnv();
    env.db.raw.prepare('DELETE FROM schema_migrations WHERE id = ?').run(
      '0002_v090_user_workspace',
    );
    env.db.raw.exec('PRAGMA user_version = 1');
    env.db.close();

    // Re-open DB: probeApplied MUST detect redeem_code_usages and mark 0002 applied cleanly
    const reopened = new FlashDatabase(env.config.dbPath);
    activeDbs.push(reopened);
    const migRow = reopened.raw
      .prepare('SELECT id FROM schema_migrations WHERE id = ?')
      .get('0002_v090_user_workspace') as { id: string } | undefined;
    expect(migRow?.id).toBe('0002_v090_user_workspace');

    // P2-2: *o1*, *o1-mini*, *o1-pro* presets hit instead of low-price '*' fallback
    const o1Rule = resolvePricingRule('o1', 'o1', DEFAULT_SAFE_MODEL_PRICING);
    expect(o1Rule.pattern).toBe('*o1*');
    expect(o1Rule.inputPerM).toBe(108);
    expect(o1Rule.outputPerM).toBe(432);

    const o1DatedRule = resolvePricingRule(
      'openai/o1-2024-12-17',
      'openai/o1-2024-12-17',
      DEFAULT_SAFE_MODEL_PRICING,
    );
    expect(o1DatedRule.pattern).toBe('*o1*');

    const o1MiniRule = resolvePricingRule(
      'o1-mini',
      'o1-mini',
      DEFAULT_SAFE_MODEL_PRICING,
    );
    expect(o1MiniRule.pattern).toBe('*o1-mini*');
    expect(o1MiniRule.outputPerM).toBe(31.68);

    const o1ProRule = resolvePricingRule(
      'o1-pro',
      'o1-pro',
      DEFAULT_SAFE_MODEL_PRICING,
    );
    expect(o1ProRule.pattern).toBe('*o1-pro*');
    expect(o1ProRule.outputPerM).toBe(4320);

    // P2-4: Short FLASH_STUDIO_SECRET (< 16 chars) emits explicit security warning
    const prevSecret = process.env.FLASH_STUDIO_SECRET;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const shortDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-short-sec-'));
      tempDirs.push(shortDir);
      process.env.FLASH_STUDIO_SECRET = 'short123';
      const cfgDev = loadConfig({
        dataDir: shortDir,
        dbPath: ':memory:',
        nodeEnv: 'development',
      });
      expect(cfgDev.secretSource).toBe('file');
      expect(cfgDev.secret.length).toBeGreaterThanOrEqual(16);
      expect(
        warnSpy.mock.calls.some((args) => {
          const msg = args.join(' ');
          return msg.includes('FLASH_STUDIO_SECRET') && msg.includes('16');
        }),
      ).toBe(true);

      warnSpy.mockClear();
      const cfgProd = loadConfig({
        dataDir: shortDir,
        dbPath: ':memory:',
        nodeEnv: 'production',
      });
      expect(cfgProd.secretSource).toBe('file');
      expect(
        warnSpy.mock.calls.some((args) => {
          const msg = args.join(' ');
          return (
            msg.includes('FLASH_STUDIO_SECRET') &&
            msg.includes('16') &&
            msg.includes('生产环境')
          );
        }),
      ).toBe(true);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.FLASH_STUDIO_SECRET;
      } else {
        process.env.FLASH_STUDIO_SECRET = prevSecret;
      }
    }
  });

  it('P2-3: enforces maxDecompressedBytes on embeddings/rerank/audio and strict response limit on audio transcriptions', async () => {
    const env = createTestEnv({
      maxUpstreamResponseBytes: 32 * 1024,
      maxDecompressedResponseBytes: 64 * 1024,
    });

    const gzipBomb = zlib.gzipSync(Buffer.alloc(512 * 1024, 0x41));
    const oversizedPlainJson = JSON.stringify({
      text: 'x'.repeat(64 * 1024),
    });

    let audioMode: 'oversized-plain' | 'gzip-bomb' = 'oversized-plain';
    const upstream = await startMockUpstream((req, res) => {
      if (req.url?.includes('/audio/transcriptions')) {
        if (audioMode === 'gzip-bomb') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
          });
          res.end(gzipBomb);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(oversizedPlainJson);
        return;
      }
      // Embeddings & rerank return gzip bomb (512 KB decompressed > 64 KB limit)
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      });
      res.end(gzipBomb);
    });

    const ch = env.repo.createChannel({
      name: 'Bomb Upstream',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-bomb',
      upstreamModel: '*',
      modelPatterns: ['*'],
      protocols: [
        'openai-embeddings',
        'openai-rerank',
        'openai-audio-transcriptions',
      ],
      sourceType: 'official_payg',
    });
    const wallet = env.repo.createMember({
      name: 'bomb_wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const apiKey = env.repo.createApiKey({
      name: 'bomb-key',
      memberId: wallet.id,
    }).plaintextKey;

    // 1. Embeddings gzip bomb -> 502 response_too_large
    const embRes = await env.app.request('http://127.0.0.1/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'hello',
      }),
    });
    expect(embRes.status).toBe(502);
    expect(
      ((await embRes.json()) as { error?: { type?: string } }).error?.type,
    ).toBe('response_too_large');

    // 2. Rerank gzip bomb -> 502 response_too_large
    const rerankRes = await env.app.request('http://127.0.0.1/v1/rerank', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'bge-reranker-v2-m3',
        query: 'hello',
        documents: ['doc 1', 'doc 2'],
      }),
    });
    expect(rerankRes.status).toBe(502);
    expect(
      ((await rerankRes.json()) as { error?: { type?: string } }).error?.type,
    ).toBe('response_too_large');

    // 3a. Audio transcription oversized plain response (> maxUpstreamResponseBytes=32KB) -> 502 response_too_large (strict, not truncated)
    const wavBuf = createSilentWavBuffer(100);
    const makeAudioForm = () => {
      const form = new FormData();
      form.append('model', 'whisper-1');
      form.append(
        'file',
        new Blob([new Uint8Array(wavBuf)], { type: 'audio/wav' }),
        'sample.wav',
      );
      return form;
    };
    audioMode = 'oversized-plain';
    const asrRes = await env.app.request(
      'http://127.0.0.1/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}` },
        body: makeAudioForm(),
      },
    );
    expect(asrRes.status).toBe(502);
    expect(
      ((await asrRes.json()) as { error?: { type?: string } }).error?.type,
    ).toBe('response_too_large');

    // 3b. Audio transcription gzip bomb (> maxDecompressedResponseBytes=64KB) -> 502 response_too_large
    audioMode = 'gzip-bomb';
    const asrBombRes = await env.app.request(
      'http://127.0.0.1/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}` },
        body: makeAudioForm(),
      },
    );
    expect(asrBombRes.status).toBe(502);
    expect(
      ((await asrBombRes.json()) as { error?: { type?: string } }).error?.type,
    ).toBe('response_too_large');

    expect(env.runtime.getActiveCount(ch.id)).toBe(0);
    expect(env.runtime.getMemberPendingMicro(wallet.id)).toBe(0);
  });
});
