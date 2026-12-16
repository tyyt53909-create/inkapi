import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { issueMediaDownloadTicket } from '../server/core/media/assets/tickets.js';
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

const TEST_SECRET = 'media-m4-sync-test-secret-0123456789abcdef';

interface RecordedUpstreamCall {
  method: string;
  path: string;
  contentType: string;
  credFingerprint: string;
  bodyText: string;
  jsonBody: Record<string, unknown> | null;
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

function makeSyntheticPng(opts: {
  width: number;
  height: number;
  colorType: number; // 2 = RGB (no alpha), 6 = RGBA (alpha)
  idatSizeBytes?: number;
}): Buffer {
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  ];
  const pushChunk = (type: string, data: Buffer) => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.byteLength, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    parts.push(lenBuf, typeBuf, data, crcBuf);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width, 0);
  ihdr.writeUInt32BE(opts.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opts.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  pushChunk('IHDR', ihdr);
  pushChunk('IDAT', Buffer.alloc(opts.idatSizeBytes ?? 16, 0x42));
  pushChunk('IEND', Buffer.alloc(0));
  return Buffer.concat(parts);
}

async function startMockPoolServer(
  handler: (
    req: http.IncomingMessage,
    bodyBuf: Buffer,
    res: http.ServerResponse,
    call: RecordedUpstreamCall,
  ) => void | Promise<void>,
): Promise<{
  origin: string;
  calls: RecordedUpstreamCall[];
}> {
  const calls: RecordedUpstreamCall[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const auth = String(req.headers.authorization ?? '');
      const contentType = String(req.headers['content-type'] ?? '');
      const bodyText =
        bodyBuf.byteLength <= 4 * 1024 * 1024
          ? bodyBuf.toString('utf8')
          : `<binary:${bodyBuf.byteLength}>`;
      let jsonBody: Record<string, unknown> | null = null;
      if (contentType.includes('application/json') && bodyBuf.byteLength > 0) {
        try {
          jsonBody = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          jsonBody = null;
        }
      }
      const rec: RecordedUpstreamCall = {
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        contentType,
        credFingerprint: auth ? sha256Short(auth) : 'none',
        bodyText,
        jsonBody,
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
    throw new Error('Failed to bind mock loopback server');
  }
  const origin = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(origin);
  return { origin, calls };
}

function buildTestHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-media-m4-sync-'));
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

function makeFixedImageProfile(params: {
  id: string;
  channelId: string;
  entryModel: string;
  upstreamModel: string;
  operation: 'image_generate' | 'image_edit';
  unitCreditsMicro: number;
  purchaseMicroCny?: number;
  responseFormats?: Array<'url' | 'b64_json' | 'omit'>;
  defaultResponseFormat?: 'url' | 'b64_json' | 'omit';
  maxBatchN?: number;
  editSpec?: ChannelMediaProfile['editSpec'];
  allowedDownloadDomains?: string[];
}): ChannelMediaProfile {
  return {
    id: params.id,
    version: 1,
    channelId: params.channelId,
    enabled: true,
    verifiedAt: Date.now(),
    entryModel: params.entryModel,
    upstreamModel: params.upstreamModel,
    operation: params.operation,
    adapterId: 'relay-images-sync',
    credentialGroup: 'default',
    submitModes: ['sync'],
    supportsCancel: false,
    allowedSizes: ['1024x1024'],
    allowedQualities: ['standard'],
    defaultSize: '1024x1024',
    defaultQuality: 'standard',
    autoSpecPolicy: 'pin_default',
    maxBatchN: params.maxBatchN ?? 4,
    partialDeliveryPolicy: 'by_delivered_units',
    supportedResponseFormats: params.responseFormats ?? ['b64_json', 'url'],
    defaultResponseFormat: params.defaultResponseFormat ?? 'b64_json',
    ...(params.editSpec ? { editSpec: params.editSpec } : {}),
    allowedDownloadDomains: params.allowedDownloadDomains ?? [],
    pricing:
      params.purchaseMicroCny !== undefined
        ? {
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
                unitAmount: params.purchaseMicroCny,
              },
            ],
          }
        : {
            pricingVersion: 1,
            priceSource: 'independent_sale',
            meteringMode: 'per_image',
            independentUnit: 'credits_micro',
            specRates: [
              {
                size: '1024x1024',
                quality: 'standard',
                unitAmount: params.unitCreditsMicro,
              },
            ],
          },
  };
}

