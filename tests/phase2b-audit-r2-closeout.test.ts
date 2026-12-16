import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { buildCacheStats } from '../server/core/cache-stats.js';
import { queryHourlyBucketRowsSince } from '../server/core/hourly-stats.js';
import type { AlertEventPayload, AlertNotifier } from '../server/core/notifier.js';
import { resolveKeyScopedChannelEntries } from '../server/core/quota-billing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
  validateUpstreamBaseUrlWithDns,
} from '../server/core/ssrf.js';
import { decryptSecret, encryptSecret } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { getOrgByokRepository } from '../server/db/org-byok-repo.js';
import { getOrgRepository } from '../server/db/org-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import {
  buildMultipartAudioBody,
  createSilentWavBuffer,
} from '../server/protocols/audio-helpers.js';
import {
  buildDailyReportSummary,
  buildOverviewPayload,
} from '../server/routes/stats/overview-report.js';
import { OrgMembersPanel } from '../web/src/components/orgs/OrgMembersPanel';
import { OrgWorkspaceTab } from '../web/src/components/orgs/OrgWorkspaceTab';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];
const openRuntimes: RuntimeState[] = [];

function createTempDir(prefix = 'flash-p2b-r2-'): string {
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
): Promise<{
  baseUrl: string;
  hits: () => number;
  resetHits: () => void;
  bodies: () => unknown[];
}> {
  let hitCount = 0;
  const capturedBodies: unknown[] = [];
  const server = http.createServer(async (req, res) => {
    hitCount += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buf = Buffer.concat(chunks);
    try {
      capturedBodies.push(JSON.parse(buf.toString('utf8')));
    } catch {
      capturedBodies.push(buf.toString('utf8'));
    }
    await handler(req, res, buf);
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
    bodies: () => capturedBodies,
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
    secret: 'p2b-r2-closeout-secret-0123456789abcdef',
    adminPassword: 'AdminPassword123!',
  });
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    publicModelId: 'gpt-4o',
    verification: {
      ...db.getSystemSettings().verification,
      enabled: false,
      tokenAuditEnabled: false,
      companionSampleRate: 0,
    },
    modelPricing: [
      {
        pattern: 'gpt-4o*',
        label: 'GPT-4o Test',
        inputPerM: 20,
        cacheReadPerM: 2,
        cacheWritePerM: 20,
        outputPerM: 80,
        offPeakDiscount: false,
      },
      {
        pattern: '*',
        label: 'Catch-All Test',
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
  walletCny = 100,
  role: 'user' | 'operator' = 'user',
) {
  const wallet = env.repo.createMember({
    name: `${username} Wallet`,
    totalCostLimitCny: walletCny,
    enforceTotalCostLimit: true,
    enabled: true,
  });
  const user = await env.identity.createUser({
    username,
    displayName: username,
    password: 'UserPassword123!',
    role,
    walletMemberId: wallet.id,
    mustChangePassword: false,
  });
  const loginRes = await env.app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'UserPassword123!' }),
  });
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  return { userId: user.id, walletId: wallet.id, cookie };
}

