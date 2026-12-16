import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMediaAssetStore } from '../server/core/media/assets/asset-store.js';
import { MediaTaskService } from '../server/core/media/service.js';
import { computeCredentialRef } from '../server/core/media/state.js';
import {
  MediaTaskWorker,
  type MediaAdapterExecutor,
} from '../server/core/media/worker.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { MediaRepository } from '../server/db/media/media-repo.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { TINY_VALID_PNG_BASE64 } from './fixtures/media/mock-relay-pools.js';
import {
  makeNewApiSyncEditProfile,
  makeNewApiSyncGenerateProfile,
  makeSub2ApiAsyncGenerateProfile,
} from './fixtures/media/pool-profiles.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];
const SECRET = 'media-m2-worker-lifecycle-secret-0123456';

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

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-media-m2-worker-'));
  tempDirs.push(dir);
  return dir;
}

function makeSolidPng(width: number, height: number, hasAlpha: boolean): Buffer {
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  ];
  const push = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.byteLength, 0);
    parts.push(len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4));
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = hasAlpha ? 6 : 2;
  push('IHDR', ihdr);
  push('IEND', Buffer.alloc(0));
  return Buffer.concat(parts);
}

describe('Media M2.2 — Worker Execution, Retries, Stale-Worker Fencing & Cancel Races', () => {
  it('runs async-over-sync edit end-to-end, wipes encrypted payload & input files on terminal commit, and retries transient collect failure without re-submitting', async () => {
    const validPng = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
    let downloadHits = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/flaky-out.png') {
        downloadHits += 1;
        if (downloadHits === 1) {
          res.writeHead(503);
          res.end('temporary cdn outage');
          return;
        }
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(validPng);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    openServers.push(srv);
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    const origin = `http://127.0.0.1:${addr.port}`;
    registerTestLoopbackOrigin(origin);

    const dir = mkTempDir();
    const db = new FlashDatabase(path.join(dir, 'sync-async.sqlite'), {
      singleMerchant: true,
    });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(path.join(dir, 'media'));
    repo.upsertMediaProfile(makeNewApiSyncEditProfile());

    let clock = 1_765_600_000_000;
    const service = new MediaTaskService({
      repo,
      store,
      masterSecret: SECRET,
      publicBaseUrl: 'https://gw.example.invalid',
      authMode: 'test_stub',
      allowTestStubAuth: true,
      nowFn: () => clock,
    });

    const submitted = await service.submitAsyncTask({
      principalScope: 'key:k_alice',
      ownerUserId: 'u_alice',
      apiKeyId: 'k_alice',
      caller: {},
      rawRequest: {
        operation: 'image_edit',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'add starry sky',
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'edit-sync-1',
      },
      uploadedImages: [{ buffer: makeSolidPng(512, 512, false) }],
      uploadedMask: { buffer: makeSolidPng(512, 512, true) },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;

    const inputAssetsBefore = repo.listTaskAssets(submitted.task.id);
    expect(inputAssetsBefore).toHaveLength(2); // 1 input + 1 mask

    let submitCount = 0;
    const executor: MediaAdapterExecutor = {
      resolveTarget: () => ({
        trustedInstance: origin,
        credentialRef: computeCredentialRef('sk-newapi-1', SECRET),
        allowedDownloadDomains: ['127.0.0.1'],
        allowPrivateNetwork: true,
      }),
      async submit({ payload }) {
        submitCount += 1;
        expect(payload.inputAssets).toHaveLength(1);
        expect(payload.maskAsset).not.toBeNull();
        return {
          kind: 'completed',
          items: [{ index: 0, url: `${origin}/flaky-out.png` }],
          upstreamRequestId: 'up_req_1',
        };
      },
      async poll() {
        throw new Error('poll should not be called for sync-over-async');
      },
    };

    const worker = new MediaTaskWorker({
      workerId: 'w-sync-1',
      repo,
      store,
      executor,
      pollInitialMs: 1000,
      pollMaxMs: 5000,
      nowFn: () => clock,
      jitterSampleFn: () => 0.5,
    });

    // Step 1: queued -> submitting -> collecting
    expect(await worker.runOnce(clock)).toBe(true);
    expect(submitCount).toBe(1);
    expect(repo.getTaskById(submitted.task.id)!.status).toBe('collecting');

    // Step 2: collect attempt #1 hits 503 -> stays in collecting with retry scheduled (NO second submit!)
    expect(await worker.runOnce(clock)).toBe(true);
    expect(downloadHits).toBe(1);
    expect(submitCount).toBe(1);
    const afterRetry1 = repo.getTaskById(submitted.task.id)!;
    expect(afterRetry1.status).toBe('collecting');
    expect(afterRetry1.collectRetryCount).toBe(1);

    // Step 3: advance clock past backoff -> collect attempt #2 succeeds -> settling
    clock = afterRetry1.nextRunAt + 1;
    expect(await worker.runOnce(clock)).toBe(true);
    expect(downloadHits).toBe(2);
    expect(submitCount).toBe(1);
    expect(repo.getTaskById(submitted.task.id)!.status).toBe('settling');

    // Step 4: settling -> succeeded, encrypted_payload wiped, input/mask files deleted on disk!
    expect(await worker.runOnce(clock)).toBe(true);
    const finished = repo.getTaskById(submitted.task.id)!;
    expect(finished.status).toBe('succeeded');
    expect(finished.encryptedPayload).toBe('');
    for (const inp of inputAssetsBefore) {
      expect((await store.stat(inp.objectKey)).exists).toBe(false);
    }

    const view = service.getTaskView(finished.id, 'key:k_alice', clock);
    expect(view.ok).toBe(true);
    if (view.ok) {
      expect(view.view.status).toBe('completed');
      expect(view.view.result?.data).toHaveLength(1);
      expect(view.view.result?.data[0]?.url).toContain(
        'https://gw.example.invalid/media/t/',
      );
    }
  });

  it('prevents two racing workers from double-writing terminal state (stale worker rejected) and honors cancel races & per-user concurrency caps', async () => {
    const dir = mkTempDir();
    const db = new FlashDatabase(path.join(dir, 'races.sqlite'), {
      singleMerchant: true,
    });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(path.join(dir, 'media'));
    repo.upsertMediaProfile(makeSub2ApiAsyncGenerateProfile());
    repo.upsertMediaProfile(makeNewApiSyncGenerateProfile());

    let clock = 1_765_600_100_000;
    const service = new MediaTaskService({
      repo,
      store,
      masterSecret: SECRET,
      authMode: 'test_stub',
      allowTestStubAuth: true,
      maxActiveImageTasksPerPrincipal: 2,
      nowFn: () => clock,
    });

    // 1. Per-user concurrency cap: 2 active image tasks allowed, 3rd returns 429
    const t1 = await service.submitAsyncTask({
      principalScope: 'key:k_race',
      caller: {},
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'task 1',
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'race-1',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    const t2 = await service.submitAsyncTask({
      principalScope: 'key:k_race',
      caller: {},
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'task 2',
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'race-2',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    const t3 = await service.submitAsyncTask({
      principalScope: 'key:k_race',
      caller: {},
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'task 3 exceeds cap',
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'race-3',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(t1.ok && t2.ok).toBe(true);
    expect(t3.ok).toBe(false);
    if (!t3.ok) expect(t3.error.code).toBe('concurrency_limit_exceeded');
    if (!t1.ok || !t2.ok) return;

    // 2. Cancel queued task t2 immediately -> cancelled + idempotent repeated cancel
    const c1 = await service.cancelTask(t2.task.id, 'key:k_race', clock);
    expect(c1.ok && c1.cancelledImmediately && c1.task.status === 'cancelled').toBe(
      true,
    );
    const c2 = await service.cancelTask(t2.task.id, 'key:k_race', clock);
    expect(c2.ok && c2.task.status === 'cancelled').toBe(true);

    // 3. Stale worker fencing on t1: Worker A claims lease, stalls until lease expires,
    //    Worker B claims t1 and completes it -> stale Worker A write is rejected!
    const storedOut = await store.putBuffer(
      Buffer.from(TINY_VALID_PNG_BASE64, 'base64'),
      { keyPrefix: 'out' },
    );
    repo.upsertAsset({
      taskId: t1.task.id,
      principalScope: 'key:k_race',
      role: 'output',
      seq: 0,
      objectKey: storedOut.objectKey,
      mimeType: 'image/png',
      bytes: storedOut.bytes,
      width: 1,
      height: 1,
      sha256: storedOut.sha256,
      visibility: 'staging',
      expiresAt: clock + 3_600_000,
      now: clock,
    });

    // Advance t1 to settling via a clean setup
    const claimInit = repo.claimNextDueTask({
      workerId: 'w-init',
      now: clock,
      leaseDurationMs: 1_000,
    })!;
    const subInit = repo.beginSubmittingAttempt({
      lease: claimInit.lease,
      channelId: t1.task.channelId,
      upstreamModel: 'studio-image-v2',
      adapterId: 'sub2api-images-async',
      trustedInstance: 'https://sub2.example.invalid',
      credentialRef: 'cred_ref_race',
      now: clock,
    });
    expect(subInit.ok).toBe(true);
    if (!subInit.ok) return;
    const colInit = repo.transitionTaskWithLease({
      lease: subInit.lease,
      toStatus: 'collecting',
      eventType: 'submitted_sync',
      now: clock,
    });
    expect(colInit.ok).toBe(true);
    if (!colInit.ok) return;
    const setInit = repo.transitionTaskWithLease({
      lease: colInit.lease,
      toStatus: 'settling',
      eventType: 'asset_staged',
      releaseLease: true,
      now: clock,
    });
    expect(setInit.ok).toBe(true);

    // Worker A claims t1 in `settling` with 1s lease
    const claimA = repo.claimNextDueTask({
      workerId: 'worker-A',
      now: clock,
      leaseDurationMs: 1_000,
    })!;
    expect(claimA.task.id).toBe(t1.task.id);

    // Lease expires; Worker B claims t1 and completes terminal `succeeded`
    clock += 2_000;
    const claimB = repo.claimNextDueTask({
      workerId: 'worker-B',
      now: clock,
      leaseDurationMs: 5_000,
    })!;
    expect(claimB.lease.leaseToken).toBeGreaterThan(claimA.lease.leaseToken);

    let settleCallbacks = 0;
    const winB = repo.publishOutputsAndCompleteTask({
      lease: claimB.lease,
      now: clock,
      onSettleInTx: () => {
        settleCallbacks += 1;
      },
    });
    expect(winB.ok).toBe(true);
    expect(settleCallbacks).toBe(1);

    // Stale Worker A wakes up late and tries to settle OR fail t1 -> MUST be rejected!
    const loseA = repo.publishOutputsAndCompleteTask({
      lease: claimA.lease,
      now: clock + 50,
      onSettleInTx: () => {
        settleCallbacks += 1;
      },
    });
    expect(loseA.ok).toBe(false);
    if (!loseA.ok) expect(loseA.stale).toBe(true);
    expect(settleCallbacks).toBe(1); // strictly settled ONCE!

    const events = repo.listTaskEvents(t1.task.id);
    expect(events.some((e) => e.eventType === 'stale_worker_rejected')).toBe(true);
    expect(events.filter((e) => e.eventType === 'settled')).toHaveLength(1);
  });

  it('executes native-async submit -> poll with Retry-After -> cancel race where upstream already completed', async () => {
    const dir = mkTempDir();
    const db = new FlashDatabase(path.join(dir, 'native-async.sqlite'), {
      singleMerchant: true,
    });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(path.join(dir, 'media'));
    repo.upsertMediaProfile(makeSub2ApiAsyncGenerateProfile());

    let clock = 1_765_600_200_000;
    const service = new MediaTaskService({
      repo,
      store,
      masterSecret: SECRET,
      authMode: 'test_stub',
      allowTestStubAuth: true,
      nowFn: () => clock,
    });

    const sub = await service.submitAsyncTask({
      principalScope: 'key:k_async',
      caller: {},
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'cancel race native async',
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'native-cancel-race',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: clock,
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;

    const credRef = computeCredentialRef('sk-sub2-async-key', SECRET);
    let pollCalls = 0;
    let cancelCalls = 0;

    const executor: MediaAdapterExecutor = {
      resolveTarget: () => ({
        trustedInstance: 'https://sub2.example.invalid',
        credentialRef: credRef,
        supportsCancel: true,
      }),
      async submit() {
        return {
          kind: 'accepted',
          upstreamTaskId: 'sub2_remote_777',
          pollAfterMs: 4_000,
        };
      },
      async cancel({ upstreamTaskId, credentialRef }) {
        cancelCalls += 1;
        expect(upstreamTaskId).toBe('sub2_remote_777');
        expect(credentialRef).toBe(credRef);
        // Simulate race: upstream already completed before cancel arrived!
        return { kind: 'already_completed' };
      },
      async poll({ upstreamTaskId, credentialRef }) {
        pollCalls += 1;
        expect(upstreamTaskId).toBe('sub2_remote_777');
        expect(credentialRef).toBe(credRef);
        if (pollCalls === 1) {
          return { kind: 'processing', progressPct: 40, pollAfterMs: 5_000 };
        }
        return {
          kind: 'completed',
          items: [{ index: 0, b64Json: TINY_VALID_PNG_BASE64 }],
        };
      },
    };

    const worker = new MediaTaskWorker({
      workerId: 'w-native',
      repo,
      store,
      executor,
      nowFn: () => clock,
    });

    // 1. Submit -> running (nextRunAt = clock + 4000)
    expect(await worker.runOnce(clock)).toBe(true);
    let cur = repo.getTaskById(sub.task.id)!;
    expect(cur.status).toBe('running');
    expect(cur.nextRunAt).toBe(clock + 4_000);

    // 2. Poll #1 -> still processing (Retry-After 5000ms)
    clock += 4_000;
    expect(await worker.runOnce(clock)).toBe(true);
    cur = repo.getTaskById(sub.task.id)!;
    expect(cur.status).toBe('running');
    expect(cur.progressPct).toBe(40);
    expect(cur.nextRunAt).toBe(clock + 5_000);

    // 3. User requests cancel while running -> upstream responds already_completed -> worker polls & finishes cleanly!
    const cancelReq = await service.cancelTask(sub.task.id, 'key:k_async', clock + 100);
    expect(cancelReq.ok && !cancelReq.cancelledImmediately).toBe(true);

    clock += 5_000;
    expect(await worker.runOnce(clock)).toBe(true); // cancel -> already_completed -> poll #2 -> collecting
    expect(cancelCalls).toBe(1);
    expect(pollCalls).toBe(2);
    expect(repo.getTaskById(sub.task.id)!.status).toBe('collecting');

    expect(await worker.runOnce(clock)).toBe(true); // collecting -> settling
    expect(await worker.runOnce(clock)).toBe(true); // settling -> succeeded
    expect(repo.getTaskById(sub.task.id)!.status).toBe('succeeded');

    // Graceful stop test
    worker.start();
    await worker.stop(500);
  });
});
