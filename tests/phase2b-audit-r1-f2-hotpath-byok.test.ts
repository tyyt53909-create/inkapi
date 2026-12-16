import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  computeHourlyStatsSeries,
  HOURLY_STATS_TRIGGER_SQL,
} from '../server/core/hourly-stats.js';
import type { AlertEventPayload, AlertNotifier } from '../server/core/notifier.js';
import { getOrgCascadeLeaseManager } from '../server/core/orgs/budget-cascade.js';
import { getBeijingMonthKey } from '../server/core/orgs/types.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { createStreamLeaseExtender } from '../server/core/proxy/budget-estimator.js';
import {
  replayDeadLetterRequestLogs,
  writeDeadLetterRequestLog,
} from '../server/core/proxy/dead-letter-logs.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
  resolveAndPinOutboundUrl,
  validateUpstreamBaseUrl,
  validateUpstreamBaseUrlWithDns,
} from '../server/core/ssrf.js';
import { decryptSecret, encryptSecret } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { getOrgBillingRepository } from '../server/db/org-billing-repo.js';
import { getOrgByokRepository } from '../server/db/org-byok-repo.js';
import { getOrgRepository } from '../server/db/org-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { runVersionedMigrations } from '../server/db/sqlite/migrations.js';
import {
  P2B_AUDIT_R1_HOURLY_STATS_BYOK_TRIGGER_ID,
  probeP2bHourlyStatsByokTriggerApplied,
} from '../server/db/sqlite/migrations-p2b-orgs.js';
import {
  buildMultipartAudioBody,
  createSilentWavBuffer,
} from '../server/protocols/audio-helpers.js';
import { buildBuyerUsageStats } from '../server/routes/me-stats.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];
const openRuntimes: RuntimeState[] = [];

function createTempDir(prefix = 'flash-p2b-r1-f2-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: Buffer,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; hits: () => number; resetHits: () => void }> {
  let hitCount = 0;
  const server = http.createServer(async (req, res) => {
    hitCount += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    await handler(req, res, Buffer.concat(chunks));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return {
    baseUrl,
    hits: () => hitCount,
    resetHits: () => {
      hitCount = 0;
    },
  };
}

function createNotifierSpy(): {
  notifier: AlertNotifier;
  events: AlertEventPayload[];
} {
  const events: AlertEventPayload[] = [];
  const notifier = {
    notify(payload: AlertEventPayload) {
      events.push(payload);
    },
  } as unknown as AlertNotifier;
  return { notifier, events };
}

function setupEnv(opts?: { notifier?: AlertNotifier }) {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash.db');
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'p2b-r1-f2-hotpath-secret-0123456789abcdef',
    adminPassword: 'AdminPassword123!',
  });
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    publicModelId: 'deepseek-chat',
    verification: {
      ...db.getSystemSettings().verification,
      enabled: false,
      tokenAuditEnabled: false,
      companionSampleRate: 0,
    },
    modelPricing: [
      {
        pattern: 'deepseek-*',
        label: 'Test DeepSeek',
        inputPerM: 10,
        cacheReadPerM: 1,
        cacheWritePerM: 10,
        outputPerM: 10,
        offPeakDiscount: false,
      },
      {
        pattern: 'cheap-micro-*',
        label: 'Test Sub-Micro Model',
        inputPerM: 0.2,
        cacheReadPerM: 0.02,
        cacheWritePerM: 0.2,
        outputPerM: 0.2,
        offPeakDiscount: false,
      },
      {
        pattern: '*',
        label: 'Test Catch-All',
        inputPerM: 10,
        cacheReadPerM: 1,
        cacheWritePerM: 10,
        outputPerM: 10,
        offPeakDiscount: false,
      },
    ],
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  openRuntimes.push(runtime);
  const app = createApp({
    config,
    db,
    startedAt: Date.now(),
    repo,
    identity,
    runtime,
    notifier: opts?.notifier,
  });
  return { dataDir, dbPath, config, db, repo, identity, runtime, app };
}