function createOrgWithBalance(
  env: ReturnType<typeof setupEnv>,
  ownerUserId: string,
  opts: {
    name: string;
    slug: string;
    walletMicroCny: number;
    byokStrategy: 'byok_first' | 'byok_only' | 'platform_fallback';
  },
) {
  const orgRepo = getOrgRepository(env.db);
  const org = orgRepo.createOrg({
    name: opts.name,
    slug: opts.slug,
    ownerUserId,
    byokStrategy: opts.byokStrategy,
  });
  if (opts.walletMicroCny !== 0) {
    env.db.raw
      .prepare('UPDATE organizations SET wallet_balance_micro_cny = ? WHERE id = ?')
      .run(opts.walletMicroCny, org.id);
  }
  const project = orgRepo.createProject({
    orgId: org.id,
    name: 'Core',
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
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 2B Audit Round 2 Closeout (4xP1 + 4xP2)', () => {
  it('P1-R1: tightens non-stream max_tokens on byok_first failover to platform, rejects tiny-balance failover with 402, and preserves zero-wallet BYOK & streaming', async () => {
    const env = setupEnv();
    const owner = await createUser(env, 'p1r1_owner', 50);

    // 1A: Small positive org_wallet (2,000 microCNY = ¥0.002) with non-stream request lacking max_tokens.
    // On BYOK 502 failover -> platform channel receives a tightened max_tokens cap and NEVER overdraws org_wallet!
    const { orgId: orgTightId } = createOrgWithBalance(env, owner.userId, {
      name: 'Tight Failover Org',
      slug: 'tight-failover-org',
      walletMicroCny: 2_000,
      byokStrategy: 'byok_first',
    });

    let failByok = true;
    const byokSrv = await startMockServer((_req, res) => {
      if (failByok) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'BYOK transient outage' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_byok_ok',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'from-byok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
      );
    });

    const platSrv = await startMockServer((_req, res, rawBody) => {
      const reqJson = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
      if (reqJson.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ id: 'chatcmpl_s', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }
      const maxOut = Number(reqJson.max_tokens ?? reqJson.max_completion_tokens ?? 10_000);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_plat_capped',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'capped' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 4, completion_tokens: maxOut, total_tokens: 4 + maxOut },
        }),
      );
    });

    getOrgByokRepository(env.db, env.config.secret).createByokChannel({
      orgId: orgTightId,
      name: 'Org BYOK Primary',
      providerPreset: 'custom',
      baseUrl: byokSrv.baseUrl,
      apiKey: 'sk-byok-p1r1-111111',
      protocols: ['openai-chat'],
      models: ['gpt-4o'],
      enabled: true,
    });
    env.repo.createChannel({
      name: 'Platform Fallback',
      providerPreset: 'custom',
      baseUrl: platSrv.baseUrl,
      apiKey: 'sk-plat-p1r1-111111',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    const keyTight = env.repo.createApiKey({
      name: 'Tight Org Key',
      ownerUserId: owner.userId,
      orgId: orgTightId,
    });

    const failoverRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyTight.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'short prompt' }],
      }),
    });
    expect(failoverRes.status).toBe(200);
    expect(platSrv.hits()).toBe(1);
    const forwardedToPlat = platSrv.bodies()[0] as Record<string, unknown>;
    expect(typeof forwardedToPlat.max_tokens).toBe('number');
    expect(Number(forwardedToPlat.max_tokens)).toBeGreaterThanOrEqual(1);
    expect(Number(forwardedToPlat.max_tokens)).toBeLessThan(200);
    const balAfterFailover = getOrgRepository(env.db).getOrgById(orgTightId)!.walletBalanceMicroCny;
    expect(balAfterFailover).toBeGreaterThanOrEqual(0);

    // 1B: Tiny positive org_wallet (1 microCNY, cannot cover input + 1 output token) ->
    // BYOK fails (502), platform failover is aborted with 402 org_wallet_insufficient (0 platform hits!)
    const { orgId: orgTinyId } = createOrgWithBalance(env, owner.userId, {
      name: 'Tiny Wallet Org',
      slug: 'tiny-wallet-org',
      walletMicroCny: 1,
      byokStrategy: 'byok_first',
    });
    getOrgByokRepository(env.db, env.config.secret).createByokChannel({
      orgId: orgTinyId,
      name: 'Tiny Org BYOK',
      providerPreset: 'custom',
      baseUrl: byokSrv.baseUrl,
      apiKey: 'sk-byok-tiny-222222',
      protocols: ['openai-chat'],
      models: ['gpt-4o'],
      enabled: true,
    });
    const keyTiny = env.repo.createApiKey({
      name: 'Tiny Org Key',
      ownerUserId: owner.userId,
      orgId: orgTinyId,
    });

    platSrv.resetHits();
    const blockedRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyTiny.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'this prompt is long enough that input plus 1 output token exceeds 1 micro cny' }],
      }),
    });
    expect(blockedRes.status).toBe(402);
    const blockedJson = (await blockedRes.json()) as { error?: { type?: string; code?: string } };
    expect(
      blockedJson.error?.type === 'org_wallet_insufficient' ||
        blockedJson.error?.code === 'org_wallet_insufficient',
    ).toBe(true);
    expect(platSrv.hits()).toBe(0);
    expect(getOrgRepository(env.db).getOrgById(orgTinyId)!.walletBalanceMicroCny).toBe(1);

    // 1C: Zero-wallet healthy BYOK succeeds without artificial cap, and streaming failover with positive wallet works
    const { orgId: orgZeroId } = createOrgWithBalance(env, owner.userId, {
      name: 'Zero Wallet BYOK Org',
      slug: 'zero-wallet-byok-org',
      walletMicroCny: 0,
      byokStrategy: 'byok_first',
    });
    getOrgByokRepository(env.db, env.config.secret).createByokChannel({
      orgId: orgZeroId,
      name: 'Zero Org BYOK',
      providerPreset: 'custom',
      baseUrl: byokSrv.baseUrl,
      apiKey: 'sk-byok-zero-333333',
      protocols: ['openai-chat'],
      models: ['gpt-4o'],
      enabled: true,
    });
    const keyZero = env.repo.createApiKey({
      name: 'Zero Org Key',
      ownerUserId: owner.userId,
      orgId: orgZeroId,
    });
    failByok = false;
    const byokOkRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyZero.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hello zero wallet byok' }],
      }),
    });
    expect(byokOkRes.status).toBe(200);

    // Streaming failover with healthy org wallet
    env.db.raw
      .prepare('UPDATE organizations SET wallet_balance_micro_cny = ? WHERE id = ?')
      .run(500_000, orgTightId);
    failByok = true;
    const streamFailoverRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyTight.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        stream: true,
        messages: [{ role: 'user', content: 'stream test' }],
      }),
    });
    expect(streamFailoverRes.status).toBe(200);
    const streamText = await streamFailoverRes.text();
    expect(streamText).toContain('[DONE]');
  });

  it('P1-R2: redacts BYOK secrets & private URLs on Fake-200 JSON, SSE error frames/summaries, and cross-240-byte audio errors (even for operator)', async () => {
    const env = setupEnv();
    const op = await createUser(env, 'p1r2_operator', 100, 'operator');
    const { orgId } = createOrgWithBalance(env, op.userId, {
      name: 'BYOK Redact Org',
      slug: 'byok-redact-org',
      walletMicroCny: 0,
      byokStrategy: 'byok_only',
    });

    const fake200Secret = 'sk-byok-fake200-topsecret-9988';
    const sseSecret = 'sk-byok-sse-topsecret-7766';
    const audioSecret = 'sk-byok-audio-boundary-secret-554433';

    const fake200Srv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: `Bad request with key ${fake200Secret} against ${fake200Srv.baseUrl}/v1/chat/completions`,
          },
        }),
      );
    });

    const sseSrv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: error\n');
      res.write(
        `data: {"type":"error","message":"Upstream rejected ${sseSecret} at ${sseSrv.baseUrl}/v1/chat/completions"}\n\n`,
      );
      res.end();
    });

    const audioSrv = await startMockServer((_req, res) => {
      // 230 chars of padding so audioSecret straddles the 240-char truncation boundary!
      const pad = 'A'.repeat(230);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `${pad}${audioSecret} at ${audioSrv.baseUrl}/v1/audio/transcriptions`,
          },
        }),
      );
    });

    const byokRepo = getOrgByokRepository(env.db, env.config.secret);
    byokRepo.createByokChannel({
      orgId,
      name: 'BYOK Fake200',
      providerPreset: 'custom',
      baseUrl: fake200Srv.baseUrl,
      apiKey: fake200Secret,
      protocols: ['openai-chat'],
      models: ['fake200-model'],
      enabled: true,
    });
    byokRepo.createByokChannel({
      orgId,
      name: 'BYOK SSE Error',
      providerPreset: 'custom',
      baseUrl: sseSrv.baseUrl,
      apiKey: sseSecret,
      protocols: ['openai-chat'],
      models: ['sse-err-model'],
      enabled: true,
    });
    byokRepo.createByokChannel({
      orgId,
      name: 'BYOK Audio Boundary',
      providerPreset: 'custom',
      baseUrl: audioSrv.baseUrl,
      apiKey: audioSecret,
      protocols: ['openai-audio-transcriptions'],
      models: ['whisper-1'],
      enabled: true,
    });

    // Key owned by operator -> exercises exposeInternalChannelHeader === true path!
    const opOrgKey = env.repo.createApiKey({
      name: 'Operator Org Key',
      ownerUserId: op.userId,
      orgId,
    });

    // 2A: Fake-200 JSON (non-retryable error object returned as 200)
    const f200Res = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opOrgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'fake200-model',
        messages: [{ role: 'user', content: 'trigger fake 200' }],
      }),
    });
    const f200Text = await f200Res.text();
    expect(f200Text).not.toContain(fake200Secret);
    expect(f200Text).not.toContain(fake200Srv.baseUrl);
    expect(f200Text).toContain('[REDACTED_KEY]');
    expect(f200Text).toContain('[REDACTED_URL]');

    // 2B: SSE error chunk (split event: error + data frame)
    const sseRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opOrgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'sse-err-model',
        stream: true,
        messages: [{ role: 'user', content: 'trigger sse error' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseBody = await sseRes.text();
    expect(sseBody).not.toContain(sseSecret);
    expect(sseBody).not.toContain(sseSrv.baseUrl);
    expect(sseBody).toContain('[REDACTED_KEY]');
    expect(sseBody).toContain('[REDACTED_URL]');

    // 2C: Audio cross-240-byte boundary secret must be redacted BEFORE 240-char truncation
    const wav = createSilentWavBuffer(0.2);
    const { body: mpBody, contentType: mpCt } = buildMultipartAudioBody({
      fileBuffer: wav,
      fileName: 'clip.wav',
      fileMimeType: 'audio/wav',
      model: 'whisper-1',
    });
    const audioRes = await env.app.request('/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opOrgKey.plaintextKey}`,
        'content-type': mpCt,
      },
      body: mpBody,
    });
    expect(audioRes.status).toBeGreaterThanOrEqual(400);
    const audioErrText = await audioRes.text();
    expect(audioErrText).not.toContain('sk-byok-audio');
    expect(audioErrText).not.toContain(audioSrv.baseUrl);
    env.db.flushGroupCommit({ rethrow: true });
    const logs = env.db.raw
      .prepare('SELECT error_summary, attempt_trace_json FROM request_logs')
      .all() as Array<{ error_summary: string | null; attempt_trace_json: string | null }>;
    const allLogged = logs
      .map((r) => `${r.error_summary ?? ''} ${r.attempt_trace_json ?? ''}`)
      .join('\n');
    expect(allLogged).not.toContain(fake200Secret);
    expect(allLogged).not.toContain(sseSecret);
    expect(allLogged).not.toContain('sk-byok-audio');
    expect(allLogged).not.toContain(audioSrv.baseUrl);
  });

  it('P1-R3: prevents personal source/group preferences from killing org BYOK, waives zero-wallet byok_first in key-test, and blocks removed members/viewers/suspended orgs', async () => {
    const env = setupEnv();
    const owner = await createUser(env, 'p1r3_owner', 100);
    const member = await createUser(env, 'p1r3_member', 100);
    const viewer = await createUser(env, 'p1r3_viewer', 100);

    const { orgId } = createOrgWithBalance(env, owner.userId, {
      name: 'BYOK KeyTest Org',
      slug: 'byok-keytest-org',
      walletMicroCny: 0, // Zero org wallet!
      byokStrategy: 'byok_first',
    });
    const orgRepo = getOrgRepository(env.db);
    orgRepo.addOrInviteMember({ orgId, targetUserId: member.userId, role: 'member', invitedBy: owner.userId });
    orgRepo.addOrInviteMember({ orgId, targetUserId: viewer.userId, role: 'viewer', invitedBy: owner.userId });

    // Owner & member set restrictive personal source preference that excludes platform official_payg
    env.db.raw
      .prepare(`UPDATE users SET allowed_source_types_json = '["self_hosted"]' WHERE id IN (?, ?)`)
      .run(owner.userId, member.userId);

    const byokSrv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_p1r3_byok',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });

    getOrgByokRepository(env.db, env.config.secret).createByokChannel({
      orgId,
      name: 'Org BYOK Chat',
      providerPreset: 'custom',
      baseUrl: byokSrv.baseUrl,
      apiKey: 'sk-byok-p1r3-secret',
      protocols: ['openai-chat'],
      models: ['deepseek-chat'],
      enabled: true,
    });
    env.repo.createChannel({
      name: 'Platform Official',
      providerPreset: 'custom',
      baseUrl: byokSrv.baseUrl,
      apiKey: 'sk-plat-p1r3-secret',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      channelGroup: 'vip-only-group',
    });

    const memberOrgKey = env.repo.createApiKey({
      name: 'Member Org Key',
      ownerUserId: member.userId,
      orgId,
      allowedGroups: ['nonexistent-group-only'],
    });

    // 3A: Proxy request & quota-billing resolution must NOT be killed by personal source/group filters when org BYOK exists
    const resolved = resolveKeyScopedChannelEntries({
      db: env.db,
      repo: env.repo,
      runtime: env.runtime,
      apiKey: memberOrgKey.record,
      member: null,
      settings: env.db.getSystemSettings(),
      masterSecret: env.config.secret,
      now: Date.now(),
    });
    expect(resolved.eligibleEntries.length).toBeGreaterThanOrEqual(1);
    expect(resolved.exposedModels).toContain('deepseek-chat');

    const proxyRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${memberOrgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'hello org byok' }],
      }),
    });
    expect(proxyRes.status).toBe(200);

    // 3B-1: key-test preflight passes for zero-wallet byok_first when matching BYOK exists
    const memberTestRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${memberOrgKey.record.id}/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: member.cookie },
        body: JSON.stringify({ mode: 'preflight', model: 'deepseek-chat' }),
      },
    );
    expect(memberTestRes.status).toBe(200);
    const memberTestJson = (await memberTestRes.json()) as {
      ok: boolean;
      checks: { quotaAndLimits: { ok: boolean } };
    };
    expect(memberTestJson.ok).toBe(true);
    expect(memberTestJson.checks.quotaAndLimits.ok).toBe(true);

    // 3B-2: Viewer is rejected (403) on both /api/me/keys/:id/test and /api/me/keys/test
    const viewerById = await env.app.request(
      `http://127.0.0.1/api/me/keys/${memberOrgKey.record.id}/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewer.cookie },
        body: JSON.stringify({ mode: 'preflight' }),
      },
    );
    expect(viewerById.status).toBe(403);

    const viewerByKey = await env.app.request('http://127.0.0.1/api/me/keys/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: viewer.cookie },
      body: JSON.stringify({ apiKey: memberOrgKey.plaintextKey, mode: 'preflight' }),
    });
    expect(viewerByKey.status).toBe(403);

    // 3B-3: Removed member is immediately rejected (403) even when passing their own keyId or plaintext apiKey
    orgRepo.removeMember({ orgId, targetUserId: member.userId, repo: env.repo });
    const removedById = await env.app.request(
      `http://127.0.0.1/api/me/keys/${memberOrgKey.record.id}/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: member.cookie },
        body: JSON.stringify({ mode: 'preflight' }),
      },
    );
    expect(removedById.status).toBe(403);

    const removedByKeyIdBody = await env.app.request('http://127.0.0.1/api/me/keys/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: member.cookie },
      body: JSON.stringify({ keyId: memberOrgKey.record.id, mode: 'preflight' }),
    });
    expect(removedByKeyIdBody.status).toBe(403);

    const removedByPlaintext = await env.app.request('http://127.0.0.1/api/me/keys/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: member.cookie },
      body: JSON.stringify({ apiKey: memberOrgKey.plaintextKey, mode: 'preflight' }),
    });
    expect([403, 404]).toContain(removedByPlaintext.status);

    // 3B-4: Suspended org rejects owner key-test with 403
    env.db.raw
      .prepare(`UPDATE organizations SET status = 'suspended' WHERE id = ?`)
      .run(orgId);
    const suspendedOwnerRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${memberOrgKey.record.id}/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: owner.cookie },
        body: JSON.stringify({ mode: 'preflight' }),
      },
    );
    expect(suspendedOwnerRes.status).toBe(403);
  });

  it('P1-R4: enforces org complaint permission matrix (owner/member/viewer/deleted-key) and routes 4x payout to org_wallet or platform after log pruning (never personal wallet)', async () => {
    const env = setupEnv();
    env.db.updateSystemSettings({
      featureFlags: {
        ...env.db.getSystemSettings().featureFlags,
        fraudArbitration3x: true,
      },
    });
    const operator = await createUser(env, 'p1r4_op', 100, 'operator');
    const owner = await createUser(env, 'p1r4_owner', 100);
    const memberA = await createUser(env, 'p1r4_member_a', 100);
    const memberB = await createUser(env, 'p1r4_member_b', 100);
    const viewer = await createUser(env, 'p1r4_viewer', 100);
    const merchantUser = await createUser(env, 'p1r4_merchant', 500);

    const { orgId } = createOrgWithBalance(env, owner.userId, {
      name: 'Complaint Matrix Org',
      slug: 'complaint-matrix-org',
      walletMicroCny: 50_000_000, // ¥50
      byokStrategy: 'platform_fallback',
    });
    const orgRepo = getOrgRepository(env.db);
    orgRepo.addOrInviteMember({ orgId, targetUserId: memberA.userId, role: 'member', invitedBy: owner.userId });
    orgRepo.addOrInviteMember({ orgId, targetUserId: memberB.userId, role: 'member', invitedBy: owner.userId });
    orgRepo.addOrInviteMember({ orgId, targetUserId: viewer.userId, role: 'viewer', invitedBy: owner.userId });

    // Create a merchant with deposit for 3x fraud slashing
    const merchantId = 'mch_p1r4_fraud';
    const now = Date.now();
    env.db.raw
      .prepare(
        `INSERT INTO merchants (id, owner_user_id, name, status, deposit_balance_cny, required_deposit_cny, created_at, updated_at)
         VALUES (?, ?, 'Fraud Merchant', 'active', 200, 100, ?, ?)`,
      )
      .run(merchantId, merchantUser.userId, now, now);

    const ch = env.repo.createChannel({
      name: 'Merchant Fraud Ch',
      providerPreset: 'custom',
      baseUrl: 'https://merchant-fraud.example.com/v1',
      apiKey: 'sk-mch-fraud-123456',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o'],
      protocols: ['openai-chat'],
      ownerMerchantId: merchantId,
      visibility: 'public',
      sourceType: 'self_hosted',
    });

    const memberAKey = env.repo.createApiKey({
      name: 'Member A Key',
      ownerUserId: memberA.userId,
      orgId,
    });
    const deletedKey = env.repo.createApiKey({
      name: 'Deleted Team Key',
      ownerUserId: memberA.userId,
      orgId,
    });

    const ledgerRepo = new LedgerRepository(env.db);
    const seedOrgRequest = (reqId: string, apiKeyId: string, chargeCny: number) => {
      env.db.raw
        .prepare(
          `INSERT INTO request_logs (
            id, created_at, api_key_id, channel_id, served_channel_id, underlying_merchant_id,
            client_protocol, upstream_protocol, request_model, upstream_model,
            stream, translated, status_code, outcome, attempts, duration_ms,
            input_tokens, output_tokens, cost_cny, org_id
          ) VALUES (?, ?, ?, ?, ?, ?, 'openai-chat', 'openai-chat', 'gpt-4o', 'gpt-4o', 0, 0, 200, 'success', 1, 250, 100, 200, ?, ?)`,
        )
        .run(reqId, now, apiKeyId, ch.id, ch.id, merchantId, chargeCny, orgId);
      ledgerRepo.insertEntries([
        {
          createdAt: now,
          requestId: reqId,
          accountType: 'org_wallet',
          accountId: orgId,
          kind: 'usage_charge',
          amountCny: -chargeCny,
          merchantId: null,
          hop: 0,
          note: 'org usage charge',
        },
        {
          createdAt: now,
          requestId: reqId,
          accountType: 'merchant',
          accountId: merchantId,
          kind: 'merchant_earning',
          amountCny: chargeCny,
          merchantId,
          hop: 0,
          note: 'merchant earning',
        },
      ]);
    };

    seedOrgRequest('req_p1r4_member_a', memberAKey.record.id, 1.0);
    seedOrgRequest('req_p1r4_deleted_key', deletedKey.record.id, 1.0);
    // Delete the second team key BEFORE filing complaint
    env.repo.deleteApiKey(deletedKey.record.id);

    // Member B cannot complain about Member A's team request -> 403
    const crossMemberRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: memberB.cookie },
      body: JSON.stringify({
        requestId: 'req_p1r4_member_a',
        reasonCode: 'suspected_fake_model',
        description: 'cross member attempt',
      }),
    });
    expect(crossMemberRes.status).toBe(403);

    // Viewer cannot complain -> 403
    const viewerRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: viewer.cookie },
      body: JSON.stringify({
        requestId: 'req_p1r4_member_a',
        reasonCode: 'suspected_fake_model',
        description: 'viewer attempt',
      }),
    });
    expect(viewerRes.status).toBe(403);

    // Owner CAN complain about Member A's request AND about a request whose team key was deleted!
    const ownerCrossRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({
        requestId: 'req_p1r4_member_a',
        reasonCode: 'suspected_fake_model',
        description: 'owner filing on behalf of team',
      }),
    });
    expect(ownerCrossRes.status).toBe(201);
    const comp1Id = ((await ownerCrossRes.json()) as { complaint: { id: string } }).complaint.id;

    const ownerDeletedKeyRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({
        requestId: 'req_p1r4_deleted_key',
        reasonCode: 'suspected_fake_model',
        description: 'owner filing for deleted key request',
      }),
    });
    expect(ownerDeletedKeyRes.status).toBe(201);
    const comp2Id = ((await ownerDeletedKeyRes.json()) as { complaint: { id: string } }).complaint.id;

    // Prune request_logs BEFORE resolving comp1 -> 4x payout MUST still recover effectiveOrgId and credit org_wallet!
    env.db.raw.prepare('DELETE FROM request_logs WHERE id = ?').run('req_p1r4_member_a');
    const orgBalBefore = getOrgRepository(env.db).getOrgById(orgId)!.walletBalanceMicroCny;
    const ownerPersonalBefore = Number(
      (
        env.db.raw
          .prepare('SELECT earned_cny FROM members WHERE id = ?')
          .get(owner.walletId) as { earned_cny: number }
      ).earned_cny ?? 0,
    );

    const resolve1 = await env.app.request(
      `http://127.0.0.1/api/complaints/${comp1Id}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: operator.cookie },
        body: JSON.stringify({ decision: 'upheld_fraud_4x', resolutionNote: 'verified fraud' }),
      },
    );
    expect(resolve1.status).toBe(200);
    const orgBalAfter = getOrgRepository(env.db).getOrgById(orgId)!.walletBalanceMicroCny;
    const ownerPersonalAfter = Number(
      (
        env.db.raw
          .prepare('SELECT earned_cny FROM members WHERE id = ?')
          .get(owner.walletId) as { earned_cny: number }
      ).earned_cny ?? 0,
    );
    // Refund (1 CNY) + 3x compensation (3 CNY) = +4 CNY = +4,000,000 microCNY to org_wallet!
    expect(orgBalAfter - orgBalBefore).toBe(4_000_000);
    expect(ownerPersonalAfter).toBe(ownerPersonalBefore);

    // Delete BOTH request_logs AND the organization row before resolving comp2 ->
    // refund & 3x compensation MUST go to 'platform', NEVER to owner's personal wallet!
    env.db.raw.prepare('DELETE FROM request_logs WHERE id = ?').run('req_p1r4_deleted_key');
    env.db.raw.prepare('PRAGMA foreign_keys = OFF').run();
    env.db.raw.prepare('DELETE FROM organizations WHERE id = ?').run(orgId);
    env.db.raw.prepare('PRAGMA foreign_keys = ON').run();

    const resolve2 = await env.app.request(
      `http://127.0.0.1/api/complaints/${comp2Id}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: operator.cookie },
        body: JSON.stringify({ decision: 'upheld_fraud_4x', resolutionNote: 'org already deleted' }),
      },
    );
    expect(resolve2.status).toBe(200);
    const ownerPersonalAfter2 = Number(
      (
        env.db.raw
          .prepare('SELECT earned_cny FROM members WHERE id = ?')
          .get(owner.walletId) as { earned_cny: number }
      ).earned_cny ?? 0,
    );
    expect(ownerPersonalAfter2).toBe(ownerPersonalBefore);
    const comp2Ledger = env.db.raw
      .prepare(
        `SELECT account_type, account_id, kind, amount_cny
         FROM ledger_entries
         WHERE request_id = 'req_p1r4_deleted_key'
           AND kind IN ('complaint_refund', 'fraud_compensation')`,
      )
      .all() as Array<{ account_type: string; account_id: string; kind: string; amount_cny: number }>;
    expect(comp2Ledger.length).toBeGreaterThanOrEqual(2);
    expect(comp2Ledger.every((r) => r.account_type === 'platform' && r.account_id === 'platform')).toBe(
      true,
    );
  });

  it('P2-R1..R4: isolates BYOK all_unavailable alerts, 4 stats queries, DNS query-string default, strict hex crypto, and masked member UI dashes', async () => {
    // --- P2-R1: all_unavailable notifier suppressed when target model only matches cooling BYOK ---
    const spy = createNotifierSpy();
    const env = setupEnv({ notifier: spy.notifier });
    const owner = await createUser(env, 'p2_owner', 100);
    const { orgId } = createOrgWithBalance(env, owner.userId, {
      name: 'P2 Isolation Org',
      slug: 'p2-isolation-org',
      walletMicroCny: 10_000_000,
      byokStrategy: 'byok_first',
    });

    const byokCh = getOrgByokRepository(env.db, env.config.secret).createByokChannel({
      orgId,
      name: 'Cooling BYOK Only Model',
      providerPreset: 'custom',
      baseUrl: 'https://byok-p2r1.example.com/v1',
      apiKey: 'sk-byok-p2r1',
      protocols: ['openai-chat'],
      models: ['byok-exclusive-model'],
      enabled: true,
    });
    // Platform channel exists, but ONLY for a different model!
    const platCh = env.repo.createChannel({
      name: 'Platform Other Model',
      providerPreset: 'custom',
      baseUrl: 'https://plat-p2r1.example.com/v1',
      apiKey: 'sk-plat-p2r1',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });
    env.runtime.markFailure(byokCh.id, {
      statusCode: 503,
      error: 'BYOK down',
      retryAfterMs: 60_000,
    });
    const orgKey = env.repo.createApiKey({
      name: 'P2 Org Key',
      ownerUserId: owner.userId,
      orgId,
    });
    const unavailRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${orgKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'byok-exclusive-model',
        messages: [{ role: 'user', content: 'should not alert platform' }],
      }),
    });
    expect(unavailRes.status).toBe(503);
    expect(spy.events.filter((e) => e.event === 'all_unavailable').length).toBe(0);

    // --- P2-R2: 4 stats queries isolate BYOK / org_id ---
    const personalKey = env.repo.createApiKey({
      name: 'P2 Personal Key',
      ownerUserId: owner.userId,
      memberId: owner.walletId,
    });
    const now = Date.now();
    const hourStart = Math.floor(now / 3_600_000) * 3_600_000;
    const dateKey = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);

    // Seed hourly_stats with 1 BYOK row and 1 platform row (plus org vs personal api_key rows)
    env.db.raw
      .prepare(
        `INSERT INTO hourly_stats (
          hour_start_ms, is_off_peak, date_key, channel_id, api_key_id,
          request_model, upstream_model, requests, success_requests, error_requests,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_cny
        ) VALUES
          (?, 0, ?, ?, ?, 'byok-exclusive-model', 'byok-exclusive-model', 5, 5, 0, 3000, 2000, 1500, 0, 0),
          (?, 0, ?, ?, ?, 'gpt-4o', 'gpt-4o', 2, 2, 0, 400, 200, 200, 0, 0.5)`,
      )
      .run(
        hourStart,
        dateKey,
        byokCh.id,
        orgKey.record.id,
        hourStart,
        dateKey,
        platCh.id,
        personalKey.record.id,
      );

    // 2.1 queryHourlyBucketRowsSince excludes byok_%
    const bucketRows = queryHourlyBucketRowsSince(env.db, hourStart - 3_600_000, dateKey);
    expect(bucketRows.some((r) => r.channel_id.startsWith('byok_'))).toBe(false);
    expect(bucketRows.some((r) => r.channel_id === platCh.id)).toBe(true);

    // 2.2 buildDailyReportSummary & buildOverviewPayload exclude byok_% logs
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, served_channel_id,
          client_protocol, upstream_protocol, request_model, upstream_model,
          stream, translated, status_code, outcome, attempts, duration_ms, ttft_ms,
          input_tokens, output_tokens, cost_cny, org_id
        ) VALUES
          ('req_p2r2_byok', ?, ?, ?, ?, 'openai-chat', 'openai-chat', 'byok-exclusive-model', 'byok-exclusive-model', 0, 0, 200, 'success', 1, 1200, 900, 1000, 500, 0, ?),
          ('req_p2r2_plat', ?, ?, ?, ?, 'openai-chat', 'openai-chat', 'gpt-4o', 'gpt-4o', 0, 0, 200, 'success', 1, 300, 120, 100, 50, 0.25, NULL)`,
      )
      .run(
        now,
        orgKey.record.id,
        byokCh.id,
        byokCh.id,
        orgId,
        now,
        personalKey.record.id,
        platCh.id,
        platCh.id,
      );
    const daily = buildDailyReportSummary(env.db, env.repo, env.runtime, now);
    // Only req_p2r2_plat (100 in @ 20/M + 50 out @ 80/M = 0.006 CNY) is counted; req_p2r2_byok (0.015 CNY) is excluded!
    expect(daily.metrics.estimatedPaygCostCny).toBeCloseTo(0.006, 5);
    const overview = buildOverviewPayload(env.db, env.repo, env.runtime, now);
    expect(overview.savings.today.estimatedPaygCostCny).toBeCloseTo(0.006, 5);

    // 2.3 getUserUsageSummary excludes org keys & org logs
    const userSummary = env.repo.getUserUsageSummary(owner.userId, now);
    expect(userSummary.avgTtftMs24h).toBe(120);

    // 2.4 buildCacheStats owner scope excludes org keys (org_id IS NULL)
    const cacheStats = buildCacheStats({
      db: env.db,
      scope: { kind: 'owner', ownerUserId: owner.userId },
      days: 7,
      now,
    });
    expect(cacheStats.totals.cacheReadTokens).toBe(200);

    // --- P2-R3: validateUpstreamBaseUrlWithDns rejects query string by default, allows when allowQuery: true ---
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];
    const defaultQueryRes = await validateUpstreamBaseUrlWithDns(
      'https://api.openai.com/v1?key=leak',
      { dnsLookup: publicDns },
    );
    expect(defaultQueryRes.ok).toBe(false);
    const allowQueryRes = await validateUpstreamBaseUrlWithDns(
      'https://api.openai.com/v1?key=ok',
      { dnsLookup: publicDns, allowQuery: true },
    );
    expect(allowQueryRes.ok).toBe(true);

    // --- P2-R4a: crypto.ts strict even-length & exact IV/Tag hex validation ---
    const master = 'p2r4-crypto-test-master-secret';
    const enc = encryptSecret('sk-test-123', master);
    const [, , ivHex, tagHex, dataHex] = enc.split(':');
    expect(decryptSecret(enc, master)).toBe('sk-test-123');
    // Odd-length dataHex
    expect(() =>
      decryptSecret(`enc:v1:${ivHex}:${tagHex}:${dataHex}a`, master),
    ).toThrow(/Malformed encrypted secret hex encoding/);
    // Odd-length ivHex
    expect(() =>
      decryptSecret(`enc:v1:${ivHex!.slice(0, 23)}:${tagHex}:${dataHex}`, master),
    ).toThrow(/Malformed encrypted secret hex encoding/);
    // Non-hex chars in tagHex
    expect(() =>
      decryptSecret(`enc:v1:${ivHex}:${'z'.repeat(32)}:${dataHex}`, master),
    ).toThrow(/Malformed encrypted secret hex encoding/);
    // Wrong IV/Tag lengths (even hex)
    expect(() =>
      decryptSecret(`enc:v1:${ivHex!.slice(0, 16)}:${tagHex}:${dataHex}`, master),
    ).toThrow(/IV or auth tag length/);
    expect(() =>
      decryptSecret(`enc:v1:${ivHex}:${tagHex!.slice(0, 24)}:${dataHex}`, master),
    ).toThrow(/IV or auth tag length/);

    // --- P2-R4b: OrgWorkspaceTab & OrgMembersPanel render '—' (never '0 积分') for masked null member fields ---
    const noop = () => {};
    const maskedOrgRecord = {
      id: 'org_ui_1',
      name: 'Masked Team',
      slug: 'masked-team',
      ownerUserId: 'usr_owner',
      walletBalanceMicroCny: null,
      monthlyBudgetMicroCny: null,
      byokStrategy: 'byok_first' as const,
      status: 'active' as const,
      createdAt: now,
      updatedAt: now,
    };
    const memberMembership = {
      orgId: 'org_ui_1',
      userId: 'usr_member',
      role: 'member' as const,
      monthlyBudgetMicroCny: null,
      status: 'active' as const,
      invitedBy: 'usr_owner',
      joinedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const workspaceHtml = renderToStaticMarkup(
      React.createElement(OrgWorkspaceTab, {
        currentUserId: 'usr_member',
        locale: 'zh-CN',
        effectiveCredits: { perCny: 100, unitName: '积分' },
        initialOrgs: [
          {
            org: maskedOrgRecord,
            role: 'member',
            monthlyBudgetMicroCny: null,
            memberCount: 2,
          },
        ],
        initialDetail: {
          org: maskedOrgRecord,
          membership: memberMembership,
          monthKey: '2026-12',
          orgMonthSpentMicroCny: null,
          orgMonthByokSpentMicroCny: null,
          memberMonthSpentMicroCny: 0,
          memberMonthByokSpentMicroCny: 0,
        },
        initialSubTab: 'overview',
      }),
    );
    expect(workspaceHtml).toContain('—');
    expect(workspaceHtml).not.toContain('0 积分');

    const membersHtml = renderToStaticMarkup(
      React.createElement(OrgMembersPanel, {
        orgId: 'org_ui_1',
        myRole: 'member',
        members: [
          {
            orgId: 'org_ui_1',
            userId: 'usr_owner',
            username: 'boss',
            displayName: 'Boss',
            role: 'owner',
            monthlyBudgetMicroCny: null,
            monthSpentMicroCny: null,
            monthByokSpentMicroCny: null,
            monthRequestCount: null,
            status: 'active',
            invitedBy: null,
            joinedAt: now,
            createdAt: now,
            updatedAt: now,
          },
        ],
        projects: [
          {
            id: 'proj_1',
            orgId: 'org_ui_1',
            name: 'Secret Project',
            monthlyBudgetMicroCny: null,
            monthSpentMicroCny: null,
            monthByokSpentMicroCny: null,
            monthRequestCount: null,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          },
        ],
        keys: [],
        loading: false,
        effectiveCredits: { perCny: 100, unitName: '积分' },
        locale: 'zh-CN',
        onInviteMember: noop,
        onEditMember: noop,
        onRemoveMember: noop,
        onCreateProject: noop,
        onDeleteProject: noop,
        onIssueKey: noop,
        onToggleKey: noop,
        onDeleteKey: noop,
      }),
    );
    expect(membersHtml).toContain('—');
    expect(membersHtml).not.toContain('0 积分');
    expect(membersHtml).not.toContain('不限');
  });
});
