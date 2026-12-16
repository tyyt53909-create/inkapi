import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import {
  metricsCollector,
  resetMetricsCollector,
} from '../server/core/metrics-collector.js';
import { AlertNotifier } from '../server/core/notifier.js';
import {
  persistRequestLogWithRetryAndDeadLetter,
  resolveDeadLetterPath,
} from '../server/core/proxy/dead-letter-logs.js';
import {
  GatewayRateLimiter,
  TokenBucketRateLimiter,
} from '../server/core/rate-limiter.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
} from '../server/db/sqlite.js';
import { SESSION_COOKIE_NAME } from '../server/routes/auth.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(prefix = 'flash-m2a-stab-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; hits: () => number }> {
  let hitCount = 0;
  const server = http.createServer((req, res) => {
    hitCount += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  openServers.push(server);
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, hits: () => hitCount };
}

function createHarness() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const notifier = new AlertNotifier(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    notifier,
    startedAt: Date.now() - 5_000,
  });
  return { dataDir, config, db, repo, identity, runtime, notifier, app };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  resetMetricsCollector();
  vi.restoreAllMocks();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Milestone 2A: Rate Limiter, Active Idle Prober, Refund Reversal & Metrics Overhaul', () => {
  it('1. cold-starts & upgrades legacy v11 DB idempotently to v12 (0012_m2a_rate_limits) preserving existing data', () => {
    const dir = createTempDir('flash-m2a-mig-');
    const dbPath = path.join(dir, 'v11-upgrade.sqlite');
    const db1 = new FlashDatabase(dbPath);
    const repo1 = new FlashRepository(db1, 'test-secret-0123456789abcdef');
    const mem = repo1.createMember({ name: 'legacy-member', totalCostLimitCny: 20 });
    const key = repo1.createApiKey({ name: 'legacy-key', memberId: mem.id });
    db1.close();

    // Simulate legacy v11 DB without v12 columns/migration record
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DELETE FROM schema_migrations WHERE id = '0012_m2a_rate_limits';
      ALTER TABLE api_keys DROP COLUMN tpm_limit;
      ALTER TABLE members DROP COLUMN rpm_limit;
      ALTER TABLE members DROP COLUMN tpm_limit;
      PRAGMA user_version = 11;
    `);
    raw.close();

    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    const migrations = db2.listAppliedMigrations();
    expect(migrations.map((m) => m.id)).toContain('0012_m2a_rate_limits');

    const repo2 = new FlashRepository(db2, 'test-secret-0123456789abcdef');
    const loadedMem = repo2.getMemberById(mem.id)!;
    const loadedKey = repo2.getApiKeyById(key.record.id)!;
    expect(loadedMem.name).toBe('legacy-member');
    expect(loadedMem.rpmLimit).toBeNull();
    expect(loadedMem.tpmLimit).toBeNull();
    expect(loadedKey.name).toBe('legacy-key');
    expect(loadedKey.tpmLimit).toBeNull();

    // Reopen again -> 100% idempotent
    db2.close();
    const db3 = new FlashDatabase(dbPath);
    openDbs.push(db3);
    expect(db3.listAppliedMigrations()).toEqual(migrations);
  });

  it('2. enforces dual-dimension (sub-Key + Wallet) RPM/TPM token-bucket limits with Retry-After, flash_guide, post-response TPM settle & CRUD validation', async () => {
    // 2a. Unit test token bucket burst, refill, reconciliation & bounded eviction
    const tb = new TokenBucketRateLimiter({ maxBuckets: 20 });
    const t0 = 1_000_000;
    expect(tb.tryConsume('k1', 2, 1, t0).allowed).toBe(true);
    expect(tb.tryConsume('k1', 2, 1, t0).allowed).toBe(true);
    const blocked = tb.tryConsume('k1', 2, 1, t0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
    // Refill after 30s -> 1 token available again
    expect(tb.tryConsume('k1', 2, 1, t0 + 30_000).allowed).toBe(true);

    // Bounded memory eviction when exceeding maxBuckets
    for (let i = 0; i < 30; i += 1) {
      tb.tryConsume(`evict_${i}`, 10, 1, t0 + i * 10);
    }
    expect(tb.size).toBeLessThanOrEqual(20);

    // GatewayRateLimiter post-response TPM reconciliation
    const gl = new GatewayRateLimiter();
    const g1 = gl.tryConsumeProxyQuota({
      apiKeyId: 'k_tpm',
      keyRpmLimit: null,
      keyTpmLimit: 200,
      memberId: 'm_tpm',
      memberName: 'WalletTpm',
      memberRpmLimit: null,
      memberTpmLimit: 200,
      estimatedInputTokens: 50,
      now: t0,
    });
    expect(g1.allowed).toBe(true);
    if (g1.allowed) {
      // Actual total = 190 tokens (delta +140) -> only 10 tokens left
      g1.settleActualTokens(190, t0 + 100);
    }
    const g2 = gl.tryConsumeProxyQuota({
      apiKeyId: 'k_tpm',
      keyRpmLimit: null,
      keyTpmLimit: 200,
      memberId: 'm_tpm',
      memberName: 'WalletTpm',
      memberRpmLimit: null,
      memberTpmLimit: 200,
      estimatedInputTokens: 50,
      now: t0 + 200,
    });
    expect(g2.allowed).toBe(false);
    if (!g2.allowed) {
      expect(g2.dimension).toBe('tpm');
      expect(g2.retryAfterSec).toBeGreaterThanOrEqual(1);
    }

    // 2b. E2E proxy & CRUD API tests
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_rl',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: 'alpha beta gamma delta '.repeat(26),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 105, total_tokens: 125 },
        }),
      );
    });

    const env = createHarness();
    env.repo.createChannel({
      name: 'RateLimit Upstream',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-rl',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      visibility: 'public',
    });

    // Create member wallet with RPM=2, TPM=150 via POST /api/members
    const createMemRes = await env.app.request('http://127.0.0.1/api/members', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'rl-wallet',
        totalCostLimitCny: 100,
        rpmLimit: 2,
        tpmLimit: 150,
      }),
    });
    expect(createMemRes.status).toBe(201);
    const memJson = (await createMemRes.json()) as {
      member: { id: string; rpmLimit: number; tpmLimit: number };
    };
    expect(memJson.member.rpmLimit).toBe(2);
    expect(memJson.member.tpmLimit).toBe(150);

    // Self-service user bound to wallet cannot set sub-key RPM > wallet RPM
    const rlUser = await env.identity.createUser({
      username: 'rl_user',
      passwordHash: await hashPassword('UserPass!123'),
      role: 'user',
      walletMemberId: memJson.member.id,
    });
    const userCookie = `${SESSION_COOKIE_NAME}=${env.identity.createSession({ userId: rlUser.id }).rawToken}`;
    const exceedRes = await env.app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: userCookie,
      },
      body: JSON.stringify({ name: 'too-fast', rpmLimit: 5 }),
    });
    expect(exceedRes.status).toBe(400);

    // Valid stricter sub-key created via /api/me/keys
    const selfKeyRes = await env.app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: userCookie,
      },
      body: JSON.stringify({ name: 'strict-key', rpmLimit: 2, tpmLimit: 150 }),
    });
    expect(selfKeyRes.status).toBe(201);
    const selfKeyJson = (await selfKeyRes.json()) as {
      key: { id: string; rpmLimit: number; tpmLimit: number };
      plaintextKey: string;
    };
    expect(selfKeyJson.key.rpmLimit).toBe(2);
    expect(selfKeyJson.key.tpmLimit).toBe(150);

    // Request 1 succeeds and settles 120 actual tokens -> 30 TPM remaining
    const r1 = await env.app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${selfKeyJson.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'short prompt' }],
      }),
    });
    expect(r1.status).toBe(200);

    // Request 2 with ~50 input tokens exceeds remaining 30 TPM -> 429 + Retry-After + flash_guide
    const r2 = await env.app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${selfKeyJson.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'token '.repeat(45) }],
      }),
    });
    expect(r2.status).toBe(429);
    expect(Number(r2.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const r2Body = (await r2.json()) as {
      error: { type: string; flash_guide: { code: string } };
    };
    expect(r2Body.error.type).toBe('rate_limit_error');
    expect(r2Body.error.flash_guide.code).toBe('err_key_tpm_limit');

    // Wallet-level RPM limit across a second key with null key limits
    const secondKey = env.repo.createApiKey({
      name: 'wallet-bounded-key',
      memberId: memJson.member.id,
      ownerUserId: rlUser.id,
    });
    // Relax TPM on wallet and tighten wallet rpmLimit=1; w1 consumes the 1 remaining token, w2 hits wallet RPM limit
    env.repo.updateMember(memJson.member.id, { rpmLimit: 1, tpmLimit: null });
    const w1 = await env.app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secondKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(w1.status).toBe(200);

    const w2 = await env.app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secondKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi again' }],
      }),
    });
    expect(w2.status).toBe(429);
    expect(Number(w2.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const w2Body = (await w2.json()) as {
      error: { flash_guide: { code: string } };
    };
    expect(w2Body.error.flash_guide.code).toBe('err_member_rpm_limit');
  });

  it('3. runs active idle channel health probing with global outage protection, single-channel cooldown & disabled toggle', async () => {
    const healthySrv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }));
    });
    let failMode = true;
    const flakySrv = await startMockServer((_req, res) => {
      if (failMode) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'service unavailable' }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }));
      }
    });
    const secondFailSrv = await startMockServer((_req, res) => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad gateway' }));
    });

    const env = createHarness();
    const chHealthy = env.repo.createChannel({
      name: 'Idle Healthy',
      providerPreset: 'custom',
      baseUrl: healthySrv.baseUrl,
      apiKey: 'sk-h',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });
    const chFlaky = env.repo.createChannel({
      name: 'Idle Flaky',
      providerPreset: 'custom',
      baseUrl: flakySrv.baseUrl,
      apiKey: 'sk-f',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });

    // Configure activeHealthProbe via PATCH /api/settings
    const patchRes = await env.app.request('http://127.0.0.1/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        activeHealthProbe: {
          enabled: false,
          intervalSec: 60,
          idleThresholdSec: 120,
          maxChannelsPerTick: 4,
          consecutiveFailuresToCooldown: 2,
        },
      }),
    });
    expect(patchRes.status).toBe(200);

    const maint = new BackgroundMaintenance(
      env.db,
      env.repo,
      env.runtime,
      env.notifier,
      env.dataDir,
    );

    // When disabled -> skipped, 0 hits
    const skippedRes = await maint.runActiveIdleProbePass(Date.now(), {
      force: true,
    });
    expect(skippedRes.skipped).toBe(true);
    expect(healthySrv.hits()).toBe(0);
    expect(flakySrv.hits()).toBe(0);

    // Enable active probing
    env.db.updateSystemSettings({ activeHealthProbe: { enabled: true } });

    // Pass 1: 1 healthy + 1 failed (50% failure, NOT >50%) -> streak=1, not cooled yet
    const t1 = Date.now() + 120_000;
    const pass1 = await maint.runActiveIdleProbePass(t1, { force: true });
    expect(pass1.skipped).toBe(false);
    expect(pass1.probedCount).toBe(2);
    expect(pass1.healthyCount).toBe(1);
    expect(pass1.failedCount).toBe(1);
    expect(pass1.globalOutageDetected).toBe(false);
    expect(pass1.cooledChannelIds).toEqual([]);
    expect(env.runtime.isInCooldown(chFlaky.id, t1)).toBe(false);

    // Pass 2 (after intervalSec): 2nd consecutive failure -> chFlaky enters controlled cooldown!
    const t2 = t1 + 65_000;
    const pass2 = await maint.runActiveIdleProbePass(t2, { force: true });
    expect(pass2.cooledChannelIds).toEqual([chFlaky.id]);
    expect(env.runtime.isInCooldown(chFlaky.id, t2)).toBe(true);
    expect(env.runtime.isInCooldown(chHealthy.id, t2)).toBe(false);

    // Global outage protection: add 2 failing channels (disable healthy) -> 2/2 fail -> NO cooldown!
    env.repo.updateChannel(chHealthy.id, { enabled: false });
    env.runtime.markSuccess(chFlaky.id); // clear cooldown
    const chFail2 = env.repo.createChannel({
      name: 'Idle Fail 2',
      providerPreset: 'custom',
      baseUrl: secondFailSrv.baseUrl,
      apiKey: 'sk-f2',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });
    env.db.updateSystemSettings({
      activeHealthProbe: { consecutiveFailuresToCooldown: 1 },
    });

    const t3 = t2 + 120_000;
    const outagePass = await maint.runActiveIdleProbePass(t3, { force: true });
    expect(outagePass.probedCount).toBe(2);
    expect(outagePass.failedCount).toBe(2);
    expect(outagePass.globalOutageDetected).toBe(true);
    expect(outagePass.cooledChannelIds).toEqual([]);
    expect(env.runtime.isInCooldown(chFlaky.id, t3)).toBe(false);
    expect(env.runtime.isInCooldown(chFail2.id, t3)).toBe(false);
    failMode = false;
  });

  it('4. reverses hourly_stats.cost_cny atomically and idempotently on complaint refund arbitration (P2-1)', async () => {
    const env = createHarness();
    const buyerWallet = env.repo.createMember({
      name: 'buyer-refund-wallet',
      totalCostLimitCny: 50,
    });
    const buyerUser = await env.identity.createUser({
      username: 'buyer_refund',
      passwordHash: await hashPassword('BuyerPass!123'),
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const buyerCookie = `${SESSION_COOKIE_NAME}=${env.identity.createSession({ userId: buyerUser.id }).rawToken}`;
    const buyerKey = env.repo.createApiKey({
      name: 'buyer-refund-key',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
    });

    const ch = env.repo.createChannel({
      name: 'Refund Test Channel',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-ref',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      visibility: 'public',
    });

    const reqId = env.repo.insertRequestLog({
      apiKeyId: buyerKey.record.id,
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
      ttftMs: 100,
      durationMs: 300,
      inputTokens: 100_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
      costCny: 0.45,
    });

    const getHourlyCost = () => {
      const row = env.db.raw
        .prepare('SELECT COALESCE(SUM(cost_cny), 0) AS total FROM hourly_stats')
        .get() as { total: number };
      return Number(row.total);
    };

    const costBefore = getHourlyCost();
    expect(costBefore).toBeGreaterThan(0);

    // File complaint as buyer (POST /api/complaints)
    const fileRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: buyerCookie,
      },
      body: JSON.stringify({
        requestId: reqId,
        reasonCode: 'garbled_or_truncated',
        userEvidence: 'truncated output',
      }),
    });
    expect(fileRes.status).toBe(201);
    const complaintId = (
      (await fileRes.json()) as { complaint: { id: string } }
    ).complaint.id;

    // Resolve with upheld_refund_1x -> hourly_stats.cost_cny reversed to 0 & matches ledger net charge
    const resolve1 = await env.app.request(
      `http://127.0.0.1/api/complaints/${complaintId}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'upheld_refund_1x',
          resolutionNote: 'verified truncated output',
        }),
      },
    );
    expect(resolve1.status).toBe(200);
    const costAfter = getHourlyCost();
    expect(costAfter).toBe(0);

    // Double-entry ledger net usage for this request is also 0
    const ledgerNet = env.db.raw
      .prepare(
        `SELECT ROUND(COALESCE(SUM(amount_cny), 0), 6) AS net
         FROM ledger_entries
         WHERE request_id = ? AND account_type = 'wallet'`,
      )
      .get(reqId) as { net: number };
    expect(Number(ledgerNet.net)).toBe(0);

    // Repeat resolution attempt -> 409 already_resolved, hourly_stats stays 0 (strictly idempotent)
    const resolve2 = await env.app.request(
      `http://127.0.0.1/api/complaints/${complaintId}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'upheld_refund_1x',
          resolutionNote: 'duplicate call',
        }),
      },
    );
    expect(resolve2.status).toBe(409);
    expect(getHourlyCost()).toBe(0);
  });

  it('5. serves /metrics without scanning request_logs and emits all 7 runtime/histogram metric families (P2-2)', async () => {
    const env = createHarness();
    env.db.updateSystemSettings({
      observability: {
        metricsEnabled: true,
        metricsBearerToken: 'prom-m2a-secret-token',
      },
    });

    const ch = env.repo.createChannel({
      name: 'Metrics Channel',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-m',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });
    const key = env.repo.createApiKey({ name: 'metrics-key' });

    // Record real request log (populates hourly_stats + TTFT/TPOT histograms + rolling counters)
    env.repo.insertRequestLog({
      apiKeyId: key.record.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: true,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 180,
      durationMs: 1180,
      inputTokens: 400,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 0.012,
    });

    // Simulate a SQLite BUSY retry + dead-letter queue line + budget reserve attempts/failures
    const dlPath = resolveDeadLetterPath(env.dataDir);
    let failCount = 0;
    const busyRepo = {
      insertRequestLog: () => {
        failCount += 1;
        throw Object.assign(new Error('SQLITE_BUSY: database is locked'), {
          code: 'ERR_SQLITE_ERROR',
        });
      },
    } as unknown as FlashRepository;
    const dlRes = persistRequestLogWithRetryAndDeadLetter(
      busyRepo,
      {
        channelId: ch.id,
        clientProtocol: 'openai-chat',
        upstreamProtocol: 'openai-chat',
        translated: false,
        requestModel: 'deepseek-v4.1-flash',
        upstreamModel: 'deepseek-v4.1-flash',
        stream: false,
        statusCode: 500,
        outcome: 'error',
        attempts: 1,
        stickyHit: false,
        ttftMs: null,
        durationMs: 10,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      },
      { deadLetterPath: dlPath, retryDelaysMs: [1] },
    );
    expect(dlRes.deadLettered).toBe(true);
    expect(failCount).toBe(2);

    metricsCollector.recordBudgetReserveAttempt(true);
    metricsCollector.recordBudgetReserveAttempt(false);

    // Spy on db.raw.prepare during /metrics scrape to prove ZERO request_logs queries!
    const preparedSqls: string[] = [];
    const origPrepare = env.db.raw.prepare.bind(env.db.raw);
    vi.spyOn(env.db.raw, 'prepare').mockImplementation((sql: string) => {
      preparedSqls.push(sql);
      return origPrepare(sql);
    });

    const res = await env.app.request('http://127.0.0.1/metrics', {
      headers: { authorization: 'Bearer prom-m2a-secret-token' },
    });
    expect(res.status).toBe(200);
    const body = await res.text();

    // Must NOT scan raw request_logs table!
    expect(
      preparedSqls.some((sql) => /\bFROM\s+request_logs\b/i.test(sql)),
    ).toBe(false);
    expect(
      preparedSqls.some((sql) => /\bFROM\s+hourly_stats\b/i.test(sql)),
    ).toBe(true);

    // All 7 new Prometheus metric families present & accurate
    expect(body).toContain('# TYPE flash_studio_ttft_ms histogram');
    expect(body).toContain('flash_studio_ttft_ms_count 1');
    expect(body).toContain('flash_studio_ttft_ms_sum 180');

    expect(body).toContain('# TYPE flash_studio_tpot_ms histogram');
    expect(body).toContain('flash_studio_tpot_ms_count 1');
    expect(body).toContain('flash_studio_tpot_ms_sum 20'); // (1180 - 180) / 50 = 20ms/tok

    expect(body).toContain('# TYPE flash_studio_event_loop_lag_ms gauge');
    expect(body).toContain('flash_studio_event_loop_lag_ms{stat="p50"}');
    expect(body).toContain('flash_studio_event_loop_lag_ms{stat="p95"}');
    expect(body).toContain('flash_studio_event_loop_lag_ms{stat="p99"}');
    expect(body).toContain('flash_studio_event_loop_lag_ms{stat="max"}');

    expect(body).toContain('# TYPE flash_studio_sqlite_write_duration_ms histogram');
    expect(body).toContain('flash_studio_sqlite_busy_retries_total 1');

    expect(body).toContain('flash_studio_budget_reserve_attempts_total 2');
    expect(body).toContain('flash_studio_budget_reserve_failures_total 1');

    expect(body).toContain('flash_studio_dead_letter_queue_size 1');

    expect(body).toContain('flash_studio_ledger_zero_sum_ok 1');
    expect(body).toContain('flash_studio_ledger_zero_sum_checked_at_seconds ');

    // Second scrape within 60s uses cached ledger zero-sum (does not re-query ledger_entries)
    preparedSqls.length = 0;
    const res2 = await env.app.request('http://127.0.0.1/metrics', {
      headers: { authorization: 'Bearer prom-m2a-secret-token' },
    });
    expect(res2.status).toBe(200);
    expect(
      preparedSqls.some((sql) => /\bFROM\s+ledger_entries\b/i.test(sql)),
    ).toBe(false);
  });
});