async function createUser(
  env: ReturnType<typeof setupEnv>,
  username: string,
  walletCny: number,
  role: 'user' | 'operator' = 'user',
  walletEnabled = true,
) {
  const member = env.repo.createMember({
    name: `wallet_${username}`,
    totalCostLimitCny: walletCny,
    enforceTotalCostLimit: true,
    enabled: walletEnabled,
  });
  const user = await env.identity.createUser({
    username,
    displayName: username,
    password: 'Password123!',
    role,
    walletMemberId: member.id,
    mustChangePassword: false,
  });
  return { userId: user.id, walletId: member.id };
}

function createOrgWithProject(
  env: ReturnType<typeof setupEnv>,
  ownerUserId: string,
  opts: {
    name: string;
    slug: string;
    walletMicroCny: number;
    byokStrategy?: 'byok_only' | 'byok_first' | 'platform_fallback';
    monthlyBudgetMicroCny?: number | null;
  },
) {
  const orgRepo = getOrgRepository(env.db);
  const org = orgRepo.createOrg({
    name: opts.name,
    slug: opts.slug,
    ownerUserId,
    byokStrategy: opts.byokStrategy ?? 'platform_fallback',
    monthlyBudgetMicroCny: opts.monthlyBudgetMicroCny ?? null,
  });
  if (opts.walletMicroCny > 0) {
    env.db.raw
      .prepare(
        'UPDATE organizations SET wallet_balance_micro_cny = ? WHERE id = ?',
      )
      .run(opts.walletMicroCny, org.id);
  }
  const project = orgRepo.createProject({
    orgId: org.id,
    name: 'Core Project',
    monthlyBudgetMicroCny: null,
  });
  return { orgId: org.id, projectId: project.id };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openRuntimes.length > 0) {
    try {
      openRuntimes.pop()!.close();
    } catch {
      // ignore
    }
  }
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
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('Phase 2B Audit Round 1 (B-F2): Hotpath Billing Snapshot, BYOK Redaction/Isolation, Audio/Lease & SSRF/Crypto', () => {
  it('1. [P0-4] settles org_wallet, 3-layer buckets, and zero-sum ledger even when API key is deleted mid-stream and during dead-letter replay', async () => {
    const env = setupEnv();
    const alice = await createUser(env, 'alice_p04', 50);
    const { orgId, projectId } = createOrgWithProject(env, alice.userId, {
      name: 'P04 Org',
      slug: 'p04-org',
      walletMicroCny: 100_000_000, // ¥100
      byokStrategy: 'platform_fallback',
    });

    let releaseStream!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let resumeUpstream!: () => void;
    const gate = new Promise<void>((resolve) => {
      resumeUpstream = resolve;
    });

    const upstream = await startMockServer(async (_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_p04_1',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: 'hello ' }, finish_reason: null }],
        })}\n\n`,
      );
      releaseStream();
      await gate;
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_p04_1',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: 'world' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 100_000,
            completion_tokens: 100_000,
            total_tokens: 200_000,
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const platCh = env.repo.createChannel({
      name: 'Platform DeepSeek',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-plat-p04-123456',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    const mintedOrgKey = env.repo.createApiKey({
      name: 'Ephemeral Org Key',
      ownerUserId: alice.userId,
      orgId,
      orgProjectId: projectId,
      priceMultiplier: 1.5, // ¥2 base * 1.5 = ¥3.00
    });

    const respPromise = env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mintedOrgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    await streamStarted;
    // Attacker deletes the API key mid-stream!
    expect(env.repo.deleteApiKey(mintedOrgKey.record.id)).toBe(true);
    expect(env.repo.getApiKeyById(mintedOrgKey.record.id)).toBeUndefined();

    resumeUpstream();
    const resp = await respPromise;
    expect(resp.status).toBe(200);
    const bodyText = await resp.text();
    expect(bodyText).toContain('world');

    // Verify org_wallet was still charged ¥3.00 (3_000_000 micro-CNY)
    const orgAfter = getOrgRepository(env.db).getOrgById(orgId)!;
    expect(orgAfter.walletBalanceMicroCny).toBe(97_000_000);
    expect(orgAfter.usedMicroCny).toBe(3_000_000);

    // Verify all 3 monthly usage buckets recorded ¥3.00
    const billingRepo = getOrgBillingRepository(env.db);
    const monthKey = getBeijingMonthKey();
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'org', orgId).spentMicroCny).toBe(3_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'project', projectId).spentMicroCny).toBe(3_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'member', alice.userId).spentMicroCny).toBe(3_000_000);

    // Verify ledger debited org_wallet:<orgId> and zero-sum sentinel passes
    const ledgerRow = env.db.raw
      .prepare(
        `SELECT account_type, account_id, amount_cny FROM ledger_entries WHERE account_type = 'org_wallet' AND account_id = ?`,
      )
      .get(orgId) as { account_type: string; account_id: string; amount_cny: number } | undefined;
    expect(ledgerRow?.amount_cny).toBe(-3);

    // Part 1B: Dead-letter replay after BOTH Org key and Personal key are deleted
    const mintedPersonalKey = env.repo.createApiKey({
      name: 'Ephemeral Personal Key',
      ownerUserId: alice.userId,
      memberId: alice.walletId,
      priceMultiplier: 2.0,
    });
    const deadLetterPath = path.join(env.dataDir, 'p04-replay.ndjson');
    writeDeadLetterRequestLog(
      {
        id: 'req_dl_org_p04',
        apiKeyId: mintedOrgKey.record.id, // already deleted!
        orgId,
        orgProjectId: projectId,
        ownerUserId: alice.userId,
        walletMemberId: null,
        priceMultiplier: 1.5,
        channelId: platCh.id,
        clientProtocol: 'openai-chat',
        upstreamProtocol: 'openai-chat',
        translated: false,
        requestModel: 'deepseek-chat',
        upstreamModel: 'deepseek-chat',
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
        outputTokens: 100_000,
      },
      new Error('SQLITE_BUSY'),
      { deadLetterPath },
    );
    writeDeadLetterRequestLog(
      {
        id: 'req_dl_personal_p04',
        apiKeyId: mintedPersonalKey.record.id,
        orgId: null,
        orgProjectId: null,
        ownerUserId: alice.userId,
        walletMemberId: alice.walletId,
        priceMultiplier: 2.0,
        channelId: platCh.id,
        clientProtocol: 'openai-chat',
        upstreamProtocol: 'openai-chat',
        translated: false,
        requestModel: 'deepseek-chat',
        upstreamModel: 'deepseek-chat',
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
        outputTokens: 100_000,
      },
      new Error('SQLITE_BUSY'),
      { deadLetterPath },
    );

    // Delete personal key BEFORE replay
    expect(env.repo.deleteApiKey(mintedPersonalKey.record.id)).toBe(true);

    const replayRes = replayDeadLetterRequestLogs(env.repo, deadLetterPath);
    expect(replayRes).toEqual({ replayed: 2, skipped: 0, failed: 0 });

    // Org wallet charged another ¥3.00 (total ¥6.00)
    const orgFinal = getOrgRepository(env.db).getOrgById(orgId)!;
    expect(orgFinal.walletBalanceMicroCny).toBe(94_000_000);
    expect(orgFinal.usedMicroCny).toBe(6_000_000);
    expect(billingRepo.getMonthlyBucket(orgId, monthKey, 'member', alice.userId).spentMicroCny).toBe(6_000_000);

    // Personal wallet charged ¥4.00 (¥2 base * 2.0 snapshot multiplier)
    const personalWalletAfter = env.repo.getMemberById(alice.walletId)!;
    expect(personalWalletAfter.usedCostCny).toBeCloseTo(4.0, 5);

    const sentinel = runLedgerReconciliationCheck({ db: env.db });
    expect(sentinel.ledgerSumMicro).toBe(0);
  });

  it('2. [P1-4] unconditionally redacts BYOK secrets & URLs across all 4 protocols (even for operators) and never triggers platform notifier', async () => {
    const spy = createNotifierSpy();
    const env = setupEnv({ notifier: spy.notifier });
    const operator = await createUser(env, 'op_p14', 100, 'operator');
    const regularUser = await createUser(env, 'user_p14', 100, 'user');
    const { orgId } = createOrgWithProject(env, operator.userId, {
      name: 'BYOK Redact Org',
      slug: 'byok-redact-org',
      walletMicroCny: 0,
      byokStrategy: 'byok_only',
    });
    getOrgRepository(env.db).addOrInviteMember({
      orgId,
      targetUserId: regularUser.userId,
      role: 'member',
      invitedBy: operator.userId,
    });

    const secretByokKey = 'sk-byok-ultra-secret-99887766';
    let byokBaseUrl = '';
    const failingUpstream = await startMockServer((req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            type: 'authentication_error',
            message: `Invalid API key ${secretByokKey} when calling ${byokBaseUrl}${req.url ?? ''}`,
          },
        }),
      );
    });
    byokBaseUrl = failingUpstream.baseUrl;

    const byokRepo = getOrgByokRepository(env.db, env.config.secret);
    byokRepo.createByokChannel({
      orgId,
      name: 'Tenant BYOK All Protocols',
      providerPreset: 'custom',
      baseUrl: byokBaseUrl,
      apiKey: secretByokKey,
      protocols: [
        'openai-chat',
        'openai-embeddings',
        'openai-rerank',
        'openai-audio-speech',
        'openai-audio-transcriptions',
      ],
      models: ['*'],
      enabled: true,
    });

    const opKey = env.repo.createApiKey({
      name: 'Op Org Key',
      ownerUserId: operator.userId,
      orgId,
    });
    const userKey = env.repo.createApiKey({
      name: 'User Org Key',
      ownerUserId: regularUser.userId,
      orgId,
    });

    for (const activeKey of [opKey.plaintextKey, userKey.plaintextKey]) {
      for (const ch of byokRepo.listEnabledByokChannelsForRouting(orgId)) {
        env.runtime.markSuccess(ch.id);
      }

      // 1) Chat completions
      const chatRes = await env.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${activeKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(chatRes.status).toBe(401);
      const chatText = await chatRes.text();
      expect(chatText).not.toContain(secretByokKey);
      expect(chatText).not.toContain(byokBaseUrl);

      // Clear cooldown via fresh runtime cooldown reset (or direct DB/state)
      for (const ch of byokRepo.listEnabledByokChannelsForRouting(orgId)) {
        env.runtime.markSuccess(ch.id);
      }

      // 2) Embeddings
      const embRes = await env.app.request('/v1/embeddings', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${activeKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'text-embedding-3-small',
          input: 'redact check',
        }),
      });
      expect(embRes.status).toBe(401);
      const embText = await embRes.text();
      expect(embText).not.toContain(secretByokKey);
      expect(embText).not.toContain(byokBaseUrl);

      for (const ch of byokRepo.listEnabledByokChannelsForRouting(orgId)) {
        env.runtime.markSuccess(ch.id);
      }

      // 3) Rerank
      const rerankRes = await env.app.request('/v1/rerank', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${activeKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'bge-reranker-v2-m3',
          query: 'hello',
          documents: ['doc a', 'doc b'],
        }),
      });
      expect(rerankRes.status).toBe(401);
      const rerankText = await rerankRes.text();
      expect(rerankText).not.toContain(secretByokKey);
      expect(rerankText).not.toContain(byokBaseUrl);

      for (const ch of byokRepo.listEnabledByokChannelsForRouting(orgId)) {
        env.runtime.markSuccess(ch.id);
      }

      // 4) Audio speech
      const audioRes = await env.app.request('/v1/audio/speech', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${activeKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'tts-1',
          input: 'hello audio',
          voice: 'alloy',
        }),
      });
      expect(audioRes.status).toBe(401);
      const audioText = await audioRes.text();
      expect(audioText).not.toContain(secretByokKey);
      expect(audioText).not.toContain(byokBaseUrl);

      for (const ch of byokRepo.listEnabledByokChannelsForRouting(orgId)) {
        env.runtime.markSuccess(ch.id);
      }
    }

    // Verify SQLite request_logs (error_summary & attempt_trace_json) have 0 plaintext secret or URL leaks
    const logRows = env.db.raw
      .prepare('SELECT error_summary, attempt_trace_json FROM request_logs')
      .all() as Array<{ error_summary: string; attempt_trace_json: string }>;
    expect(logRows.length).toBeGreaterThanOrEqual(8);
    let sawRedactedMarker = false;
    for (const row of logRows) {
      expect(row.error_summary).not.toContain(secretByokKey);
      expect(row.error_summary).not.toContain(byokBaseUrl);
      expect(row.attempt_trace_json).not.toContain(secretByokKey);
      expect(row.attempt_trace_json).not.toContain(byokBaseUrl);
      if (
        row.error_summary.includes('[REDACTED_KEY]') &&
        row.error_summary.includes('[REDACTED_URL]')
      ) {
        sawRedactedMarker = true;
      }
    }
    expect(sawRedactedMarker).toBe(true);

    // Zero platform operational alerts triggered by tenant BYOK failures!
    expect(spy.events).toHaveLength(0);
  });

  it('3. [P1-5 + P2-2] isolates BYOK zero-cost logs from fallback cost recomputation, hourly_stats trigger (0019), and personal me-stats', async () => {
    const env = setupEnv();

    // 3A: Simulate pre-0019 DB with legacy hourly_stats trigger and verify idempotent upgrade migration 0019
    env.db.raw.exec(
      HOURLY_STATS_TRIGGER_SQL.replace(
        "COALESCE(NEW.channel_id, NEW.byok_channel_id, '')",
        "COALESCE(NEW.channel_id, '')",
      ),
    );
    env.db.raw
      .prepare('DELETE FROM schema_migrations WHERE id = ?')
      .run(P2B_AUDIT_R1_HOURLY_STATS_BYOK_TRIGGER_ID);
    expect(probeP2bHourlyStatsByokTriggerApplied(env.db.raw)).toBe(false);

    runVersionedMigrations(env.db);
    expect(probeP2bHourlyStatsByokTriggerApplied(env.db.raw)).toBe(true);

    // 3B: BYOK zero-cost requests must NOT trigger api-keys-repo fallback recomputation or false 429 daily cap
    const bob = await createUser(env, 'bob_p15', 100);
    const { orgId } = createOrgWithProject(env, bob.userId, {
      name: 'BYOK Isolation Org',
      slug: 'byok-iso-org',
      walletMicroCny: 50_000_000,
      byokStrategy: 'byok_only',
    });

    const byokUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_byok_iso',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: {
            prompt_tokens: 100_000,
            prompt_tokens_details: { cached_tokens: 80_000 },
            completion_tokens: 100_000,
            total_tokens: 200_000,
          },
        }),
      );
    });

    const byokCh = getOrgByokRepository(env.db, env.config.secret).createByokChannel({
      orgId,
      name: 'Bob BYOK',
      providerPreset: 'custom',
      baseUrl: byokUpstream.baseUrl,
      apiKey: 'sk-bob-byok-123456',
      protocols: ['openai-chat'],
      models: ['deepseek-chat'],
      enabled: true,
    });

    const orgKey = env.repo.createApiKey({
      name: 'Org Key Tight Daily Cap',
      ownerUserId: bob.userId,
      orgId,
      enforceDailyCostLimit: true,
      dailyCostSoftLimitCny: 0.01, // ¥0.01 cap — would 429 on 2nd call if BYOK ¥2.00 were recomputed!
    });

    // Note: pre-flight reserves estimated cost against key daily cap if enforceDailyCostLimit is on;
    // test with a ¥5.00 daily cap and 3 calls (¥2.00 * 3 = ¥6.00 > ¥5.00 if falsely recomputed!)
    env.repo.updateApiKey(orgKey.record.id, { dailyCostSoftLimitCny: 5.0 });

    for (let i = 0; i < 3; i += 1) {
      const r = await env.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${orgKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: `byok call ${i}` }],
        }),
      });
      expect(r.status).toBe(200);
    }

    // Use a fresh FlashRepository instance to force cold SQL aggregation in api-keys-repo
    const coldRepo = new FlashRepository(env.db, env.config.secret);
    expect(coldRepo.getApiKeyTodayEstimatedCost(orgKey.record.id).estimatedCostCny).toBe(0);
    expect(coldRepo.getApiKeyTodayCostMap().get(orgKey.record.id)?.estimatedCostCny ?? 0).toBe(0);

    // Verify hourly_stats trigger recorded `byok_*` channel_id (NOT '')
    const hsByokRow = env.db.raw
      .prepare('SELECT channel_id, requests, cost_cny FROM hourly_stats WHERE api_key_id = ?')
      .get(orgKey.record.id) as { channel_id: string; requests: number; cost_cny: number } | undefined;
    expect(hsByokRow?.channel_id).toBe(byokCh.id);
    expect(hsByokRow?.requests).toBe(3);
    expect(hsByokRow?.cost_cny).toBe(0);

    // Verify computeHourlyStatsSeries excludes byok_% from platform cost/savings
    const series = computeHourlyStatsSeries(env.db, 24);
    const totalSeriesBaseline = series.points.reduce((s, p) => s + p.baselineCostCny, 0);
    const totalSeriesSaved = series.points.reduce((s, p) => s + p.totalSavedCny, 0);
    expect(totalSeriesBaseline).toBe(0);
    expect(totalSeriesSaved).toBe(0);

    // 3C: Verify personal me-stats strictly excludes BOTH Org platform logs AND BYOK logs
    const platCh = env.repo.createChannel({
      name: 'Platform Main',
      providerPreset: 'custom',
      baseUrl: byokUpstream.baseUrl,
      apiKey: 'sk-plat-p15-123456',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });
    const personalKey = env.repo.createApiKey({
      name: 'Bob Personal Key',
      ownerUserId: bob.userId,
      memberId: bob.walletId,
    });
    // Insert 1 Org platform log (with clamped_drift) and 1 Personal platform log
    env.repo.insertRequestLog({
      apiKeyId: orgKey.record.id,
      orgId,
      ownerUserId: bob.userId,
      channelId: platCh.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-chat',
      upstreamModel: 'deepseek-chat',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 100_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 0,
      outputTokens: 10_000,
      platformInputTokens: 100_000,
      platformOutputTokens: 10_000,
      usageAuditStatus: 'clamped_drift',
    });
    env.repo.insertRequestLog({
      apiKeyId: personalKey.record.id,
      ownerUserId: bob.userId,
      walletMemberId: bob.walletId,
      channelId: platCh.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-chat',
      upstreamModel: 'deepseek-chat',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 10_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 10_000,
    });

    const meStats = buildBuyerUsageStats({
      db: env.db,
      ownerUserId: bob.userId,
      days: 7,
    });
    expect(meStats.totals.requests).toBe(1);
    expect(meStats.byKey.map((k) => k.keyId)).toEqual([personalKey.record.id]);
    expect(meStats.savings.cacheSavedCny).toBe(0);
    expect(meStats.savings.bpeClampedCount).toBe(0);
  });

  it('4. [P1-7] isolates Org audio preflight & stream lease from personal wallet and blocks 1-token sub-micro free lease bypass', async () => {
    const env = setupEnv();
    // User has 0 personal wallet balance (and even disabled personal wallet!)
    const carol = await createUser(env, 'carol_p17', 0, 'user', false);
    const { orgId } = createOrgWithProject(env, carol.userId, {
      name: 'Audio & Stream Org',
      slug: 'audio-stream-org',
      walletMicroCny: 50_000_000, // ¥50
      byokStrategy: 'platform_fallback',
    });

    const audioAndSseUpstream = await startMockServer(async (req, res) => {
      if (req.url?.includes('/audio/transcriptions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: 'hello from org audio' }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
      });
      const chunkText = 'word '.repeat(500); // > 2048 tokens across chunks to trigger stream lease extension
      for (let i = 0; i < 6; i += 1) {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl_p17_sse',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: chunkText }, finish_reason: null }],
          })}\n\n`,
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_p17_sse',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 4000, total_tokens: 5000 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    env.repo.createChannel({
      name: 'Platform Audio + Chat',
      providerPreset: 'custom',
      baseUrl: audioAndSseUpstream.baseUrl,
      apiKey: 'sk-plat-p17-123456',
      upstreamModel: '*',
      modelPatterns: ['*'],
      protocols: ['openai-chat', 'openai-audio-transcriptions'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    const orgKey = env.repo.createApiKey({
      name: 'Carol Org Key',
      ownerUserId: carol.userId,
      orgId,
    });

    // 4A: Audio transcription succeeds using org_wallet even though personal wallet is 0 and disabled
    const multipart = buildMultipartAudioBody({
      fileBuffer: createSilentWavBuffer(),
      fileName: 'clip.wav',
      fileMimeType: 'audio/wav',
      model: 'whisper-1',
    });
    const audioRes = await env.app.request('/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${orgKey.plaintextKey}`,
        'content-type': multipart.contentType,
      },
      body: new Uint8Array(multipart.body),
    });
    expect(audioRes.status).toBe(200);
    const audioJson = (await audioRes.json()) as { text?: string };
    expect(audioJson.text).toBe('hello from org audio');
    expect(env.repo.getMemberById(carol.walletId)!.usedCostCny).toBe(0);
    expect(getOrgRepository(env.db).getOrgById(orgId)!.usedMicroCny).toBeGreaterThan(0);

    // 4B: Org streaming lease extension never touches personal wallet and releases all leases cleanly
    const sseRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${orgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        messages: [{ role: 'user', content: 'stream long output' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    await sseRes.text();
    expect(env.runtime.getMemberPendingMicro(carol.walletId)).toBe(0);
    expect(env.runtime.getKeyPendingMicro(orgKey.record.id)).toBe(0);
    expect(getOrgCascadeLeaseManager(env.runtime).getActiveLeaseCount()).toBe(0);

    // 4C: 1-Token sub-micro-CNY streaming lease bypass blocked (minDeltaMicro >= 1)
    const dave = await createUser(env, 'dave_submicro', 0.000003); // exactly 3 micro-CNY!
    const daveKey = env.repo.createApiKey({
      name: 'Dave Tight Key',
      ownerUserId: dave.userId,
      memberId: dave.walletId,
    });
    const daveMember = env.repo.getMemberById(dave.walletId)!;
    const createdReservations: string[] = [];
    const extender = createStreamLeaseExtender({
      repo: env.repo,
      runtime: env.runtime,
      settings: env.db.getSystemSettings(),
      apiKeyRecord: daveKey.record,
      member: daveMember,
      effectiveModelForCheck: 'cheap-micro-v1',
      reservationId: '',
      initialReservedOutputTokens: 10,
      hasMemberTotalCostHardLimit: true,
      hasMemberDailyCostHardLimit: false,
      hasKeyTotalCostHardLimit: false,
      hasKeyDailyCostHardLimit: false,
      effectiveKeyDailyCostLimit: null,
      hasMonthlyCostHardLimit: false,
      onWalletReservationCreated: (id) => createdReservations.push(id),
    });

    // 3 micro-CNY allows at most 3 single-token extensions (1 micro-CNY each), 4th MUST be rejected!
    expect(
      extender({
        observedOutputTokens: 11,
        actualUpstreamModel: 'cheap-micro-v1',
        compoundMultiplier: 1,
      }).ok,
    ).toBe(true);
    expect(createdReservations.length).toBe(1);
    expect(env.runtime.getMemberPendingMicro(dave.walletId)).toBe(1);

    expect(
      extender({
        observedOutputTokens: 12,
        actualUpstreamModel: 'cheap-micro-v1',
        compoundMultiplier: 1,
      }).ok,
    ).toBe(true);
    expect(env.runtime.getMemberPendingMicro(dave.walletId)).toBe(2);

    expect(
      extender({
        observedOutputTokens: 13,
        actualUpstreamModel: 'cheap-micro-v1',
        compoundMultiplier: 1,
      }).ok,
    ).toBe(true);
    expect(env.runtime.getMemberPendingMicro(dave.walletId)).toBe(3);

    const fourth = extender({
      observedOutputTokens: 14,
      actualUpstreamModel: 'cheap-micro-v1',
      compoundMultiplier: 1,
    });
    expect(fourth.ok).toBe(false);
    for (const resId of createdReservations) {
      env.runtime.releasePendingCost(resId);
    }
  });

  it('5. [P2-4 & P2-6] waives org_wallet gate for matching byok_first, blocks anomalous SSRF baseUrls, and enforces AES-256-GCM IV/Tag lengths', async () => {
    const env = setupEnv();
    const eve = await createUser(env, 'eve_p24', 0);
    const { orgId } = createOrgWithProject(env, eve.userId, {
      name: 'BYOK First Zero Wallet Org',
      slug: 'byok-first-zero-org',
      walletMicroCny: 0, // zero platform balance!
      byokStrategy: 'byok_first',
    });

    const byokUpstream = await startMockServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_byok_first_ok',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `served:${req.headers.authorization}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
      );
    });
    const platUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_plat_should_not_hit',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'plat' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
      );
    });

    const byokCh = getOrgByokRepository(env.db, env.config.secret).createByokChannel({
      orgId,
      name: 'Eve BYOK DeepSeek',
      providerPreset: 'custom',
      baseUrl: byokUpstream.baseUrl,
      apiKey: 'sk-eve-byok-123456',
      protocols: ['openai-chat'],
      models: ['deepseek-chat'],
      enabled: true,
    });
    env.repo.createChannel({
      name: 'Platform Catch-All',
      providerPreset: 'custom',
      baseUrl: platUpstream.baseUrl,
      apiKey: 'sk-plat-p24-123456',
      upstreamModel: '*',
      modelPatterns: ['*'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    const eveOrgKey = env.repo.createApiKey({
      name: 'Eve Org Key',
      ownerUserId: eve.userId,
      orgId,
    });

    // 5A-1: Matching BYOK model succeeds even with org_wallet = 0!
    const okRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${eveOrgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'hello byok_first' }],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(byokUpstream.hits()).toBe(1);
    expect(platUpstream.hits()).toBe(0);

    // 5A-2: Non-BYOK model requires platform fallback -> blocked with 402 org_wallet_insufficient
    const noByokModelRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${eveOrgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet',
        messages: [{ role: 'user', content: 'needs platform' }],
      }),
    });
    expect(noByokModelRes.status).toBe(402);
    expect(platUpstream.hits()).toBe(0);

    // 5A-3: When BYOK channel is unavailable/cooling, platform fallback is blocked with 402 (never hits platform!)
    env.runtime.markFailure(byokCh.id, {
      statusCode: 503,
      error: 'simulated BYOK outage',
      retryAfterMs: 60_000,
    });
    const coolingRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${eveOrgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'fallback blocked' }],
      }),
    });
    expect(coolingRes.status).toBe(402);
    expect(platUpstream.hits()).toBe(0);

    // 5B: SSRF baseUrl validation rejects userinfo, query string, and hash; full outbound URL still allows Gemini ?key=
    expect(validateUpstreamBaseUrl('https://user:pass@api.openai.com/v1').ok).toBe(false);
    expect(validateUpstreamBaseUrl('https://user@api.openai.com/v1').ok).toBe(false);
    expect(validateUpstreamBaseUrl('https://api.openai.com/v1?foo=bar').ok).toBe(false);
    expect(validateUpstreamBaseUrl('https://api.openai.com/v1#section').ok).toBe(false);
    expect(validateUpstreamBaseUrl('https://api.openai.com/v1').ok).toBe(true);

    const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];
    expect(
      (
        await validateUpstreamBaseUrlWithDns('https://api.openai.com/v1?key=abc', {
          dnsLookup: publicDns,
          allowQuery: false,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateUpstreamBaseUrlWithDns('https://api.openai.com/v1#frag', {
          dnsLookup: publicDns,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateUpstreamBaseUrlWithDns('https://user:pass@api.openai.com/v1', {
          dnsLookup: publicDns,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await resolveAndPinOutboundUrl(
          'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=test',
          { dnsLookup: publicDns },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await resolveAndPinOutboundUrl(
          'https://user:pass@generativelanguage.googleapis.com/v1beta/models?key=test',
          { dnsLookup: publicDns },
        )
      ).ok,
    ).toBe(false);

    // 5C: AES-256-GCM decryptSecret strictly enforces 12-byte IV & 16-byte AuthTag
    const master = 'crypto-hardening-secret';
    const validCipher = encryptSecret('top-secret-api-key', master);
    expect(decryptSecret(validCipher, master)).toBe('top-secret-api-key');

    const [, , ivHex, tagHex, dataHex] = validCipher.split(':');
    // Short IV (8 bytes)
    expect(() =>
      decryptSecret(`enc:v1:${ivHex!.slice(0, 16)}:${tagHex}:${dataHex}`, master),
    ).toThrow(/IV or auth tag length/);
    // Long IV (16 bytes)
    expect(() =>
      decryptSecret(`enc:v1:${ivHex}00112233:${tagHex}:${dataHex}`, master),
    ).toThrow(/IV or auth tag length/);
    // Short AuthTag (12 bytes / truncated tag attack)
    expect(() =>
      decryptSecret(`enc:v1:${ivHex}:${tagHex!.slice(0, 24)}:${dataHex}`, master),
    ).toThrow(/IV or auth tag length/);
    // Malformed non-hex tag
    expect(() =>
      decryptSecret(`enc:v1:${ivHex}:${'z'.repeat(32)}:${dataHex}`, master),
    ).toThrow(/hex encoding/);
  });
});
