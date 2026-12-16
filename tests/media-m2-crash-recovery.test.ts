import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMediaAssetStore } from '../server/core/media/assets/asset-store.js';
import { MediaTaskService } from '../server/core/media/service.js';
import { computeCredentialRef } from '../server/core/media/state.js';
import {
  MediaTaskWorker,
  type MediaAdapterExecutor,
  type MediaWorkerStageHookName,
} from '../server/core/media/worker.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { MediaRepository } from '../server/db/media/media-repo.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { TINY_VALID_PNG_BASE64 } from './fixtures/media/mock-relay-pools.js';
import { makeSub2ApiAsyncGenerateProfile } from './fixtures/media/pool-profiles.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];
const SECRET = 'media-m2-crash-drill-secret-0123456789';
const UPSTREAM_KEY = 'sk-drill-upstream-key-A';

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface DrillUpstream {
  origin: string;
  submitPostCount: () => number;
  pollGetCount: () => number;
  imageDownloadCount: () => number;
}

async function startDrillUpstream(): Promise<DrillUpstream> {
  const pngBytes = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
  let submitPosts = 0;
  let pollGets = 0;
  let imageDownloads = 0;
  const tasks = new Map<string, { auth: string }>();

  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const urlPath = req.url ?? '/';
      if (req.method === 'POST' && urlPath === '/v1/images/generations/async') {
        submitPosts += 1;
        const id = `remote_drill_${submitPosts}`;
        tasks.set(id, { auth: String(req.headers.authorization ?? '') });
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            task_id: id,
            status: 'processing',
            poll_url: `/v1/images/tasks/${id}`,
          }),
        );
        return;
      }
      if (req.method === 'GET' && urlPath.startsWith('/v1/images/tasks/')) {
        pollGets += 1;
        const id = urlPath.slice('/v1/images/tasks/'.length);
        const rec = tasks.get(id);
        if (!rec || rec.auth !== String(req.headers.authorization ?? '')) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'task_not_found' } }));
          return;
        }
        const addr = srv.address();
        const port = addr && typeof addr !== 'string' ? addr.port : 0;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            task_id: id,
            status: 'completed',
            result: {
              data: [{ url: `http://127.0.0.1:${port}/cdn/${id}.png` }],
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && urlPath.startsWith('/cdn/')) {
        imageDownloads += 1;
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const origin = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(origin);
  return {
    origin,
    submitPostCount: () => submitPosts,
    pollGetCount: () => pollGets,
    imageDownloadCount: () => imageDownloads,
  };
}

function runCrashChild(env: {
  dbPath: string;
  mediaDir: string;
  upstreamOrigin: string;
  crashStage: MediaWorkerStageHookName;
}): Promise<{ code: number | null; stderr: string }> {
  const repoRoot = process.cwd();
  const tsxLoaderUrl = pathToFileURL(
    path.join(repoRoot, 'node_modules/tsx/dist/loader.mjs'),
  ).href;
  const tsxPreflight = path.join(repoRoot, 'node_modules/tsx/dist/preflight.cjs');
  const childScript = path.join(
    repoRoot,
    'tests/fixtures/media/crash-drill-child.ts',
  );

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--require', tsxPreflight, '--import', tsxLoaderUrl, childScript],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          DRILL_DB_PATH: env.dbPath,
          DRILL_MEDIA_DIR: env.mediaDir,
          DRILL_UPSTREAM_ORIGIN: env.upstreamOrigin,
          DRILL_MASTER_SECRET: SECRET,
          DRILL_CRASH_STAGE: env.crashStage,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stderr }));
  });
}

function makeParentExecutor(origin: string): MediaAdapterExecutor {
  const credRef = computeCredentialRef(UPSTREAM_KEY, SECRET);
  return {
    resolveTarget: () => ({
      trustedInstance: origin,
      credentialRef: credRef,
      allowedDownloadDomains: ['127.0.0.1'],
      allowPrivateNetwork: true,
    }),
    async submit({ snapshot, payload }) {
      const resp = await fetch(`${origin}/v1/images/generations/async`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${UPSTREAM_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: snapshot.upstreamModel,
          prompt: payload.prompt,
          n: payload.n,
        }),
      });
      const json = (await resp.json()) as { task_id: string };
      return {
        kind: 'accepted',
        upstreamTaskId: json.task_id,
        pollAfterMs: 10,
      };
    },
    async poll({ upstreamTaskId }) {
      const resp = await fetch(
        `${origin}/v1/images/tasks/${encodeURIComponent(upstreamTaskId)}`,
        { headers: { authorization: `Bearer ${UPSTREAM_KEY}` } },
      );
      const json = (await resp.json()) as {
        status: string;
        result?: { data?: Array<{ url?: string }> };
      };
      if (json.status === 'completed' && json.result?.data) {
        return {
          kind: 'completed',
          items: json.result.data.map((d, i) => ({ index: i, url: d.url })),
        };
      }
      return { kind: 'processing', progressPct: null, pollAfterMs: 10 };
    },
  };
}

