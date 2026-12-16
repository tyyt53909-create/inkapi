import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import type { ChannelMediaProfile } from '../server/core/media/capabilities.js';
import { MediaGatewayRuntime } from '../server/core/media/runtime.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { TINY_VALID_PNG_BASE64 } from './fixtures/media/mock-relay-pools.js';

const TEST_SECRET = 'media-m4-async-test-secret-fedcba9876543210';

interface Sub2ApiRecordedReq {
  method: string;
  path: string;
  credFingerprint: string;
  hasAuthHeader: boolean;
  body: Record<string, unknown> | null;
}

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openRuntimes: Array<{
  mediaRuntime: MediaGatewayRuntime;
  runtime: RuntimeState;
  db: FlashDatabase;
}> = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const item of openRuntimes.splice(0)) {
    await item.mediaRuntime.stop(2_000).catch(() => {});
    try {
      item.runtime.close();
    } catch {
      // ignore
    }
    try {
      item.db.close();
    } catch {
      // ignore
    }
  }
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sha256Short(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
}

async function startHttpServer(
  handler: (
    req: http.IncomingMessage,
    bodyBuf: Buffer,
    res: http.ServerResponse,
    rec: Sub2ApiRecordedReq,
  ) => void | Promise<void>,
  options?: { registerLoopback?: boolean },
): Promise<{ origin: string; calls: Sub2ApiRecordedReq[] }> {
  const calls: Sub2ApiRecordedReq[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const auth = String(req.headers.authorization ?? '');
      let body: Record<string, unknown> | null = null;
      if (bodyBuf.byteLength > 0) {
        try {
          body = JSON.parse(bodyBuf.toString('utf8')) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      const rec: Sub2ApiRecordedReq = {
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        credFingerprint: auth ? sha256Short(auth) : 'none',
        hasAuthHeader: Boolean(auth),
        body,
      };
      calls.push(rec);
      void Promise.resolve(handler(req, bodyBuf, res, rec));
    });
  });

  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind server');
  }
  const origin = `http://127.0.0.1:${addr.port}`;
  if (options?.registerLoopback !== false) {
    registerTestLoopbackOrigin(origin);
  }
  return { origin, calls };
}

function buildTestHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-media-m4-async-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'flash.sqlite');
  const config = loadConfig({
    dataDir: dir,
    dbPath,
    secret: TEST_SECRET,
    host: '127.0.0.1',
    nodeEnv: 'test',
    envAdminPassword: null,
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(dbPath, { singleMerchant: true });
  const repo = new FlashRepository(db, TEST_SECRET);
  const runtime = new RuntimeState(db);
  const mediaRuntime = new MediaGatewayRuntime({
    config,
    db,
    repo,
    runtime,
  });
  openRuntimes.push({ mediaRuntime, runtime, db });
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    mediaRuntime,
    startedAt: Date.now(),
  });
  return { dir, config, db, repo, runtime, mediaRuntime, app };
}

function makeSub2ApiAsyncProfile(params: {
  id: string;
  channelId: string;
  entryModel?: string;
  upstreamModel?: string;
  allowedDownloadDomains: string[];
  submitModes?: Array<'sync' | 'native_async'>;
  unitPurchaseMicroCny?: number;
}): ChannelMediaProfile {
  return {
    id: params.id,
    version: 1,
    channelId: params.channelId,
    enabled: true,
    verifiedAt: Date.now(),
    entryModel: params.entryModel ?? 'flux-sub2-async',
    upstreamModel: params.upstreamModel ?? 'flux-sub2-async',
    operation: 'image_generate',
    adapterId: 'sub2api-images-async',
    credentialGroup: 'default',
    submitModes: params.submitModes ?? ['native_async', 'sync'],
    supportsCancel: false,
    allowedSizes: ['1024x1024'],
    allowedQualities: ['standard'],
    defaultSize: '1024x1024',
    defaultQuality: 'standard',
    autoSpecPolicy: 'pin_default',
    maxBatchN: 4,
    partialDeliveryPolicy: 'by_delivered_units',
    supportedResponseFormats: ['url', 'b64_json'],
    defaultResponseFormat: 'url',
    allowedDownloadDomains: params.allowedDownloadDomains,
    pricing: {
      pricingVersion: 1,
      priceSource: 'cost_plus_multiplier',
      meteringMode: 'per_image',
      purchaseCurrency: 'CNY',
      purchaseFxMicroCnyPerUnit: 1_000_000,
      saleMultiplierMicro: 1_000_000,
      specRates: [
        {
          size: '1024x1024',
          quality: 'standard',
          unitAmount: params.unitPurchaseMicroCny ?? 300_000, // ¥0.30/image
        },
      ],
    },
  };
}

/** Advances next_run_at so tests don't sleep through real poll backoff delays. */
function fastForwardTaskNextRun(db: FlashDatabase, taskId: string): void {
  db.raw
    .prepare('UPDATE media_tasks SET next_run_at = 0 WHERE id = ?')
    .run(taskId);
}