describe('M4 · Adapters, Sync Direct, Multipart Edit & Bearer-less Ticket Download', () => {
  it('Row 1 + Legacy Gate: handles Base URLs with and without /v1 across two pools without /v1/v1 duplication, matches logs/pricing/reconciliation, and preserves legacy sync when switch is OFF', async () => {
    const h = buildTestHarness();
    // 1 CNY = 100 credits -> 100_000 micro-CNY = 10 credits = 100_000 credits_micro
    h.db.updateSystemSettings({
      credits: {
        ...h.db.getSystemSettings().credits,
        perCny: 100,
        rechargeCreditsPerCny: 100,
        saleCreditsPerCny: 100,
        roundingMode: 'half_up',
      },
    });

    const poolA = await startMockPoolServer((_req, _buf, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-request-id': 'req_newapi_001',
      });
      res.end(
        JSON.stringify({
          created: 1_760_000_000,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });
    const poolB = await startMockPoolServer((_req, _buf, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-request-id': 'req_sub2api_002',
      });
      res.end(
        JSON.stringify({
          created: 1_760_000_001,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });

    // Pool A: base URL WITHOUT /v1 (e.g. New-API root)
    const chA = h.repo.createChannel({
      name: 'NewAPI-Pool-A',
      providerPreset: 'new-api-relay',
      baseUrl: poolA.origin,
      apiKey: 'sk-test-pool-a-alpha',
      protocols: ['openai-images'],
      upstreamModel: 'flux-pro-1.1',
      modelPatterns: ['flux-pro-1.1'],
      channelGroup: 'pool-a',
      tier: 1,
      weight: 100,
      maxConcurrency: 4,
      enabled: true,
    });
    // Pool B: base URL WITH /v1 (e.g. Sub2API /v1 root)
    const chB = h.repo.createChannel({
      name: 'Sub2API-Pool-B',
      providerPreset: 'sub2api-relay',
      baseUrl: `${poolB.origin}/v1`,
      apiKey: 'sk-test-pool-b-beta',
      protocols: ['openai-images'],
      upstreamModel: 'flux-pro-1.1',
      modelPatterns: ['flux-pro-1.1'],
      channelGroup: 'pool-b',
      tier: 1,
      weight: 100,
      maxConcurrency: 4,
      enabled: true,
    });

    // Verify default OFF switches first!
    expect(h.db.getSystemSettings().media.syncProfileRoutingEnabled).toBe(false);
    expect(h.db.getSystemSettings().media.asyncTasksEnabled).toBe(false);
    expect(h.db.getSystemSettings().media.nativeAsyncEnabled).toBe(false);
    expect(h.db.getSystemSettings().media.videoEnabled).toBe(false);
    expect(h.db.getSystemSettings().media.workerClaimingEnabled).toBe(false);

    // Register M1 media profiles on both pools with distinct pricing
    h.mediaRuntime.mediaRepo.upsertMediaProfile(
      makeFixedImageProfile({
        id: 'mp_pool_a',
        channelId: chA.id,
        entryModel: 'flux-pro-1.1',
        upstreamModel: 'flux-pro-1.1-newapi',
        operation: 'image_generate',
        unitCreditsMicro: 0,
        purchaseMicroCny: 200_000, // ¥0.20 = 20 credits
      }),
    );
    h.mediaRuntime.mediaRepo.upsertMediaProfile(
      makeFixedImageProfile({
        id: 'mp_pool_b',
        channelId: chB.id,
        entryModel: 'flux-pro-1.1',
        upstreamModel: 'flux-pro-1.1-sub2api',
        operation: 'image_generate',
        unitCreditsMicro: 0,
        purchaseMicroCny: 350_000, // ¥0.35 = 35 credits
      }),
    );

    const member = h.repo.createMember({
      name: 'Sync Image User',
      totalCostLimitCny: 10,
    });
    const keyA = h.repo.createApiKey({
      name: 'key-pool-a',
      memberId: member.id,
      allowedGroups: ['pool-a'],
    });
    const keyB = h.repo.createApiKey({
      name: 'key-pool-b',
      memberId: member.id,
      allowedGroups: ['pool-b'],
    });

    // 1) With syncProfileRoutingEnabled === false (default), legacy path still works
    const legacyResp = await h.app.request('/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyA.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'flux-pro-1.1',
        prompt: 'legacy sunset',
        n: 1,
        size: '1024x1024',
      }),
    });
    expect(legacyResp.status).toBe(200);
    // Legacy handler sends channel.upstreamModel ('flux-pro-1.1'), NOT profile.upstreamModel ('flux-pro-1.1-newapi')
    expect(poolA.calls[0]?.path).toBe('/v1/images/generations');
    expect(poolA.calls[0]?.jsonBody?.model).toBe('flux-pro-1.1');

    // 2) Turn ON syncProfileRoutingEnabled and test BOTH pools
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        syncProfileRoutingEnabled: true,
      },
    });

    const respA = await h.app.request('/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyA.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'flux-pro-1.1',
        prompt: 'pool a lighthouse',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(respA.status).toBe(200);
    const reqIdA = respA.headers.get('x-flash-studio-request-id');
    expect(reqIdA).toBeTruthy();

    const respB = await h.app.request('/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyB.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'flux-pro-1.1',
        prompt: 'pool b mountain',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(respB.status).toBe(200);
    const reqIdB = respB.headers.get('x-flash-studio-request-id');
    expect(reqIdB).toBeTruthy();

    // Assert NO duplicate /v1/v1 on EITHER pool, and exact upstreamModel + credential fingerprints
    expect(poolA.calls).toHaveLength(2);
    expect(poolA.calls[1]?.path).toBe('/v1/images/generations');
    expect(poolA.calls[1]?.path).not.toContain('/v1/v1');
    expect(poolA.calls[1]?.jsonBody?.model).toBe('flux-pro-1.1-newapi');
    expect(poolA.calls[1]?.credFingerprint).toBe(
      sha256Short('Bearer sk-test-pool-a-alpha'),
    );

    expect(poolB.calls).toHaveLength(1);
    expect(poolB.calls[0]?.path).toBe('/v1/images/generations');
    expect(poolB.calls[0]?.path).not.toContain('/v1/v1');
    expect(poolB.calls[0]?.jsonBody?.model).toBe('flux-pro-1.1-sub2api');
    expect(poolB.calls[0]?.credFingerprint).toBe(
      sha256Short('Bearer sk-test-pool-b-beta'),
    );

    // Lightweight sync MUST NOT create media_tasks rows
    const taskCountRow = h.db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM media_tasks')
      .get() as { cnt: number };
    expect(taskCountRow.cnt).toBe(0);

    // Assert request_logs & channel_cost_records match exact channel, model & price
    const logA = h.db.raw
      .prepare(
        'SELECT channel_id, request_model, upstream_model, cost_cny, status_code FROM request_logs WHERE id = ?',
      )
      .get(reqIdA) as {
      channel_id: string;
      request_model: string;
      upstream_model: string;
      cost_cny: number;
      status_code: number;
    };
    expect(logA.channel_id).toBe(chA.id);
    expect(logA.request_model).toBe('flux-pro-1.1');
    expect(logA.upstream_model).toBe('flux-pro-1.1-newapi');
    expect(logA.cost_cny).toBeCloseTo(0.2, 6);
    expect(logA.status_code).toBe(200);

    const logB = h.db.raw
      .prepare(
        'SELECT channel_id, request_model, upstream_model, cost_cny, status_code FROM request_logs WHERE id = ?',
      )
      .get(reqIdB) as {
      channel_id: string;
      request_model: string;
      upstream_model: string;
      cost_cny: number;
      status_code: number;
    };
    expect(logB.channel_id).toBe(chB.id);
    expect(logB.request_model).toBe('flux-pro-1.1');
    expect(logB.upstream_model).toBe('flux-pro-1.1-sub2api');
    expect(logB.cost_cny).toBeCloseTo(0.35, 6);
    expect(logB.status_code).toBe(200);

    const costRecA = h.db.raw
      .prepare(
        'SELECT channel_id, request_model, upstream_model, standardized_cost_micro_cny, legacy_billed_micro_cny FROM channel_cost_records WHERE request_id = ?',
      )
      .get(reqIdA) as {
      channel_id: string;
      request_model: string;
      upstream_model: string;
      standardized_cost_micro_cny: number;
      legacy_billed_micro_cny: number;
    };
    expect(costRecA.channel_id).toBe(chA.id);
    expect(costRecA.request_model).toBe('flux-pro-1.1');
    expect(costRecA.upstream_model).toBe('flux-pro-1.1-newapi');
    expect(costRecA.standardized_cost_micro_cny).toBe(200_000);
    expect(costRecA.legacy_billed_micro_cny).toBe(200_000);

    const costRecB = h.db.raw
      .prepare(
        'SELECT channel_id, request_model, upstream_model, standardized_cost_micro_cny, legacy_billed_micro_cny FROM channel_cost_records WHERE request_id = ?',
      )
      .get(reqIdB) as {
      channel_id: string;
      request_model: string;
      upstream_model: string;
      standardized_cost_micro_cny: number;
      legacy_billed_micro_cny: number;
    };
    expect(costRecB.channel_id).toBe(chB.id);
    expect(costRecB.request_model).toBe('flux-pro-1.1');
    expect(costRecB.upstream_model).toBe('flux-pro-1.1-sub2api');
    expect(costRecB.standardized_cost_micro_cny).toBe(350_000);
    expect(costRecB.legacy_billed_micro_cny).toBe(350_000);

    h.db.flushGroupCommit({ rethrow: true });
    const recon = runLedgerReconciliationCheck({ db: h.db });
    expect(recon.allOk).toBe(true);
    expect(recon.ledgerSumMicro).toBe(0);
  });

  it('Row 2: rebuilds valid multipart edits cleanly without leaking original filenames, and rejects bad images, missing/opaque required masks, and oversized uploads BEFORE outbound calls', async () => {
    const h = buildTestHarness();
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        workerClaimingEnabled: true,
      },
    });

    const pool = await startMockPoolServer((_req, _buf, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1_760_000_010,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });

    const ch = h.repo.createChannel({
      name: 'Edit-Pool',
      providerPreset: 'new-api-relay',
      baseUrl: pool.origin,
      apiKey: 'sk-test-edit-pool',
      protocols: ['openai-images'],
      upstreamModel: 'gpt-image-edit',
      modelPatterns: ['gpt-image-edit'],
      enabled: true,
    });
    h.mediaRuntime.mediaRepo.upsertMediaProfile(
      makeFixedImageProfile({
        id: 'mp_edit_strict',
        channelId: ch.id,
        entryModel: 'gpt-image-edit',
        upstreamModel: 'gpt-image-edit-v1',
        operation: 'image_edit',
        unitCreditsMicro: 0,
        purchaseMicroCny: 250_000,
        editSpec: {
          maxInputImages: 2,
          maxImageBytes: 2 * 1024 * 1024,
          maxTotalUploadBytes: 3 * 1024 * 1024,
          allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
          supportsMask: true,
          maskRequired: true,
          maskRequiresAlpha: true,
        },
      }),
    );

    const member = h.repo.createMember({
      name: 'Edit User',
      totalCostLimitCny: 10,
    });
    const apiKey = h.repo.createApiKey({
      name: 'edit-key',
      memberId: member.id,
    });

    const validRgbPng = makeSyntheticPng({ width: 64, height: 64, colorType: 2 });
    const validRgbaMask = makeSyntheticPng({ width: 64, height: 64, colorType: 6 });

    // (a) Corrupted image bytes -> rejected 400 BEFORE outbound
    {
      const fd = new FormData();
      fd.set('model', 'gpt-image-edit');
      fd.set('prompt', 'fix sky');
      fd.set(
        'image',
        new File([Buffer.from('NOT-A-PNG-CORRUPT-DATA')], 'evil-corrupt.png', {
          type: 'image/png',
        }),
      );
      fd.set(
        'mask',
        new File([new Uint8Array(validRgbaMask)], 'mask.png', {
          type: 'image/png',
        }),
      );
      const r = await h.app.request('/v1/images/edits', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
        body: fd,
      });
      expect(r.status).toBe(400);
      expect(pool.calls).toHaveLength(0);
    }

    // (b) Missing required mask -> rejected 400 mask_required BEFORE outbound
    {
      const fd = new FormData();
      fd.set('model', 'gpt-image-edit');
      fd.set('prompt', 'fix sky');
      fd.set(
        'image',
        new File([new Uint8Array(validRgbPng)], 'img.png', { type: 'image/png' }),
      );
      const r = await h.app.request('/v1/images/edits', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
        body: fd,
      });
      expect(r.status).toBe(400);
      const body = (await r.json()) as { error: { code: string } };
      expect(body.error.code).toBe('mask_required');
      expect(pool.calls).toHaveLength(0);
    }

    // (c) Mandatory mask WITHOUT alpha channel (colorType=2 RGB) -> rejected 400 invalid_mask_asset BEFORE outbound
    {
      const fd = new FormData();
      fd.set('model', 'gpt-image-edit');
      fd.set('prompt', 'fix sky');
      fd.set(
        'image',
        new File([new Uint8Array(validRgbPng)], 'img.png', { type: 'image/png' }),
      );
      fd.set(
        'mask',
        new File([new Uint8Array(validRgbPng)], 'opaque-mask.png', {
          type: 'image/png',
        }),
      );
      const r = await h.app.request('/v1/images/edits', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
        body: fd,
      });
      expect(r.status).toBe(400);
      const body = (await r.json()) as { error: { code: string } };
      expect(body.error.code).toBe('invalid_mask_asset');
      expect(pool.calls).toHaveLength(0);
    }

    // (d) Oversized upload (> 20 MiB parser ceiling or > profile limit) -> rejected 413 BEFORE outbound
    {
      const hugePng = makeSyntheticPng({
        width: 128,
        height: 128,
        colorType: 2,
        idatSizeBytes: 9 * 1024 * 1024, // exceeds default 8 MiB per-image cap
      });
      const fd = new FormData();
      fd.set('model', 'gpt-image-edit');
      fd.set('prompt', 'huge upload');
      fd.set(
        'image',
        new File([new Uint8Array(hugePng)], 'too-big.png', { type: 'image/png' }),
      );
      const r = await h.app.request('/v1/images/edits', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
        body: fd,
      });
      expect(r.status).toBe(413);
      expect(pool.calls).toHaveLength(0);
    }

    // (e) Valid sync edit with sensitive client filenames -> stripped cleanly!
    const secretImageFilename = 'secret-client-passport-9981.png';
    const secretMaskFilename = 'confidential-mask-alpha-7742.png';
    {
      const fd = new FormData();
      fd.set('model', 'gpt-image-edit');
      fd.set('prompt', 'replace sky with aurora');
      fd.set('size', '1024x1024');
      fd.set('quality', 'standard');
      fd.set(
        'image',
        new File([new Uint8Array(validRgbPng)], secretImageFilename, {
          type: 'image/png',
        }),
      );
      fd.set(
        'mask',
        new File([new Uint8Array(validRgbaMask)], secretMaskFilename, {
          type: 'image/png',
        }),
      );
      const r = await h.app.request('/v1/images/edits', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
        body: fd,
      });
      expect(r.status).toBe(200);
      expect(pool.calls).toHaveLength(1);
      const call = pool.calls[0]!;
      expect(call.path).toBe('/v1/images/edits');
      expect(call.contentType).toContain('multipart/form-data; boundary=');
      // Original filenames MUST NOT leak to upstream body!
      expect(call.bodyText).not.toContain(secretImageFilename);
      expect(call.bodyText).not.toContain(secretMaskFilename);
      expect(call.bodyText).not.toContain('passport-9981');
      // Clean synthetic filenames are rebuilt
      expect(call.bodyText).toContain('filename="image_0.png"');
      expect(call.bodyText).toContain('filename="mask.png"');
    }

    // (f) Valid async edit -> 202 + worker executes + original filename absent from DB logs/events & upstream!
    {
      const fd = new FormData();
      fd.set('model', 'gpt-image-edit');
      fd.set('prompt', 'async edit snow');
      fd.set('size', '1024x1024');
      fd.set('quality', 'standard');
      fd.set(
        'image',
        new File([new Uint8Array(validRgbPng)], 'secret-async-doc-5541.png', {
          type: 'image/png',
        }),
      );
      fd.set(
        'mask',
        new File([new Uint8Array(validRgbaMask)], 'secret-async-mask-5541.png', {
          type: 'image/png',
        }),
      );
      const submitRes = await h.app.request('/v1/images/edits/async', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.plaintextKey}`,
          'idempotency-key': 'idem-edit-async-1',
        },
        body: fd,
      });
      expect(submitRes.status).toBe(202);
      expect(submitRes.headers.get('location')).toMatch(/^\/v1\/images\/tasks\/mt_/);
      expect(submitRes.headers.get('retry-after')).toBeTruthy();
      expect(submitRes.headers.get('cache-control')).toBe('no-store');
      const submitted = (await submitRes.json()) as { task_id: string };

      // Drive worker to completion
      for (let step = 0; step < 6; step += 1) {
        const progressed = await h.mediaRuntime.worker.runOnce();
        if (!progressed) break;
      }

      expect(pool.calls).toHaveLength(2);
      expect(pool.calls[1]!.bodyText).not.toContain('secret-async-doc-5541');
      expect(pool.calls[1]!.bodyText).not.toContain('secret-async-mask-5541');
      expect(pool.calls[1]!.bodyText).toContain('filename="image_0.png"');

      // Check request_logs & media_events never contain client filenames
      const allLogsJson = JSON.stringify(
        h.db.raw.prepare('SELECT * FROM request_logs').all(),
      );
      const allEventsJson = JSON.stringify(
        h.db.raw.prepare('SELECT * FROM media_events').all(),
      );
      expect(allLogsJson).not.toContain('secret-client-passport');
      expect(allLogsJson).not.toContain('secret-async-doc');
      expect(allEventsJson).not.toContain('secret-async-doc');

      const pollRes = await h.app.request(`/v1/images/tasks/${submitted.task_id}`, {
        headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
      });
      expect(pollRes.status).toBe(200);
      const view = (await pollRes.json()) as {
        status: string;
        result?: { data: unknown[] };
      };
      expect(view.status).toBe('completed');
      expect(view.result?.data).toHaveLength(1);
    }
  });

  it('Row 4: scales sync response cap for large multi-image Base64 (>20 MiB), omits response_format when policy is omit, enforces Bearer-less /media/t/{token} lifecycle (200/206/416/404/410), and deduplicates idempotent async submits', async () => {
    const h = buildTestHarness();
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        syncProfileRoutingEnabled: true,
        asyncTasksEnabled: true,
        workerClaimingEnabled: true,
        publicBaseUrl: 'https://media.example.invalid',
      },
    });

    // Build an 8.2 MiB valid PNG -> Base64 string is ~10.9 MiB; 2 images => ~21.9 MiB JSON (> 20 MiB!)
    const bigPng = makeSyntheticPng({
      width: 512,
      height: 512,
      colorType: 6,
      idatSizeBytes: 8_200_000,
    });
    const bigB64 = bigPng.toString('base64');
    const tinyPngBytes = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');

    const pool = await startMockPoolServer(async (_req, _buf, res, call) => {
      const requestedN = Number(call.jsonBody?.n ?? 1);
      if (requestedN === 2) {
        // Simulate slow multi-image generation returning >20 MiB Base64 JSON
        await new Promise((r) => setTimeout(r, 80));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            created: 1_760_000_020,
            data: [{ b64_json: bigB64 }, { b64_json: bigB64 }],
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1_760_000_021,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });

    const ch = h.repo.createChannel({
      name: 'Omit-Format-Pool',
      providerPreset: 'sub2api-relay',
      baseUrl: `${pool.origin}/v1`,
      apiKey: 'sk-test-omit-format',
      protocols: ['openai-images'],
      upstreamModel: 'gpt-image-1',
      modelPatterns: ['gpt-image-1'],
      enabled: true,
    });
    h.mediaRuntime.mediaRepo.upsertMediaProfile(
      makeFixedImageProfile({
        id: 'mp_gpt_image_omit',
        channelId: ch.id,
        entryModel: 'gpt-image-1',
        upstreamModel: 'gpt-image-1',
        operation: 'image_generate',
        unitCreditsMicro: 0,
        purchaseMicroCny: 150_000,
        responseFormats: ['omit'],
        defaultResponseFormat: 'omit',
        maxBatchN: 4,
      }),
    );

    const member = h.repo.createMember({
      name: 'Large Base64 User',
      totalCostLimitCny: 20,
    });
    const apiKey = h.repo.createApiKey({
      name: 'omit-key',
      memberId: member.id,
    });

    // (a) Caller requesting response_format: 'url' on omit-only model -> rejected BEFORE outbound!
    const badFmtRes = await h.app.request('/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-image-1',
        prompt: 'test url reject',
        response_format: 'url',
      }),
    });
    expect(badFmtRes.status).toBe(400);
    const badFmtBody = (await badFmtRes.json()) as { error: { code: string } };
    expect(badFmtBody.error.code).toBe('unsupported_response_format');
    expect(pool.calls).toHaveLength(0);

    // (b) Slow sync n=2 returning >20 MiB JSON -> succeeds without false 502 AND omits response_format upstream!
    const largeRes = await h.app.request('/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-image-1',
        prompt: 'two big images',
        n: 2,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(largeRes.status).toBe(200);
    const largeBody = (await largeRes.json()) as {
      data: Array<{ b64_json: string }>;
    };
    expect(largeBody.data).toHaveLength(2);
    expect(largeBody.data[0]!.b64_json.length).toBeGreaterThan(10_000_000);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0]!.jsonBody).not.toHaveProperty('response_format');

    // (c) Duplicate async submit with same Idempotency-Key -> same task_id, upstream executes ONCE!
    const submit1 = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'idem-row4-fixed-key',
      },
      body: JSON.stringify({
        model: 'gpt-image-1',
        prompt: 'ticket download image',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    const submit2 = await h.app.request('/v1/images/generations/async', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.plaintextKey}`,
        'content-type': 'application/json',
        'idempotency-key': 'idem-row4-fixed-key',
      },
      body: JSON.stringify({
        model: 'gpt-image-1',
        prompt: 'ticket download image',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(submit1.status).toBe(202);
    expect(submit2.status).toBe(202);
    const v1 = (await submit1.json()) as { task_id: string };
    const v2 = (await submit2.json()) as { task_id: string };
    expect(v1.task_id).toBe(v2.task_id);
    expect(submit2.headers.get('x-flash-studio-idempotent-replayed')).toBe('1');

    // Run worker to completion -> strictly ONE upstream call for this async task!
    for (let step = 0; step < 6; step += 1) {
      const progressed = await h.mediaRuntime.worker.runOnce();
      if (!progressed) break;
    }
    expect(pool.calls).toHaveLength(2); // 1 sync + 1 async (NEVER 2 async!)

    const pollRes = await h.app.request(`/v1/images/tasks/${v1.task_id}`, {
      headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
    });
    expect(pollRes.status).toBe(200);
    const completedView = (await pollRes.json()) as {
      status: string;
      result?: {
        data: Array<{
          asset_id: string;
          url: string | null;
          download_path: string | null;
          bytes: number;
        }>;
      };
    };
    expect(completedView.status).toBe('completed');
    expect(completedView.result?.data).toHaveLength(1);
    const firstAsset = completedView.result!.data[0]!;
    const ticketUrl = firstAsset.url!;
    expect(ticketUrl).toMatch(/^https:\/\/media\.example\.invalid\/media\/t\/.+/);
    const ticketPath = new URL(ticketUrl).pathname;

    // (d) Independent Bearer-less GET /media/t/{token} works WITHOUT Authorization header!
    const dlRes = await h.app.request(ticketPath);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(dlRes.headers.get('content-type')).toBe('image/png');
    expect(dlRes.headers.get('accept-ranges')).toBe('bytes');
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(dlBuf.equals(tinyPngBytes)).toBe(true);

    // Valid byte range -> 206 Partial Content
    const rangeRes = await h.app.request(ticketPath, {
      headers: { range: 'bytes=0-7' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(rangeRes.headers.get('content-range')).toBe(
      `bytes 0-7/${tinyPngBytes.byteLength}`,
    );
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBuf.equals(tinyPngBytes.subarray(0, 8))).toBe(true);

    // Out-of-bounds range -> 416
    const badRangeRes = await h.app.request(ticketPath, {
      headers: { range: 'bytes=999999-1000000' },
    });
    expect(badRangeRes.status).toBe(416);

    // Tampered ticket -> 404
    const tamperedRes = await h.app.request(`${ticketPath}tampered`);
    expect(tamperedRes.status).toBe(404);

    // Expired ticket -> 410 Gone
    const expiredIssued = issueMediaDownloadTicket({
      assetId: firstAsset.asset_id,
      taskId: v1.task_id,
      principalScope: `key:${apiKey.record.id}`,
      assetExpiresAt: Date.now() + 60_000,
      secret: TEST_SECRET,
      publicBaseUrl: 'https://media.example.invalid',
      now: Date.now() - 120_000,
      ttlMs: 30_000,
    });
    expect(expiredIssued.ok).toBe(true);
    const expiredToken = expiredIssued.ok ? expiredIssued.ticket.token : '';
    const expiredRes = await h.app.request(`/media/t/${expiredToken}`);
    expect(expiredRes.status).toBe(410);

    // When publicBaseUrl is cleared, task view omits ticket URL and falls back to authenticated /v1/images/assets/:id
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        publicBaseUrl: '',
      },
    });
    const fallbackPoll = await h.app.request(`/v1/images/tasks/${v1.task_id}`, {
      headers: { authorization: `Bearer ${apiKey.plaintextKey}` },
    });
    const fallbackView = (await fallbackPoll.json()) as {
      result?: { data: Array<{ asset_id: string; url: string | null; download_path: string | null }> };
    };
    expect(fallbackView.result?.data[0]?.url).toBeNull();
    expect(fallbackView.result?.data[0]?.download_path).toMatch(/^\/media\/t\/.+/);
    const authAssetDl = await h.app.request(
      `/v1/images/assets/${firstAsset.asset_id}`,
      { headers: { authorization: `Bearer ${apiKey.plaintextKey}` } },
    );
    expect(authAssetDl.status).toBe(200);
    expect(Buffer.from(await authAssetDl.arrayBuffer()).equals(tinyPngBytes)).toBe(
      true,
    );
  });
});