async function setupScenario(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `flash-drill-${prefix}-`));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'drill.sqlite');
  const mediaDir = path.join(dir, 'media');
  const upstream = await startDrillUpstream();

  const db = new FlashDatabase(dbPath, { singleMerchant: true });
  const repo = new MediaRepository(db, SECRET);
  const store = new LocalMediaAssetStore(mediaDir);
  repo.upsertMediaProfile(makeSub2ApiAsyncGenerateProfile());

  const service = new MediaTaskService({
    repo,
    store,
    masterSecret: SECRET,
    publicBaseUrl: 'https://gw.example.invalid',
    authMode: 'test_stub',
    allowTestStubAuth: true,
  });

  const sub = await service.submitAsyncTask({
    principalScope: 'key:k_drill',
    ownerUserId: 'u_drill',
    apiKeyId: 'k_drill',
    caller: {},
    rawRequest: {
      operation: 'image_generate',
      delivery: 'async',
      model: 'studio-image',
      prompt: `crash drill ${prefix}`,
      size: '1024x1024',
      quality: 'standard',
      idempotencyKey: `drill-${prefix}`,
    },
    saleCreditsPerCny: 100,
    roundingMode: 'half_up',
  });
  expect(sub.ok).toBe(true);
  if (!sub.ok) throw new Error('Failed to create drill task');

  // Close parent DB handle cleanly before child process opens the SQLite file
  db.close();
  return { dir, dbPath, mediaDir, upstream, taskId: sub.task.id };
}