describe('M4 · Sub2API Native Async, retiringKeys, Failure Evidence, Access Control & Ops', () => {
  it('Row 3: pins original Sub2API Key A across key reorder & key replacement via retiringApiKeys (auto-pruned after terminal), and enters reconciling without re-POST with Key B on emergency forceRevoke', async () => {
    const h = buildTestHarness();
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        nativeAsyncEnabled: true,
        workerClaimingEnabled: true,
        maxActiveImageTasksPerPrincipal: 8,
      },
    });

    const KEY_A = 'sk-sub2-key-A-0001';
    const KEY_B = 'sk-sub2-key-B-0002';
    const KEY_C = 'sk-sub2-key-C-0003';
    const tinyPng = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');

    let taskSeq = 0;
    const taskOwnerCred = new Map<string, string>();
    const pollCounts = new Map<string, number>();

    // Trusted CDN server (must NEVER receive upstream Bearer key!)
    const cdn = await startHttpServer((_req, _buf, res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(tinyPng);
    });

    const sub2 = await startHttpServer((req, _buf, res, rec) => {
      if (req.method === 'POST' && rec.path === '/v1/images/generations/async') {
        taskSeq += 1;
        const upstreamTaskId = `s2_task_${taskSeq}`;
        taskOwnerCred.set(upstreamTaskId, rec.credFingerprint);
        res.writeHead(202, {
          'content-type': 'application/json',
          location: `/v1/images/tasks/${upstreamTaskId}`,
          'retry-after': '1',
        });
        res.end(
          JSON.stringify({
            task_id: upstreamTaskId,
            status: 'pending',
          }),
        );
        return;
      }

      const m = /^\/v1\/images\/tasks\/([^/?]+)/.exec(rec.path);
      if (req.method === 'GET' && m) {
        const upId = m[1]!;
        const expectedCred = taskOwnerCred.get(upId);
        // Sub2API strictly enforces original submit key on polls!
        if (!expectedCred || rec.credFingerprint !== expectedCred) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ error: { message: 'Wrong API key for task' } }),
          );
          return;
        }
        const n = (pollCounts.get(upId) ?? 0) + 1;
        pollCounts.set(upId, n);
        if (n === 1) {
          res.writeHead(200, {
            'content-type': 'application/json',
            'retry-after': '1',
          });
          res.end(
            JSON.stringify({
              task_id: upId,
              status: 'processing',
              progress: 50,
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            task_id: upId,
            status: 'completed',
            result: {
              data: [{ url: `${cdn.origin}/img/${upId}.png` }],
            },
          }),
        );
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });

    const ch = h.repo.createChannel({
      name: 'Sub2API-Pool-Native',
      providerPreset: 'sub2api-relay',
      baseUrl: `${sub2.origin}/v1`,
      apiKey: KEY_A,
      apiKeys: [KEY_A, KEY_B],
      protocols: ['openai-images'],
      upstreamModel: 'flux-sub2-async',
      modelPatterns: ['flux-sub2-async'],
      enabled: true,
    });
    h.mediaRuntime.mediaRepo.upsertMediaProfile(
      makeSub2ApiAsyncProfile({
        id: 'mp_sub2_native',
        channelId: ch.id,
        allowedDownloadDomains: ['127.0.0.1'],
      }),
    );

    const member = h.repo.createMember({
      name: 'Sub2 User',
      totalCostLimitCny: 20,
    });
    const apiKey = h.repo.createApiKey({
      name: 'sub2-user-key',
      memberId: member.id,
    });

    // --- Case 3a: Submit with Key A, then REORDER pool to [Key B, Key A] ---
    const subA = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row3-reorder-1',
      },
      body: JSON.stringify({
        model: 'flux-sub2-async',
        prompt: 'reorder test',
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(subA.status).toBe(202);
    const taskA = ((await subA.json()) as { task_id: string }).task_id;

    // Step 1: submit to Sub2API using Key A -> task moves to running
    expect(await h.mediaRuntime.worker.runOnce()).toBe(true);
    expect(h.mediaRuntime.mediaRepo.getTaskById(taskA)?.status).toBe('running');

    // Reorder keys via operator API: [KEY_B, KEY_A]
    const reorderRes = await h.app.request(`/api/channels/${ch.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKeys: [KEY_B, KEY_A] }),
    });
    expect(reorderRes.status).toBe(200);

    // Poll twice + collect + settle -> MUST keep using Key A!
    for (let i = 0; i < 6; i += 1) {
      fastForwardTaskNextRun(h.db, taskA);
      const ran = await h.mediaRuntime.worker.runOnce();
      if (!ran) break;
    }
    expect(h.mediaRuntime.mediaRepo.getTaskById(taskA)?.status).toBe('succeeded');
    // CDN download NEVER receives upstream Authorization header!
    expect(cdn.calls).toHaveLength(1);
    expect(cdn.calls[0]!.hasAuthHeader).toBe(false);

    // --- Case 3b: Submit with Key B (next RR or set [KEY_A] first), then REPLACE KEY_A -> [KEY_C] ---
    await h.app.request(`/api/channels/${ch.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKeys: [KEY_A] }),
    });
    const subB = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row3-replace-2',
      },
      body: JSON.stringify({
        model: 'flux-sub2-async',
        prompt: 'replace key test',
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(subB.status).toBe(202);
    const taskB = ((await subB.json()) as { task_id: string }).task_id;

    expect(await h.mediaRuntime.worker.runOnce()).toBe(true);
    expect(h.mediaRuntime.mediaRepo.getTaskById(taskB)?.status).toBe('running');

    // Replace [KEY_A] -> [KEY_C] while taskB is in-flight!
    const replaceRes = await h.app.request(`/api/channels/${ch.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKeys: [KEY_C] }),
    });
    expect(replaceRes.status).toBe(200);
    const replaceJson = (await replaceRes.json()) as {
      channel: { retiringApiKeyCount?: number };
    };
    expect(replaceJson.channel.retiringApiKeyCount).toBe(1);
    // Plaintext KEY_A must NEVER be exposed in channel response or settings export!
    expect(JSON.stringify(replaceJson)).not.toContain(KEY_A);
    const exportWhileRetiring = await h.app.request(
      '/api/settings/export?includeSecrets=1',
    );
    expect(await exportWhileRetiring.text()).not.toContain(KEY_A);

    // Worker finishes taskB using KEY_A from retiringApiKeys, then auto-prunes KEY_A!
    for (let i = 0; i < 6; i += 1) {
      fastForwardTaskNextRun(h.db, taskB);
      const ran = await h.mediaRuntime.worker.runOnce();
      if (!ran) break;
    }
    expect(h.mediaRuntime.mediaRepo.getTaskById(taskB)?.status).toBe('succeeded');
    expect(h.repo.getChannelById(ch.id)?.retiringApiKeys).toEqual([]);

    // --- Case 3c: Emergency revoke with forceRevokeRemovedKeys: true -> reconciling, ZERO re-POST with KEY_B! ---
    const submitsBeforeCase3c = sub2.calls.filter(
      (c) => c.method === 'POST',
    ).length;
    const subC = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row3-emergency-3',
      },
      body: JSON.stringify({
        model: 'flux-sub2-async',
        prompt: 'emergency revoke test',
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(subC.status).toBe(202);
    const taskC = ((await subC.json()) as { task_id: string }).task_id;
    expect(await h.mediaRuntime.worker.runOnce()).toBe(true);
    expect(h.mediaRuntime.mediaRepo.getTaskById(taskC)?.status).toBe('running');

    // Emergency revoke KEY_C and switch to KEY_B with forceRevokeRemovedKeys: true
    const forceRevokeRes = await h.app.request(`/api/channels/${ch.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiKeys: [KEY_B],
        forceRevokeRemovedKeys: true,
      }),
    });
    expect(forceRevokeRes.status).toBe(200);
    expect(h.repo.getChannelById(ch.id)?.retiringApiKeys).toEqual([]);

    // Next poll sees credential_revoked -> transitions to reconciling, ZERO re-POSTs, ZERO polls with KEY_B!
    const pollsBefore = sub2.calls.filter((c) => c.method === 'GET').length;
    fastForwardTaskNextRun(h.db, taskC);
    expect(await h.mediaRuntime.worker.runOnce()).toBe(true);
    expect(h.mediaRuntime.mediaRepo.getTaskById(taskC)?.status).toBe(
      'reconciling',
    );
    expect(
      sub2.calls.filter((c) => c.method === 'POST').length,
    ).toBe(submitsBeforeCase3c + 1); // Strictly 1 submit for taskC, NEVER re-POSTed!
    expect(sub2.calls.filter((c) => c.method === 'GET').length).toBe(
      pollsBefore,
    ); // Never polled with KEY_B!
  });

  it('Row 5: handles async poll 404 -> reconciling, blocks untrusted external URLs without leaking credentials, retries transient download failures without re-POST, and settles partial delivery (delivered < n) by delivered units', async () => {
    const h = buildTestHarness();
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        nativeAsyncEnabled: true,
        workerClaimingEnabled: true,
        maxActiveImageTasksPerPrincipal: 8,
      },
    });

    const tinyPng = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');

    // Untrusted external server (NOT registered or NOT in allowedDownloadDomains)
    const untrustedHost = await startHttpServer(
      (_req, _buf, res) => {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(tinyPng);
      },
      { registerLoopback: false },
    );

    // Flaky trusted CDN: fails first hit with 503, succeeds second hit!
    let flakyCdnHits = 0;
    const trustedCdn = await startHttpServer((req, _buf, res) => {
      if (req.url === '/flaky.png') {
        flakyCdnHits += 1;
        if (flakyCdnHits === 1) {
          res.writeHead(503);
          res.end('temporary cdn drop');
          return;
        }
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(tinyPng);
    });

    let mode: 'poll404' | 'untrusted_url' | 'flaky_download' | 'partial_delivery' =
      'poll404';
    let subSeq = 0;
    const sub2 = await startHttpServer((req, _buf, res, rec) => {
      if (req.method === 'POST' && rec.path === '/v1/images/generations/async') {
        subSeq += 1;
        const upId = `up_${mode}_${subSeq}`;
        res.writeHead(202, {
          'content-type': 'application/json',
          'retry-after': '1',
        });
        res.end(JSON.stringify({ task_id: upId, status: 'pending' }));
        return;
      }
      if (req.method === 'GET' && rec.path.startsWith('/v1/images/tasks/')) {
        if (mode === 'poll404') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'task not found' } }));
          return;
        }
        if (mode === 'untrusted_url') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'completed',
              result: {
                data: [{ url: `${untrustedHost.origin}/evil.png` }],
              },
            }),
          );
          return;
        }
        if (mode === 'flaky_download') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'completed',
              result: {
                data: [{ url: `${trustedCdn.origin}/flaky.png` }],
              },
            }),
          );
          return;
        }
        if (mode === 'partial_delivery') {
          // Caller asks for n=2, upstream returns ONLY 1 valid image!
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'completed',
              result: {
                data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    const ch = h.repo.createChannel({
      name: 'Sub2-Row5',
      providerPreset: 'sub2api-relay',
      baseUrl: `${sub2.origin}/v1`,
      apiKey: 'sk-row5-secret',
      protocols: ['openai-images'],
      upstreamModel: 'flux-row5',
      modelPatterns: ['flux-row5'],
      enabled: true,
    });
    // Profile 1: strict domain allowlist ['trusted-cdn.example.invalid'] (blocks 127.0.0.1 untrustedHost!)
    h.mediaRuntime.mediaRepo.upsertMediaProfile(
      makeSub2ApiAsyncProfile({
        id: 'mp_row5_strict_domain',
        channelId: ch.id,
        entryModel: 'flux-row5-strict',
        upstreamModel: 'flux-row5',
        allowedDownloadDomains: ['trusted-cdn.example.invalid'],
      }),
    );
    // Profile 2: allows 127.0.0.1 for flaky download & partial delivery
    h.mediaRuntime.mediaRepo.upsertMediaProfile(
      makeSub2ApiAsyncProfile({
        id: 'mp_row5_local',
        channelId: ch.id,
        entryModel: 'flux-row5-local',
        upstreamModel: 'flux-row5',
        allowedDownloadDomains: ['127.0.0.1'],
        unitPurchaseMicroCny: 400_000, // ¥0.40/image -> n=2 holds ¥0.80, partial 1 settles ¥0.40
      }),
    );

    const member = h.repo.createMember({
      name: 'Row5 User',
      totalCostLimitCny: 20,
    });
    const apiKey = h.repo.createApiKey({
      name: 'row5-key',
      memberId: member.id,
    });

    // (a) Poll 404 -> reconciling, zero re-POST!
    mode = 'poll404';
    const r404 = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row5-poll404',
      },
      body: JSON.stringify({ model: 'flux-row5-local', prompt: 'p404' }),
    });
    const t404 = ((await r404.json()) as { task_id: string }).task_id;
    expect(await h.mediaRuntime.worker.runOnce()).toBe(true); // submit
    fastForwardTaskNextRun(h.db, t404);
    expect(await h.mediaRuntime.worker.runOnce()).toBe(true); // poll -> 404 -> reconciling
    expect(h.mediaRuntime.mediaRepo.getTaskById(t404)?.status).toBe(
      'reconciling',
    );
    expect(sub2.calls.filter((c) => c.method === 'POST')).toHaveLength(1);

    // (b) Untrusted external image URL -> blocked before connecting, zero cred leak, reconciling!
    mode = 'untrusted_url';
    const rUntrusted = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row5-untrusted',
      },
      body: JSON.stringify({ model: 'flux-row5-strict', prompt: 'untrusted' }),
    });
    const tUntrusted = ((await rUntrusted.json()) as { task_id: string }).task_id;
    for (let i = 0; i < 4; i += 1) {
      fastForwardTaskNextRun(h.db, tUntrusted);
      if (!(await h.mediaRuntime.worker.runOnce())) break;
    }
    expect(h.mediaRuntime.mediaRepo.getTaskById(tUntrusted)?.status).toBe(
      'reconciling',
    );
    expect(untrustedHost.calls).toHaveLength(0); // NEVER contacted untrusted URL!
    expect(sub2.calls.filter((c) => c.method === 'POST')).toHaveLength(2); // Zero re-POST!

    // (c) Mid-download failure (503 on first CDN hit) -> retries collect WITHOUT re-POST!
    mode = 'flaky_download';
    const rFlaky = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row5-flaky',
      },
      body: JSON.stringify({ model: 'flux-row5-local', prompt: 'flaky' }),
    });
    const tFlaky = ((await rFlaky.json()) as { task_id: string }).task_id;
    for (let i = 0; i < 8; i += 1) {
      fastForwardTaskNextRun(h.db, tFlaky);
      if (!(await h.mediaRuntime.worker.runOnce())) break;
    }
    expect(h.mediaRuntime.mediaRepo.getTaskById(tFlaky)?.status).toBe(
      'succeeded',
    );
    expect(flakyCdnHits).toBe(2);
    expect(sub2.calls.filter((c) => c.method === 'POST')).toHaveLength(3); // Strictly 1 POST for flaky!
    expect(trustedCdn.calls.every((c) => !c.hasAuthHeader)).toBe(true);

    // (d) Partial delivery: requested n=2 (hold ¥0.80), delivered 1 -> settles ¥0.40 and releases ¥0.40!
    mode = 'partial_delivery';
    const rPartial = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row5-partial',
      },
      body: JSON.stringify({
        model: 'flux-row5-local',
        prompt: 'partial n=2',
        n: 2,
      }),
    });
    expect(rPartial.status).toBe(202);
    const tPartial = ((await rPartial.json()) as { task_id: string }).task_id;
    for (let i = 0; i < 6; i += 1) {
      fastForwardTaskNextRun(h.db, tPartial);
      if (!(await h.mediaRuntime.worker.runOnce())) break;
    }
    const finalPartial = h.mediaRuntime.mediaRepo.getTaskById(tPartial)!;
    expect(finalPartial.status).toBe('succeeded');

    const partialLog = h.db.raw
      .prepare('SELECT cost_cny FROM request_logs WHERE id = ?')
      .get(finalPartial.requestId) as { cost_cny: number };
    expect(partialLog.cost_cny).toBeCloseTo(0.4, 6); // Paid for 1 delivered unit, NOT 2!

    const partialHolds = h.mediaRuntime.holdsRepo.listHoldsForTask(tPartial);
    expect(partialHolds.every((hl) => hl.status === 'settled')).toBe(true);
    const totalSettledMicro = partialHolds.reduce(
      (s, hl) => s + hl.settledMicroCny,
      0,
    );
    const totalReleasedMicro = partialHolds.reduce(
      (s, hl) => s + hl.releasedMicroCny,
      0,
    );
    expect(totalSettledMicro).toBe(400_000);
    expect(totalReleasedMicro).toBe(400_000);

    // Zero reconciliation drift!
    h.db.flushGroupCommit({ rethrow: true });
    const recon = runLedgerReconciliationCheck({ db: h.db });
    expect(recon.allOk).toBe(true);
    expect(recon.ledgerSumMicro).toBe(0);
  });

  it('Row 6 + Guards + Ops API: enforces sub-key scope/model/cross-key/revoked isolation, zero poll/download consumption, /v1/responses & /v1beta guards, channel media-profiles CRUD, backup/restore, and label-safe /metrics', async () => {
    const h = buildTestHarness();
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        workerClaimingEnabled: true,
        publicBaseUrl: 'https://assets.example.invalid',
      },
      observability: {
        ...h.db.getSystemSettings().observability,
        metricsEnabled: true,
      },
    });

    const pool = await startHttpServer((_req, _buf, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1_760_000_100,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });

    const ch = h.repo.createChannel({
      name: 'Row6-Pool',
      providerPreset: 'new-api-relay',
      baseUrl: pool.origin,
      apiKey: 'sk-row6-pool',
      protocols: ['openai-images', 'openai-responses', 'gemini'],
      upstreamModel: 'flux-row6',
      modelPatterns: ['flux-row6', 'gemini-2.5-flash'],
      enabled: true,
    });

    // 1) Operator CRUD for /api/channels/:id/media-profiles (ZERO outbound requests!)
    const createProfileRes = await h.app.request(
      `/api/channels/${ch.id}/media-profiles`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'mp_row6_crud',
          enabled: true,
          verifiedAt: Date.now(),
          entryModel: 'flux-row6',
          upstreamModel: 'flux-row6',
          operation: 'image_generate',
          adapterId: 'relay-images-sync',
          credentialGroup: 'default',
          submitModes: ['sync'],
          supportsCancel: false,
          allowedSizes: ['1024x1024'],
          allowedQualities: ['standard'],
          defaultSize: '1024x1024',
          defaultQuality: 'standard',
          autoSpecPolicy: 'pin_default',
          maxBatchN: 2,
          partialDeliveryPolicy: 'by_delivered_units',
          supportedResponseFormats: ['b64_json'],
          defaultResponseFormat: 'b64_json',
          allowedDownloadDomains: [],
          pricing: {
            pricingVersion: 1,
            priceSource: 'cost_plus_multiplier',
            meteringMode: 'per_image',
            purchaseCurrency: 'CNY',
            purchaseFxMicroCnyPerUnit: 1_000_000,
            saleMultiplierMicro: 1_000_000,
            specRates: [
              { size: '1024x1024', quality: 'standard', unitAmount: 200_000 },
            ],
          },
        }),
      },
    );
    expect(createProfileRes.status).toBe(201);
    expect(pool.calls).toHaveLength(0); // Saving profile MUST NEVER trigger inference!

    const listProfilesRes = await h.app.request(
      `/api/channels/${ch.id}/media-profiles`,
    );
    expect(listProfilesRes.status).toBe(200);
    const listed = (await listProfilesRes.json()) as {
      profiles: Array<{ id: string }>;
    };
    expect(listed.profiles.map((p) => p.id)).toContain('mp_row6_crud');

    // Create two sub-keys sharing the SAME wallet member, plus restricted/revoked keys
    const sharedWallet = h.repo.createMember({
      name: 'Shared Wallet',
      totalCostLimitCny: 20,
    });
    const key1 = h.repo.createApiKey({
      name: 'wallet-subkey-1',
      memberId: sharedWallet.id,
      scopes: ['openai-images'],
    });
    const key2 = h.repo.createApiKey({
      name: 'wallet-subkey-2',
      memberId: sharedWallet.id,
      scopes: ['openai-images'],
    });
    const modelRestrictedKey = h.repo.createApiKey({
      name: 'model-limited',
      memberId: sharedWallet.id,
      allowedModels: ['other-model-only'],
      modelAliases: { 'other-model-only': 'flux-row6' }, // attempt alias escalation!
    });
    const chatOnlyKey = h.repo.createApiKey({
      name: 'chat-only',
      memberId: sharedWallet.id,
      scopes: ['openai-chat'],
    });

    // 2) Sub-key model restriction (blocks alias escalation!) & protocol scope restriction
    const aliasBlocked = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${modelRestrictedKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row6-alias-blocked-1',
      },
      body: JSON.stringify({ model: 'other-model-only', prompt: 'escalate' }),
    });
    expect(aliasBlocked.status).toBe(403);
    expect(((await aliasBlocked.json()) as { error: { code: string } }).error.code).toBe(
      'model_not_allowed',
    );

    const scopeBlocked = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${chatOnlyKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row6-scope-blocked-1',
      },
      body: JSON.stringify({ model: 'flux-row6', prompt: 'no image scope' }),
    });
    expect(scopeBlocked.status).toBe(403);
    expect(pool.calls).toHaveLength(0);

    // 3) Entry guards: /v1/responses image_generation & /v1beta IMAGE modality / managed model -> 403!
    const responsesBlocked = await h.app.request('/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${chatOnlyKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4.1',
        input: 'draw a cat',
        tools: [{ type: 'image_generation' }],
      }),
    });
    expect(responsesBlocked.status).toBe(403);

    const geminiModalityBlocked = await h.app.request(
      '/v1beta/models/gemini-2.5-flash:generateContent',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': key1.plaintextKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'draw a dog' }] }],
          generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
        }),
      },
    );
    expect(geminiModalityBlocked.status).toBe(403);

    const geminiManagedModelBlocked = await h.app.request(
      '/v1beta/models/flux-row6:generateContent',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': key1.plaintextKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'bypass' }] }],
        }),
      },
    );
    expect(geminiManagedModelBlocked.status).toBe(403);
    expect(pool.calls).toHaveLength(0);

    // 4) key1 submits async task -> channel DELETE blocked (409) while in-flight!
    const subRes = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key1.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'row6-isolation-task',
      },
      body: JSON.stringify({ model: 'flux-row6', prompt: 'owner isolation' }),
    });
    expect(subRes.status).toBe(202);
    const taskId = ((await subRes.json()) as { task_id: string }).task_id;

    const delBlocked = await h.app.request(`/api/channels/${ch.id}`, {
      method: 'DELETE',
    });
    expect(delBlocked.status).toBe(409);
    expect(((await delBlocked.json()) as { error: string }).error).toBe(
      'active_media_tasks_exist',
    );

    // 5) key2 (same wallet, different key!) CANNOT poll or cancel key1's task!
    expect(
      (
        await h.app.request(`/v1/images/tasks/${taskId}`, {
          headers: { authorization: `Bearer ${key2.plaintextKey}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(`/v1/images/tasks/${taskId}/cancel`, {
          method: 'POST',
          headers: { authorization: `Bearer ${key2.plaintextKey}` },
        })
      ).status,
    ).toBe(404);

    // 6) Close asyncTasksEnabled while task is in-flight -> new submit rejected (503), in-flight still completes & downloads!
    await h.app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ media: { asyncTasksEnabled: false } }),
    });
    const newWhileClosed = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key1.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'flux-row6', prompt: 'should fail 503' }),
    });
    expect(newWhileClosed.status).toBe(503);

    for (let i = 0; i < 6; i += 1) {
      if (!(await h.mediaRuntime.worker.runOnce())) break;
    }

    // Snapshot request_logs and ledger_entries before polling & downloading
    const logsBeforePoll = (
      h.db.raw.prepare('SELECT COUNT(*) AS cnt FROM request_logs').get() as {
        cnt: number;
      }
    ).cnt;
    const ledgerBeforePoll = (
      h.db.raw.prepare('SELECT COUNT(*) AS cnt FROM ledger_entries').get() as {
        cnt: number;
      }
    ).cnt;

    // key1 polls 3 times & downloads 2 times -> ZERO additional consumption logs or ledger rows!
    let assetId = '';
    for (let i = 0; i < 3; i += 1) {
      const p = await h.app.request(`/v1/images/tasks/${taskId}`, {
        headers: { authorization: `Bearer ${key1.plaintextKey}` },
      });
      expect(p.status).toBe(200);
      const v = (await p.json()) as {
        status: string;
        result?: { data: Array<{ asset_id: string }> };
      };
      expect(v.status).toBe('completed');
      assetId = v.result!.data[0]!.asset_id;
    }

    // key2 CANNOT download key1's asset via /v1/images/assets/:assetId!
    expect(
      (
        await h.app.request(`/v1/images/assets/${assetId}`, {
          headers: { authorization: `Bearer ${key2.plaintextKey}` },
        })
      ).status,
    ).toBe(404);

    // key1 downloads twice cleanly
    for (let i = 0; i < 2; i += 1) {
      const d = await h.app.request(`/v1/images/assets/${assetId}`, {
        headers: { authorization: `Bearer ${key1.plaintextKey}` },
      });
      expect(d.status).toBe(200);
      await d.arrayBuffer();
    }

    // Assert polling & downloading produced ZERO new request_logs or ledger entries,
    // and strictly ONE billed consumption row exists!
    const logsAfterPoll = (
      h.db.raw.prepare('SELECT COUNT(*) AS cnt FROM request_logs').get() as {
        cnt: number;
      }
    ).cnt;
    const ledgerAfterPoll = (
      h.db.raw.prepare('SELECT COUNT(*) AS cnt FROM ledger_entries').get() as {
        cnt: number;
      }
    ).cnt;
    const billedLogCount = (
      h.db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM request_logs WHERE cost_cny > 0')
        .get() as { cnt: number }
    ).cnt;
    expect(logsAfterPoll).toBe(logsBeforePoll);
    expect(ledgerAfterPoll).toBe(ledgerBeforePoll);
    expect(billedLogCount).toBe(1);

    // 7) Revoke key1 -> blocked (401) on poll, cancel, and asset download!
    h.repo.updateApiKey(key1.record.id, { enabled: false });
    expect(
      (
        await h.app.request(`/v1/images/tasks/${taskId}`, {
          headers: { authorization: `Bearer ${key1.plaintextKey}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await h.app.request(`/v1/images/assets/${assetId}`, {
          headers: { authorization: `Bearer ${key1.plaintextKey}` },
        })
      ).status,
    ).toBe(401);

    // 8) Backup export & import preserves media settings & mediaProfiles cleanly
    const expRes = await h.app.request('/api/settings/export');
    expect(expRes.status).toBe(200);
    const bundle = (await expRes.json()) as {
      schemaVersion: number;
      settings: { media: { publicBaseUrl: string } };
      mediaProfiles: Array<{ id: string }>;
    };
    expect(bundle.schemaVersion).toBe(4);
    expect(bundle.settings.media.publicBaseUrl).toBe(
      'https://assets.example.invalid',
    );
    expect(bundle.mediaProfiles.map((p) => p.id)).toContain('mp_row6_crud');

    // Delete profile then restore via /api/settings/import
    const delProfRes = await h.app.request(
      `/api/channels/${ch.id}/media-profiles/mp_row6_crud`,
      { method: 'DELETE' },
    );
    expect(delProfRes.status).toBe(200);
    expect(h.mediaRuntime.mediaRepo.getMediaProfile('mp_row6_crud')).toBeNull();

    const impRes = await h.app.request('/api/settings/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'merge', bundle }),
    });
    expect(impRes.status).toBe(200);
    expect(
      h.mediaRuntime.mediaRepo.getMediaProfile('mp_row6_crud')?.entryModel,
    ).toBe('flux-row6');

    // 9) Prometheus /metrics renders media metrics with ZERO user/key/task IDs in labels!
    const metricsRes = await h.app.request('/metrics');
    expect(metricsRes.status).toBe(200);
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain(
      'flash_studio_media_tasks_total{status="succeeded",operation="image_generate"} 1',
    );
    expect(metricsText).toContain('flash_studio_media_reconciling_tasks 0');
    expect(metricsText).toContain('flash_studio_media_active_holds_count 0');
    expect(metricsText).toContain(
      'flash_studio_media_active_holds_micro_cny 0',
    );
    expect(metricsText).not.toContain(taskId);
    expect(metricsText).not.toContain(key1.record.id);
    expect(metricsText).not.toContain(sharedWallet.id);
  });

  it('M4.3 + M4.4: handles Sub2API async-disabled 404 cleanly (full hold release), falls back to async_over_sync when nativeAsyncEnabled is OFF, preserves immutable task snapshot across profile edits, and runs start/stop recovery cleanly', async () => {
    const h = buildTestHarness();
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        nativeAsyncEnabled: true,
        workerClaimingEnabled: true,
        maxActiveImageTasksPerPrincipal: 6,
      },
    });

    const sub2 = await startHttpServer((req, _buf, res, rec) => {
      if (req.method === 'POST' && rec.path === '/v1/images/generations/async') {
        // Simulate Sub2API instance without ASYNC_IMAGE_TASKS storage enabled
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'async image storage not enabled' },
          }),
        );
        return;
      }
      if (req.method === 'POST' && rec.path === '/v1/images/generations') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            created: 1_760_000_200,
            data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ch = h.repo.createChannel({
      name: 'Sub2-Fallback-Pool',
      providerPreset: 'sub2api-relay',
      baseUrl: `${sub2.origin}/v1`,
      apiKey: 'sk-sub2-fallback',
      protocols: ['openai-images'],
      upstreamModel: 'flux-fallback',
      modelPatterns: ['flux-fallback'],
      enabled: true,
    });
    h.mediaRuntime.mediaRepo.upsertMediaProfile(
      makeSub2ApiAsyncProfile({
        id: 'mp_sub2_fallback',
        channelId: ch.id,
        entryModel: 'flux-fallback',
        upstreamModel: 'flux-fallback',
        allowedDownloadDomains: ['127.0.0.1'],
        submitModes: ['native_async', 'sync'],
        unitPurchaseMicroCny: 200_000, // ¥0.20
      }),
    );

    const member = h.repo.createMember({
      name: 'Fallback User',
      totalCostLimitCny: 10,
    });
    const apiKey = h.repo.createApiKey({
      name: 'fallback-key',
      memberId: member.id,
    });

    // 1) With nativeAsyncEnabled: true, upstream 404 on /async fails cleanly & releases 100% of hold!
    const rDisabled = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'm43-async-404',
      },
      body: JSON.stringify({ model: 'flux-fallback', prompt: '404 async' }),
    });
    expect(rDisabled.status).toBe(202);
    const tDisabled = ((await rDisabled.json()) as { task_id: string }).task_id;
    expect(await h.mediaRuntime.worker.runOnce()).toBe(true);
    const failedTask = h.mediaRuntime.mediaRepo.getTaskById(tDisabled)!;
    expect(failedTask.status).toBe('failed');
    expect(failedTask.errorCode).toBe('unsupported_delivery_mode');
    expect(h.mediaRuntime.holdsRepo.countActiveHoldsForTerminalTasks()).toBe(0);

    // 2) Turn OFF nativeAsyncEnabled -> same profile automatically falls back to async_over_sync!
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        nativeAsyncEnabled: false,
      },
    });
    const rFallback = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'm43-fallback-sync',
      },
      body: JSON.stringify({ model: 'flux-fallback', prompt: 'sync fallback' }),
    });
    expect(rFallback.status).toBe(202);
    const tFallback = ((await rFallback.json()) as { task_id: string }).task_id;
    expect(
      h.mediaRuntime.mediaRepo.getTaskById(tFallback)?.executionStrategy,
    ).toBe('async_over_sync');

    // Mutate live profile price AFTER task creation (¥0.20 -> ¥9.99) & disable profile!
    // Already-created task MUST settle using its immutable ¥0.20 snapshot!
    h.mediaRuntime.mediaRepo.upsertMediaProfile({
      ...makeSub2ApiAsyncProfile({
        id: 'mp_sub2_fallback',
        channelId: ch.id,
        entryModel: 'flux-fallback',
        upstreamModel: 'flux-fallback',
        allowedDownloadDomains: ['127.0.0.1'],
        submitModes: ['native_async', 'sync'],
        unitPurchaseMicroCny: 9_990_000,
      }),
      enabled: false,
    });

    // Exercise formal start() / stop() lifecycle while task completes via worker!
    h.mediaRuntime.start();
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const cur = h.mediaRuntime.mediaRepo.getTaskById(tFallback);
      if (cur?.status === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    await h.mediaRuntime.stop(2_000);

    const settledTask = h.mediaRuntime.mediaRepo.getTaskById(tFallback)!;
    expect(settledTask.status).toBe('succeeded');
    const log = h.db.raw
      .prepare('SELECT cost_cny FROM request_logs WHERE id = ?')
      .get(settledTask.requestId) as { cost_cny: number };
    expect(log.cost_cny).toBeCloseTo(0.2, 6); // Settled at locked ¥0.20 snapshot, NOT ¥9.99!

    h.db.flushGroupCommit({ rethrow: true });
    const recon = runLedgerReconciliationCheck({ db: h.db });
    expect(recon.allOk).toBe(true);
    expect(recon.ledgerSumMicro).toBe(0);
  });
});
