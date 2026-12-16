import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalMediaAssetStore,
  MediaAssetTooLargeError,
  downloadFromUpstreamToStore,
} from '../server/core/media/assets/asset-store.js';
import { inspectImageBuffer } from '../server/core/media/assets/image-validator.js';
import {
  MAX_MEDIA_TICKET_TTL_MS,
  issueMediaDownloadTicket,
  verifyMediaDownloadTicket,
} from '../server/core/media/assets/tickets.js';
import { MediaTaskService } from '../server/core/media/service.js';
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
const SECRET = 'media-m2-assets-secret-0123456789abcdef';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-media-m2-assets-'));
  tempDirs.push(dir);
  return dir;
}

function makeSyntheticPng(opts: {
  width: number;
  height: number;
  colorType: number;
  includeTrns?: boolean;
  includeActl?: boolean;
  omitIend?: boolean;
}): Buffer {
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  ];
  const pushChunk = (type: string, data: Buffer) => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.byteLength, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4); // structure validator checks lengths/types/IEND
    parts.push(lenBuf, typeBuf, data, crcBuf);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width, 0);
  ihdr.writeUInt32BE(opts.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opts.colorType;
  pushChunk('IHDR', ihdr);
  if (opts.includeActl) {
    pushChunk('acTL', Buffer.alloc(8));
  }
  if (opts.includeTrns) {
    pushChunk('tRNS', Buffer.from([0x00]));
  }
  if (!opts.omitIend) {
    pushChunk('IEND', Buffer.alloc(0));
  }
  return Buffer.concat(parts);
}

function makeSyntheticJpeg(width: number, height: number): Buffer {
  const sof0 = Buffer.alloc(11);
  sof0[0] = 0xff;
  sof0[1] = 0xc0; // SOF0
  sof0.writeUInt16BE(9, 2); // segLen
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3;
  sof0[10] = 0;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof0, Buffer.from([0xff, 0xd9])]);
}

function makeSyntheticWebpVp8x(opts: {
  width: number;
  height: number;
  hasAlpha: boolean;
  animated: boolean;
}): Buffer {
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload[0] = (opts.hasAlpha ? 0x10 : 0) | (opts.animated ? 0x02 : 0);
  const w = opts.width - 1;
  const h = opts.height - 1;
  vp8xPayload[4] = w & 0xff;
  vp8xPayload[5] = (w >> 8) & 0xff;
  vp8xPayload[6] = (w >> 16) & 0xff;
  vp8xPayload[7] = h & 0xff;
  vp8xPayload[8] = (h >> 8) & 0xff;
  vp8xPayload[9] = (h >> 16) & 0xff;

  const chunkHdr = Buffer.alloc(8);
  chunkHdr.write('VP8X', 0, 'ascii');
  chunkHdr.writeUInt32LE(vp8xPayload.byteLength, 4);
  const riffBody = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHdr, vp8xPayload]);
  const riffHdr = Buffer.alloc(8);
  riffHdr.write('RIFF', 0, 'ascii');
  riffHdr.writeUInt32LE(riffBody.byteLength, 4);
  return Buffer.concat([riffHdr, riffBody]);
}

