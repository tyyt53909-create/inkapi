import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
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

const TEST_SECRET = 'media-m5-release-drill-secret-abcdef0123456789';
const REPO_ROOT = path.resolve(process.cwd());

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openHandles: Array<{
  mediaRuntime: MediaGatewayRuntime;
  runtime: RuntimeState;
  db: FlashDatabase;
}> = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const h of openHandles.splice(0)) {
    await h.mediaRuntime.stop(3_000).catch(() => {});
    try {
      h.runtime.close();
    } catch {
      // ignore
    }
    try {
      h.db.close();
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

function bootDir(dir: string) {
  const dbPath = path.join(dir, 'flash-studio.db');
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
  openHandles.push({ mediaRuntime, runtime, db });
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    mediaRuntime,
    startedAt: Date.now(),
  });
  return { dir, dbPath, config, db, repo, runtime, mediaRuntime, app };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

describe('M5.4 · Release Drill (Backup/Restore/Pause/Resume) & 100-Task 4-Slot Concurrency Stress', () => {
  it('completes full temp-dir migration -> backup (--include-media) -> fresh-dir restore -> pause new orders -> keep fetching -> reopen drill', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-m5-drill-src-'));
    const backupDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'flash-m5-drill-bak-'),
    );
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-m5-drill-dst-'));
    tempDirs.push(dirA, backupDir, dirB);

    const pngBytes = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1_760_000_800,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    openServers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    const origin = `http://127.0.0.1:${addr.port}`;
    registerTestLoopbackOrigin(origin);

    // 1) Boot source instance, produce 1 completed async task + stored image asset
    const src = bootDir(dirA);
    src.db.updateSystemSettings({
      media: {
        ...src.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        workerClaimingEnabled: true,
        publicBaseUrl: 'https://drill.example.invalid',
      },
    });
    const ch = src.repo.createChannel({
      name: 'Drill-Pool',
      providerPreset: 'new-api-relay',
      baseUrl: origin,
      apiKey: 'sk-drill-key',
      protocols: ['openai-images'],
      upstreamModel: 'flux-drill',
      modelPatterns: ['flux-drill'],
      enabled: true,
    });
    src.mediaRuntime.mediaRepo.upsertMediaProfile({
      id: 'mp_drill',
      version: 1,
      channelId: ch.id,
      enabled: true,
      verifiedAt: Date.now(),
      entryModel: 'flux-drill',
      upstreamModel: 'flux-drill',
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
    });
    const member = src.repo.createMember({
      name: 'Drill User',
      totalCostLimitCny: 10,
    });
    const apiKey = src.repo.createApiKey({
      name: 'drill-key',
      memberId: member.id,
    });

    const sub = await src.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'drill-task-1',
      },
      body: JSON.stringify({ model: 'flux-drill', prompt: 'backup drill' }),
    });
    expect(sub.status).toBe(202);
    const taskId = ((await sub.json()) as { task_id: string }).task_id;
    for (let i = 0; i < 6; i += 1) {
      if (!(await src.mediaRuntime.worker.runOnce())) break;
    }
    expect(src.mediaRuntime.mediaRepo.getTaskById(taskId)?.status).toBe(
      'succeeded',
    );
    src.db.flushGroupCommit({ rethrow: true });

    // 2) Run real backup-db.mjs --include-media
    const bakStdout = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts/backup-db.mjs'),
        '--db',
        src.dbPath,
        '--out-dir',
        backupDir,
        '--include-media',
        '--json',
      ],
      { encoding: 'utf8' },
    );
    const bakResult = JSON.parse(bakStdout) as {
      ok: boolean;
      backupPath: string;
      ledgerZeroSumOk: boolean;
      mediaTasksCount: number;
      mediaFilesCount: number;
    };
    expect(bakResult.ok).toBe(true);
    expect(bakResult.ledgerZeroSumOk).toBe(true);
    expect(bakResult.mediaTasksCount).toBe(1);
    expect(bakResult.mediaFilesCount).toBe(1);
    // Default scheduled backups must be restorable too, even without the flag.
    const autoBackup = JSON.parse(execFileSync(process.execPath, [
      path.join(REPO_ROOT, 'scripts/backup-db.mjs'),
      '--db', src.dbPath, '--out-dir', backupDir, '--json',
    ], { encoding: 'utf8' }));
    expect(autoBackup.mediaFilesCount).toBe(1);

    // 3) Restore into brand-new directory dirB via real restore-db.mjs
    const targetDbPath = path.join(dirB, 'flash-studio.db');
    const resStdout = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts/restore-db.mjs'),
        '--from',
        bakResult.backupPath,
        '--db',
        targetDbPath,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    const resResult = JSON.parse(resStdout) as {
      ok: boolean;
      sha256Verified: boolean;
      ledgerZeroSumOk: boolean;
      mediaTasksCount: number;
      mediaFilesRestored: number;
    };
    expect(resResult.ok).toBe(true);
    expect(resResult.sha256Verified).toBe(true);
    expect(resResult.ledgerZeroSumOk).toBe(true);
    expect(resResult.mediaTasksCount).toBe(1);
    expect(resResult.mediaFilesRestored).toBe(1);

    // 4) Boot fresh instance in dirB -> pause new orders -> keep fetching existing -> reopen!
    const dst = bootDir(dirB);
    expect(runLedgerReconciliationCheck({ db: dst.db }).allOk).toBe(true);

    dst.db.updateSystemSettings({
      media: {
        ...dst.db.getSystemSettings().media,
        asyncTasksEnabled: false,
      },
    });
    const blockedNew = await dst.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'drill-paused-2',
      },
      body: JSON.stringify({ model: 'flux-drill', prompt: 'paused' }),
    });
    expect(blockedNew.status).toBe(503);

    // Existing task & ticket download STILL work from restored dirB!
    const pollRestored = await dst.app.request(`/v1/images/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
    });
    expect(pollRestored.status).toBe(200);
    const viewRestored = (await pollRestored.json()) as {
      status: string;
      result?: { data: Array<{ url: string }> };
    };
    expect(viewRestored.status).toBe('completed');
    const ticketPath = new URL(viewRestored.result!.data[0]!.url).pathname;
    const dlRestored = await dst.app.request(ticketPath);
    expect(dlRestored.status).toBe(200);
    expect(Buffer.from(await dlRestored.arrayBuffer()).equals(pngBytes)).toBe(
      true,
    );

    // Reopen admission -> new task succeeds cleanly!
    dst.db.updateSystemSettings({
      media: {
        ...dst.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        workerClaimingEnabled: true,
      },
    });
    const reopenedSub = await dst.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'drill-reopened-3',
      },
      body: JSON.stringify({ model: 'flux-drill', prompt: 'reopened ok' }),
    });
    expect(reopenedSub.status).toBe(202);
    const t3 = ((await reopenedSub.json()) as { task_id: string }).task_id;
    for (let i = 0; i < 6; i += 1) {
      if (!(await dst.mediaRuntime.worker.runOnce())) break;
    }
    expect(dst.mediaRuntime.mediaRepo.getTaskById(t3)?.status).toBe(
      'succeeded',
    );
    dst.db.flushGroupCommit({ rethrow: true });
    expect(runLedgerReconciliationCheck({ db: dst.db }).allOk).toBe(true);
  });

  it('runs 100 async media tasks sharing 4 global outbound slots with zero over-concurrency, zero duplicate billing, full drain, and bounded chat P95 impact', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-m5-stress-'));
    tempDirs.push(dir);

    let inFlightImages = 0;
    let peakInFlightImages = 0;
    let totalImageCalls = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/v1/chat/completions') {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'chatcmpl_stress',
                object: 'chat.completion',
                created: 1_760_000_900,
                model: 'deepseek-chat',
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: 'ok' },
                    finish_reason: 'stop',
                  },
                ],
                usage: {
                  prompt_tokens: 10,
                  completion_tokens: 5,
                  total_tokens: 15,
                },
              }),
            );
          }, 5);
          return;
        }
        inFlightImages += 1;
        totalImageCalls += 1;
        if (inFlightImages > peakInFlightImages) {
          peakInFlightImages = inFlightImages;
        }
        setTimeout(() => {
          inFlightImages -= 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              created: 1_760_000_900,
              data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
            }),
          );
        }, 12);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    openServers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    const origin = `http://127.0.0.1:${addr.port}`;
    registerTestLoopbackOrigin(origin);

    const h = bootDir(dir);
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        workerClaimingEnabled: true,
        maxActiveImageTasksPerPrincipal: 100,
        maxGlobalOutboundSlots: 4,
        maxPerChannelOutboundSlots: 4,
      },
    });
    // Use the worker created before the settings update to exercise live limits.
    const { app, mediaRuntime: stressMediaRuntime } = h;

    const ch = h.repo.createChannel({
      name: 'Stress-Pool',
      // Measure gateway overhead, excluding the subscription relay's intentional
      // 800–1400ms request spacing. Pacing itself is covered by the shield tests.
      protectionPolicy: { preset: 'custom', minIntervalMs: 0, jitterMs: 0 },
      providerPreset: 'new-api-relay',
      baseUrl: origin,
      apiKey: 'sk-stress-key',
      protocols: ['openai-chat', 'openai-images'],
      upstreamModel: '*',
      modelPatterns: ['deepseek-chat', 'flux-stress'],
      maxConcurrency: 50,
      enabled: true,
    });
    stressMediaRuntime.mediaRepo.upsertMediaProfile({
      id: 'mp_stress',
      version: 1,
      channelId: ch.id,
      enabled: true,
      verifiedAt: Date.now(),
      entryModel: 'flux-stress',
      upstreamModel: 'flux-stress',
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
      maxBatchN: 1,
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
          { size: '1024x1024', quality: 'standard', unitAmount: 100_000 }, // ¥0.10
        ],
      },
    });

    const member = h.repo.createMember({
      name: 'Stress User',
      totalCostLimitCny: 200,
    });
    const apiKey = h.repo.createApiKey({
      name: 'stress-key',
      memberId: member.id,
    });

    // 1) Measure idle baseline chat P95 (8 requests)
    const idleChatMs: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const t0 = performance.now();
      const r = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      expect(r.status).toBe(200);
      idleChatMs.push(performance.now() - t0);
    }
    const idleP95 = percentile(idleChatMs, 95);
    const rssBeforeMb = process.memoryUsage().rss / (1024 * 1024);

    // 2) Submit 100 async image tasks across 5 sub-keys sharing 4 global outbound slots
    const stressKeys = [
      apiKey,
      h.repo.createApiKey({ name: 'stress-key-2', memberId: member.id }),
      h.repo.createApiKey({ name: 'stress-key-3', memberId: member.id }),
      h.repo.createApiKey({ name: 'stress-key-4', memberId: member.id }),
      h.repo.createApiKey({ name: 'stress-key-5', memberId: member.id }),
    ];
    const taskIds: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const k = stressKeys[i % stressKeys.length]!;
      const r = await app.request('/v1/images/generations/async', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${k.plaintextKey}`,
          'content-type': 'application/json',
          'idempotency-key': `stress-100-${i}`,
        },
        body: JSON.stringify({
          model: 'flux-stress',
          prompt: `stress image #${i}`,
          n: 1,
          size: '1024x1024',
          quality: 'standard',
        }),
      });
      expect(r.status).toBe(202);
      const body = (await r.json()) as { task_id: string };
      taskIds.push(body.task_id);
    }

    // 3) Drain all 100 tasks using the real worker loop (4 global outbound slots!)
    // while running concurrent chat probes to compare P95 latency!
    stressMediaRuntime.start();
    const loadChatMs: number[] = [];
    let chatProbesSent = 0;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (chatProbesSent < 8) {
        const t0 = performance.now();
        const cr = await app.request('/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.plaintextKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'deepseek-chat',
            messages: [{ role: 'user', content: 'ping under load' }],
          }),
        });
        expect(cr.status).toBe(200);
        loadChatMs.push(performance.now() - t0);
        chatProbesSent += 1;
      }
      const doneRow = h.db.raw
        .prepare("SELECT COUNT(*) AS cnt FROM media_tasks WHERE status = 'succeeded'")
        .get() as { cnt: number };
      if (doneRow.cnt === 100) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await stressMediaRuntime.stop(3_000);

    const loadP95 = percentile(loadChatMs, 95);
    const rssAfterMb = process.memoryUsage().rss / (1024 * 1024);

    // Core M5.4 invariants:
    expect(peakInFlightImages).toBeGreaterThan(2); // Factory per-channel limit was 2.
    expect(peakInFlightImages).toBeLessThanOrEqual(4); // Strictly capped at 4 slots!
    expect(totalImageCalls).toBe(100); // Zero duplicate generation calls!

    const succeededCnt = (
      h.db.raw
        .prepare("SELECT COUNT(*) AS cnt FROM media_tasks WHERE status = 'succeeded'")
        .get() as { cnt: number }
    ).cnt;
    expect(succeededCnt).toBe(100);

    const mediaLogsCnt = (
      h.db.raw
        .prepare(
          "SELECT COUNT(*) AS cnt FROM request_logs WHERE request_model = 'flux-stress'",
        )
        .get() as { cnt: number }
    ).cnt;
    expect(mediaLogsCnt).toBe(100); // Zero duplicate consumption!

    expect(
      stressMediaRuntime.holdsRepo.countActiveHoldsForTerminalTasks(),
    ).toBe(0);
    h.db.flushGroupCommit({ rethrow: true });
    const recon = runLedgerReconciliationCheck({ db: h.db });
    expect(recon.allOk).toBe(true);
    expect(recon.ledgerSumMicro).toBe(0);

    // Sanity check chat P95 didn't degrade pathologically under 4-slot media load (< 500ms)
    expect(idleP95).toBeLessThan(500);
    expect(loadP95).toBeLessThan(500);
    console.info(
      `[M5.4 Stress] 100 tasks / peakSlots=${peakInFlightImages}/4 | chatP95 idle=${idleP95.toFixed(1)}ms load=${loadP95.toFixed(1)}ms | rss=${rssBeforeMb.toFixed(1)}->${rssAfterMb.toFixed(1)}MB`,
    );
  }, 30_000);
});