describe('Media M2.4 — Independent Child-Process Crash Recovery Drill (All 4 Windows)', () => {
  it('Window 1 (before_submit_intent): recovers cleanly and completes with exactly 1 remote POST', async () => {
    const sc = await setupScenario('w1');
    const childRes = await runCrashChild({
      dbPath: sc.dbPath,
      mediaDir: sc.mediaDir,
      upstreamOrigin: sc.upstream.origin,
      crashStage: 'before_submit_intent',
    });
    expect(childRes.code).toBe(99);
    expect(sc.upstream.submitPostCount()).toBe(0);

    // Restarted process opens same SQLite file, recovers leases, finishes task
    const db = new FlashDatabase(sc.dbPath, { singleMerchant: true });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(sc.mediaDir);
    const worker = new MediaTaskWorker({
      workerId: 'restarted-w1',
      repo,
      store,
      executor: makeParentExecutor(sc.upstream.origin),
      pollInitialMs: 10,
      pollMaxMs: 20,
    });

    const rec = worker.recoverOnStartup(Date.now(), {
      forceReleaseAllLeases: true,
    });
    expect(rec.releasedExpiredLeases).toBe(1);

    let now = Date.now();
    for (let i = 0; i < 6; i += 1) {
      await worker.runOnce(now);
      now += 100;
    }

    expect(sc.upstream.submitPostCount()).toBe(1);
    const finalTask = repo.getTaskById(sc.taskId)!;
    expect(finalTask.status).toBe('succeeded');
    const eventTypes = repo.listTaskEvents(sc.taskId).map((e) => e.eventType);
    expect(eventTypes).toContain('lease_recovered');
    expect(eventTypes).toContain('settled');
  });

  it('Window 2 (after_submit_before_record_remote_id): NEVER sends a second POST and moves task to reconciling', async () => {
    const sc = await setupScenario('w2');
    const childRes = await runCrashChild({
      dbPath: sc.dbPath,
      mediaDir: sc.mediaDir,
      upstreamOrigin: sc.upstream.origin,
      crashStage: 'after_submit_before_record_remote_id',
    });
    expect(childRes.code).toBe(99);
    // Upstream ALREADY accepted POST #1 before child crashed!
    expect(sc.upstream.submitPostCount()).toBe(1);

    const db = new FlashDatabase(sc.dbPath, { singleMerchant: true });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(sc.mediaDir);
    const worker = new MediaTaskWorker({
      workerId: 'restarted-w2',
      repo,
      store,
      executor: makeParentExecutor(sc.upstream.origin),
      pollInitialMs: 10,
      pollMaxMs: 20,
    });

    const rec = worker.recoverOnStartup(Date.now(), {
      forceReleaseAllLeases: true,
    });
    expect(rec.movedToReconcilingUncertain).toBe(1);

    // Running worker after recovery MUST NOT claim or re-POST the reconciling task!
    expect(await worker.runOnce(Date.now() + 100)).toBe(false);
    expect(sc.upstream.submitPostCount()).toBe(1);

    const finalTask = repo.getTaskById(sc.taskId)!;
    expect(finalTask.status).toBe('reconciling');
    const attempts = repo.listTaskAttempts(sc.taskId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.state).toBe('uncertain');
    const events = repo.listTaskEvents(sc.taskId).map((e) => e.eventType);
    expect(events).toEqual(['created', 'claimed', 'submit_intent', 'lease_recovered']);
  });

  it('Window 3 (after_record_remote_id): resumes polling with the original remote task ID and downloads image with 1 POST total', async () => {
    const sc = await setupScenario('w3');
    const childRes = await runCrashChild({
      dbPath: sc.dbPath,
      mediaDir: sc.mediaDir,
      upstreamOrigin: sc.upstream.origin,
      crashStage: 'after_record_remote_id',
    });
    expect(childRes.code).toBe(99);
    expect(sc.upstream.submitPostCount()).toBe(1);
    expect(sc.upstream.pollGetCount()).toBe(0);

    const db = new FlashDatabase(sc.dbPath, { singleMerchant: true });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(sc.mediaDir);
    const service = new MediaTaskService({
      repo,
      store,
      masterSecret: SECRET,
      publicBaseUrl: 'https://gw.example.invalid',
      authMode: 'test_stub',
      allowTestStubAuth: true,
    });
    const worker = new MediaTaskWorker({
      workerId: 'restarted-w3',
      repo,
      store,
      executor: makeParentExecutor(sc.upstream.origin),
      pollInitialMs: 10,
      pollMaxMs: 20,
    });

    worker.recoverOnStartup(Date.now(), { forceReleaseAllLeases: true });

    let now = Date.now() + 100;
    for (let i = 0; i < 6; i += 1) {
      await worker.runOnce(now);
      now += 100;
    }

    expect(sc.upstream.submitPostCount()).toBe(1);
    expect(sc.upstream.pollGetCount()).toBe(1);
    expect(sc.upstream.imageDownloadCount()).toBe(1);

    const finalTask = repo.getTaskById(sc.taskId)!;
    expect(finalTask.status).toBe('succeeded');

    const view = service.getTaskView(sc.taskId, 'key:k_drill');
    expect(view.ok && view.view.result?.data.length === 1).toBe(true);
    if (view.ok) {
      const dl = await service.openAuthorizedAssetDownload({
        assetId: view.view.result!.data[0]!.asset_id,
        principalScope: 'key:k_drill',
      });
      expect(dl.ok).toBe(true);
      if (dl.ok) dl.stream.destroy();
    }
  });

  it('Window 4 (after_asset_disk_write_before_commit): recovers collecting/settling without extra POST, delivers verified image, and sweeps orphan disk object', async () => {
    const sc = await setupScenario('w4');
    const childRes = await runCrashChild({
      dbPath: sc.dbPath,
      mediaDir: sc.mediaDir,
      upstreamOrigin: sc.upstream.origin,
      crashStage: 'after_asset_disk_write_before_commit',
    });
    expect(childRes.code).toBe(99);
    expect(sc.upstream.submitPostCount()).toBe(1);
    expect(sc.upstream.imageDownloadCount()).toBe(1);

    const db = new FlashDatabase(sc.dbPath, { singleMerchant: true });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(sc.mediaDir);
    const service = new MediaTaskService({
      repo,
      store,
      masterSecret: SECRET,
      publicBaseUrl: 'https://gw.example.invalid',
      authMode: 'test_stub',
      allowTestStubAuth: true,
    });

    // One file was written on disk before DB committed its reference
    expect((await store.listObjectKeys()).length).toBe(1);
    expect(repo.listTaskAssets(sc.taskId, 'output')).toHaveLength(0);

    const worker = new MediaTaskWorker({
      workerId: 'restarted-w4',
      repo,
      store,
      executor: makeParentExecutor(sc.upstream.origin),
      pollInitialMs: 10,
      pollMaxMs: 20,
    });
    worker.recoverOnStartup(Date.now(), { forceReleaseAllLeases: true });

    let now = Date.now() + 100;
    for (let i = 0; i < 6; i += 1) {
      await worker.runOnce(now);
      now += 100;
    }

    // Still strictly 1 remote POST; task finishes cleanly!
    expect(sc.upstream.submitPostCount()).toBe(1);
    expect(repo.getTaskById(sc.taskId)!.status).toBe('succeeded');

    // Orphan cleanup removes the pre-crash unreferenced disk object while preserving the published output!
    const gc = await service.cleanupExpiredAndOrphanAssets(Date.now() + 10_000, {
      orphanGraceMs: 0,
    });
    expect(gc.orphansRemoved).toBe(1);
    expect((await store.listObjectKeys()).length).toBe(1);

    const view = service.getTaskView(sc.taskId, 'key:k_drill');
    expect(view.ok && view.view.result?.data.length === 1).toBe(true);
    if (view.ok) {
      const dl = await service.openAuthorizedAssetDownload({
        assetId: view.view.result!.data[0]!.asset_id,
        principalScope: 'key:k_drill',
      });
      expect(dl.ok).toBe(true);
      if (dl.ok) dl.stream.destroy();
    }
  });
});