describe('Media M2.3 — Pure-JS Image Validator, LocalMediaAssetStore, Streaming Download & Tickets', () => {
  it('validates real PNG/JPEG/WebP structure, alpha channel, animation flags, and rejects corrupted/HTML payloads', () => {
    // Real 1x1 transparent PNG
    const realPng = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
    const r1 = inspectImageBuffer(realPng);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.metadata.mimeType).toBe('image/png');
      expect(r1.metadata.width).toBe(1);
      expect(r1.metadata.height).toBe(1);
      expect(r1.metadata.hasAlpha).toBe(true);
      expect(r1.metadata.animated).toBe(false);
    }

    // RGB PNG without alpha vs indexed PNG with tRNS alpha vs APNG
    const rgbPng = inspectImageBuffer(
      makeSyntheticPng({ width: 512, height: 256, colorType: 2 }),
    );
    expect(rgbPng.ok && !rgbPng.metadata.hasAlpha && rgbPng.metadata.width === 512).toBe(
      true,
    );
    const trnsPng = inspectImageBuffer(
      makeSyntheticPng({ width: 64, height: 64, colorType: 3, includeTrns: true }),
    );
    expect(trnsPng.ok && trnsPng.metadata.hasAlpha).toBe(true);

    const apng = inspectImageBuffer(
      makeSyntheticPng({ width: 64, height: 64, colorType: 6, includeActl: true }),
    );
    expect(apng.ok && apng.metadata.animated).toBe(true);

    const truncatedPng = inspectImageBuffer(
      makeSyntheticPng({ width: 64, height: 64, colorType: 6, omitIend: true }),
    );
    expect(truncatedPng.ok).toBe(false);

    // JPEG
    const jpg = inspectImageBuffer(makeSyntheticJpeg(1024, 768));
    expect(jpg.ok).toBe(true);
    if (jpg.ok) {
      expect(jpg.metadata.mimeType).toBe('image/jpeg');
      expect(jpg.metadata.width).toBe(1024);
      expect(jpg.metadata.height).toBe(768);
      expect(jpg.metadata.hasAlpha).toBe(false);
    }

    // WebP VP8X static alpha & animated
    const webpStatic = inspectImageBuffer(
      makeSyntheticWebpVp8x({ width: 800, height: 600, hasAlpha: true, animated: false }),
    );
    expect(
      webpStatic.ok &&
        webpStatic.metadata.mimeType === 'image/webp' &&
        webpStatic.metadata.width === 800 &&
        webpStatic.metadata.hasAlpha &&
        !webpStatic.metadata.animated,
    ).toBe(true);

    const webpAnim = inspectImageBuffer(
      makeSyntheticWebpVp8x({ width: 800, height: 600, hasAlpha: false, animated: true }),
    );
    expect(webpAnim.ok && webpAnim.metadata.animated).toBe(true);

    // Reject HTML / GIF / oversized dimensions
    expect(inspectImageBuffer(Buffer.from('<html>not an image</html>')).ok).toBe(false);
    expect(inspectImageBuffer(Buffer.from('GIF89a000000000000')).ok).toBe(false);
    expect(
      inspectImageBuffer(makeSyntheticJpeg(5000, 5000), { maxPixels: 1_000_000 }).ok,
    ).toBe(false);
  });

  it('streams upstream download into LocalMediaAssetStore with SHA-256, enforces maxBytes/domain/SSRF & cleans temp files', async () => {
    const validPng = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
    const srv = http.createServer((req, res) => {
      if (req.url === '/ok.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(validPng);
        return;
      }
      if (req.url === '/too-big.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(Buffer.alloc(4096, 0x42));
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
    const store = new LocalMediaAssetStore(path.join(dir, 'media'));

    // 1. Valid streaming download + SHA-256 verification
    const stored = await downloadFromUpstreamToStore(`${origin}/ok.png`, store, {
      maxBytes: 1024,
      allowedDomains: ['127.0.0.1'],
    });
    const expectedSha = crypto.createHash('sha256').update(validPng).digest('hex');
    expect(stored.bytes).toBe(validPng.byteLength);
    expect(stored.sha256).toBe(expectedSha);

    // 2. Exceeding maxBytes aborts cleanly with zero leftover files
    await expect(
      downloadFromUpstreamToStore(`${origin}/too-big.png`, store, {
        maxBytes: 1024,
        allowedDomains: ['127.0.0.1'],
      }),
    ).rejects.toBeInstanceOf(MediaAssetTooLargeError);

    // 3. Untrusted host rejected before outbound connect
    await expect(
      downloadFromUpstreamToStore(`${origin}/ok.png`, store, {
        maxBytes: 1024,
        allowedDomains: ['cdn-trusted.example.invalid'],
      }),
    ).rejects.toThrow(/allowedDownloadDomains/);

    // 4. Path traversal rejected on store methods
    await expect(store.stat('../etc/passwd')).rejects.toThrow(/Invalid media objectKey/);

    // Only the single valid object should exist on disk
    const listed = await store.listObjectKeys();
    expect(listed.map((o) => o.objectKey)).toEqual([stored.objectKey]);
  });

  it('enforces download authorization, 5-min ticket ceiling, publicBaseUrl requirement, and expired/orphan cleanup', async () => {
    const dir = mkTempDir();
    const db = new FlashDatabase(path.join(dir, 'tickets.sqlite'), {
      singleMerchant: true,
    });
    openDbs.push(db);
    const repo = new MediaRepository(db, SECRET);
    const store = new LocalMediaAssetStore(path.join(dir, 'media'));
    repo.upsertMediaProfile(makeSub2ApiAsyncGenerateProfile());

    const baseNow = 1_765_600_000_000;
    const service = new MediaTaskService({
      repo,
      store,
      masterSecret: SECRET,
      publicBaseUrl: 'https://cdn-gw.example.invalid',
      authMode: 'test_stub',
      allowTestStubAuth: true,
      nowFn: () => baseNow,
    });

    const sub = await service.submitAsyncTask({
      principalScope: 'key:k_alice',
      ownerUserId: 'u_alice',
      apiKeyId: 'k_alice',
      caller: {},
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: 'studio-image',
        prompt: 'ticket test',
        size: '1024x1024',
        quality: 'standard',
        idempotencyKey: 'ticket-task-1',
      },
      saleCreditsPerCny: 100,
      roundingMode: 'half_up',
      now: baseNow,
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;

    const storedObj = await store.putBuffer(
      Buffer.from(TINY_VALID_PNG_BASE64, 'base64'),
      { keyPrefix: 'out' },
    );
    const { asset: stagedAsset } = repo.upsertAsset({
      taskId: sub.task.id,
      ownerUserId: 'u_alice',
      apiKeyId: 'k_alice',
      principalScope: 'key:k_alice',
      role: 'output',
      seq: 0,
      objectKey: storedObj.objectKey,
      mimeType: 'image/png',
      bytes: storedObj.bytes,
      width: 1,
      height: 1,
      sha256: storedObj.sha256,
      visibility: 'staging',
      expiresAt: baseNow + 3_600_000,
      now: baseNow,
    });

    // 1. Staging (unpublished) asset CANNOT be downloaded even by owner!
    const stagingDl = await service.openAuthorizedAssetDownload({
      assetId: stagedAsset.id,
      principalScope: 'key:k_alice',
      now: baseNow,
    });
    expect(stagingDl.ok).toBe(false);
    if (!stagingDl.ok) expect(stagingDl.error.httpStatus).toBe(404);

    // Move task to settling -> succeeded and publish asset
    const claimed = repo.claimNextDueTask({
      workerId: 'w1',
      now: baseNow,
      leaseDurationMs: 30_000,
    })!;
    const tSub = repo.beginSubmittingAttempt({
      lease: claimed.lease,
      channelId: sub.task.channelId,
      upstreamModel: 'studio-image-v2',
      adapterId: 'sub2api-images-async',
      trustedInstance: 'https://relay.example.invalid',
      credentialRef: 'cred_ref_1',
      now: baseNow,
    });
    expect(tSub.ok).toBe(true);
    if (!tSub.ok) return;
    const tCol = repo.transitionTaskWithLease({
      lease: tSub.lease,
      toStatus: 'collecting',
      eventType: 'submitted_sync',
      now: baseNow,
    });
    expect(tCol.ok).toBe(true);
    if (!tCol.ok) return;
    const tSet = repo.transitionTaskWithLease({
      lease: tCol.lease,
      toStatus: 'settling',
      eventType: 'asset_staged',
      now: baseNow,
    });
    expect(tSet.ok).toBe(true);
    if (!tSet.ok) return;
    const done = repo.publishOutputsAndCompleteTask({
      lease: tSet.lease,
      now: baseNow,
    });
    expect(done.ok).toBe(true);

    // 2. Ticket clamps TTL to <= 5 min, requires publicBaseUrl for absoluteUrl
    const noBaseTicket = issueMediaDownloadTicket({
      assetId: stagedAsset.id,
      taskId: sub.task.id,
      principalScope: 'key:k_alice',
      assetExpiresAt: baseNow + 3_600_000,
      secret: SECRET,
      publicBaseUrl: null,
      ttlMs: 999_999_999,
      now: baseNow,
    });
    expect(noBaseTicket.ok).toBe(true);
    if (noBaseTicket.ok) {
      expect(noBaseTicket.ticket.absoluteUrl).toBeNull();
      expect(noBaseTicket.ticket.expiresAt).toBe(baseNow + MAX_MEDIA_TICKET_TTL_MS);
    }

    const validTicketRes = issueMediaDownloadTicket({
      assetId: stagedAsset.id,
      taskId: sub.task.id,
      principalScope: 'key:k_alice',
      assetExpiresAt: baseNow + 3_600_000,
      secret: SECRET,
      publicBaseUrl: 'https://cdn-gw.example.invalid',
      now: baseNow,
    });
    expect(validTicketRes.ok).toBe(true);
    if (!validTicketRes.ok) return;
    expect(validTicketRes.ticket.absoluteUrl).toContain(
      'https://cdn-gw.example.invalid/media/t/',
    );

    // 3. Valid ticket streams bytes; tampered ticket -> 404; expired ticket -> 410; cross-user -> 404
    const okDl = await service.openAuthorizedAssetDownload({
      ticket: validTicketRes.ticket.token,
      now: baseNow + 1000,
    });
    expect(okDl.ok).toBe(true);
    if (okDl.ok) okDl.stream.destroy();

    const tampered = verifyMediaDownloadTicket(
      `${validTicketRes.ticket.token}x`,
      SECRET,
      baseNow + 1000,
    );
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.error.httpStatus).toBe(404);

    const expiredTicket = await service.openAuthorizedAssetDownload({
      ticket: validTicketRes.ticket.token,
      now: baseNow + MAX_MEDIA_TICKET_TTL_MS + 1,
    });
    expect(expiredTicket.ok).toBe(false);
    if (!expiredTicket.ok) expect(expiredTicket.error.httpStatus).toBe(410);

    const crossUser = await service.openAuthorizedAssetDownload({
      assetId: stagedAsset.id,
      principalScope: 'key:k_bob',
      now: baseNow + 1000,
    });
    expect(crossUser.ok).toBe(false);
    if (!crossUser.ok) expect(crossUser.error.httpStatus).toBe(404);

    // 4. Write an orphan object on disk + advance time past asset expiry -> cleanup removes both!
    const orphan = await store.putBuffer(Buffer.from('orphan-data'), {
      keyPrefix: 'orphan',
    });
    const gc = await service.cleanupExpiredAndOrphanAssets(baseNow + 4_000_000, {
      orphanGraceMs: 0,
    });
    expect(gc.expiredCount).toBe(1);
    expect(gc.orphansRemoved).toBe(1);
    expect((await store.stat(storedObj.objectKey)).exists).toBe(false);
    expect((await store.stat(orphan.objectKey)).exists).toBe(false);

    // Expired asset download now returns 410
    const afterExpiry = await service.openAuthorizedAssetDownload({
      assetId: stagedAsset.id,
      principalScope: 'key:k_alice',
      now: baseNow + 4_000_000,
    });
    expect(afterExpiry.ok).toBe(false);
    if (!afterExpiry.ok) expect(afterExpiry.error.httpStatus).toBe(410);
  });
});
