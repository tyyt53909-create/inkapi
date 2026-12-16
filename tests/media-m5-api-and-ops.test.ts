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
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { TINY_VALID_PNG_BASE64 } from './fixtures/media/mock-relay-pools.js';

const TEST_SECRET = 'media-m5-api-ops-secret-0123456789abcdef';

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

function makeSyntheticRgbaPng(): Buffer {
  return Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
}

async function startMockPool(
  handler: (
    req: http.IncomingMessage,
    bodyBuf: Buffer,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ origin: string; hits: Array<{ method: string; path: string }> }> {
  const hits: Array<{ method: string; path: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method ?? 'GET', path: req.url ?? '/' });
      void Promise.resolve(handler(req, Buffer.concat(chunks), res));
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
  return { origin, hits };
}

function buildHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-media-m5-api-'));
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
  const identity = new IdentityRepository(db);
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
    identity,
    runtime,
    mediaRuntime,
    startedAt: Date.now(),
  });
  return { dir, config, db, repo, identity, runtime, mediaRuntime, app };
}

async function createSignedInUser(
  h: ReturnType<typeof buildHarness>,
  username: string,
  balanceCny: number,
) {
  const member = h.repo.createMember({
    name: `${username} Wallet`,
    totalCostLimitCny: balanceCny,
  });
  const user = await h.identity.createUser({
    username,
    password: 'UserPass123!',
    role: 'user',
    walletMemberId: member.id,
    displayName: username,
  });
  const sess = h.identity.createSession({ userId: user.id });
  const key = h.repo.createApiKey({
    name: `${username}-key`,
    memberId: member.id,
    ownerUserId: user.id,
  });
  return {
    user,
    member,
    cookie: `flash_studio_session=${sess.rawToken}`,
    key,
  };
}

describe('M5 · Channel Media Profiles, User Media Workbench API & Operator Media Admin Ops', () => {
  it('M5.1: enforces zero inference on profile read/quote and enforces maxCostCny budget ceiling on verify-trial', async () => {
    const h = buildHarness();
    const pool = await startMockPool((_req, _buf, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-request-id': 'up_trial_001',
      });
      res.end(
        JSON.stringify({
          created: 1_760_000_500,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });

    const ch = h.repo.createChannel({
      name: 'M51-NewAPI-Pool',
      providerPreset: 'new-api-relay',
      baseUrl: pool.origin,
      apiKey: 'sk-m51-trial-key',
      protocols: ['openai-images'],
      upstreamModel: 'flux-m5',
      modelPatterns: ['flux-m5'],
      enabled: true,
    });

    const saveRes = await h.app.request(`/api/channels/${ch.id}/media-profiles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'mp_m51_gen',
        enabled: true,
        verifiedAt: null,
        entryModel: 'flux-m5',
        upstreamModel: 'flux-m5',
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
        maxBatchN: 4,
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
            { size: '1024x1024', quality: 'standard', unitAmount: 400_000 }, // ¥0.40
          ],
        },
      }),
    });
    expect(saveRes.status).toBe(201);

    // Loading profiles + quote preview MUST trigger ZERO upstream hits
    const listRes = await h.app.request(`/api/channels/${ch.id}/media-profiles`);
    expect(listRes.status).toBe(200);
    const quoteRes = await h.app.request(
      `/api/channels/${ch.id}/media-profiles/mp_m51_gen/quote`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ n: 2, size: '1024x1024', quality: 'standard' }),
      },
    );
    expect(quoteRes.status).toBe(200);
    const quoteBody = (await quoteRes.json()) as {
      ok: boolean;
      quote: { reservedCreditsMicro: number };
    };
    expect(quoteBody.ok).toBe(true);
    expect(quoteBody.quote.reservedCreditsMicro).toBeGreaterThan(0);
    expect(pool.hits).toHaveLength(0);

    // Trial with maxCostCny = 0.10 (< ¥0.40) -> blocked 403 BEFORE outbound call!
    const overBudget = await h.app.request(
      `/api/channels/${ch.id}/media-profiles/mp_m51_gen/verify-trial`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxCostCny: 0.1 }),
      },
    );
    expect(overBudget.status).toBe(403);
    expect(pool.hits).toHaveLength(0);

    // Trial with maxCostCny = 0.50 (>= ¥0.40) -> runs ONCE & records verifiedAt + reason!
    const okTrial = await h.app.request(
      `/api/channels/${ch.id}/media-profiles/mp_m51_gen/verify-trial`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxCostCny: 0.5 }),
      },
    );
    expect(okTrial.status).toBe(200);
    const trialJson = (await okTrial.json()) as {
      ok: boolean;
      profile: ChannelMediaProfile;
    };
    expect(trialJson.ok).toBe(true);
    expect(trialJson.profile.verifiedAt).toBeTruthy();
    expect(trialJson.profile.lastVerifiedStatus).toBe('ok');
    expect(trialJson.profile.lastVerifiedReason).toContain('1 张有效图片');
    expect(pool.hits).toHaveLength(1);
  });

  it('M5.2: runs full user workbench flow (catalog -> quote -> generate/edit async -> fixed Idempotency-Key replay -> download -> cross-user 404 -> queued cancel & failed release -> ledger correlation)', async () => {
    const h = buildHarness();
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        workerClaimingEnabled: true,
        maxActiveImageTasksPerPrincipal: 6,
      },
    });

    let failNextUpstream = false;
    const pool = await startMockPool((_req, _buf, res) => {
      if (failNextUpstream) {
        failNextUpstream = false;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'safety rejected prompt' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1_760_000_600,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });

    const ch = h.repo.createChannel({
      name: 'M52-Workbench-Pool',
      providerPreset: 'new-api-relay',
      baseUrl: pool.origin,
      apiKey: 'sk-m52-pool',
      protocols: ['openai-images'],
      upstreamModel: 'flux-studio',
      modelPatterns: ['flux-studio'],
      enabled: true,
    });
    const basePricing = {
      pricingVersion: 1,
      priceSource: 'cost_plus_multiplier' as const,
      meteringMode: 'per_image' as const,
      purchaseCurrency: 'CNY' as const,
      purchaseFxMicroCnyPerUnit: 1_000_000,
      saleMultiplierMicro: 1_000_000,
      specRates: [
        { size: '1024x1024', quality: 'standard', unitAmount: 250_000 }, // ¥0.25
      ],
    };
    h.mediaRuntime.mediaRepo.upsertMediaProfile({
      id: 'mp_m52_gen',
      version: 1,
      channelId: ch.id,
      enabled: true,
      verifiedAt: Date.now(),
      entryModel: 'flux-studio',
      upstreamModel: 'flux-studio',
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
      maxBatchN: 4,
      partialDeliveryPolicy: 'by_delivered_units',
      supportedResponseFormats: ['b64_json'],
      defaultResponseFormat: 'b64_json',
      allowedDownloadDomains: [],
      pricing: basePricing,
    });
    h.mediaRuntime.mediaRepo.upsertMediaProfile({
      id: 'mp_m52_edit',
      version: 1,
      channelId: ch.id,
      enabled: true,
      verifiedAt: Date.now(),
      entryModel: 'flux-studio',
      upstreamModel: 'flux-studio',
      operation: 'image_edit',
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
      editSpec: {
        maxInputImages: 4,
        maxImageBytes: 8 * 1024 * 1024,
        maxTotalUploadBytes: 20 * 1024 * 1024,
        allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
        supportsMask: true,
        maskRequired: false,
        maskRequiresAlpha: true,
      },
      allowedDownloadDomains: [],
      pricing: basePricing,
    });

    const userA = await createSignedInUser(h, 'alice_m5', 10);
    const userB = await createSignedInUser(h, 'bob_m5', 10);

    // 1) Catalog & Quote (ZERO upstream hits)
    const catRes = await h.app.request(
      `/api/me/media/catalog?keyId=${userA.key.record.id}`,
      { headers: { cookie: userA.cookie } },
    );
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as {
      asyncTasksEnabled: boolean;
      items: Array<{ model: string; operation: string }>;
    };
    expect(catJson.asyncTasksEnabled).toBe(true);
    expect(catJson.items).toHaveLength(2);

    const qRes = await h.app.request('/api/me/media/quote', {
      method: 'POST',
      headers: { cookie: userA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        keyId: userA.key.record.id,
        operation: 'image_edit',
        model: 'flux-studio',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
        inputImageCount: 1,
        hasMask: true,
      }),
    });
    expect(qRes.status).toBe(200);
    expect(pool.hits).toHaveLength(0);

    // 2) Submit multipart edit with fixed Idempotency-Key + replay twice -> same task_id, 1 upstream call!
    const buildEditForm = () => {
      const fd = new FormData();
      fd.set('keyId', userA.key.record.id);
      fd.set('operation', 'image_edit');
      fd.set('model', 'flux-studio');
      fd.set('prompt', 'warm paper coffee table');
      fd.set('n', '1');
      fd.set('size', '1024x1024');
      fd.set('quality', 'standard');
      fd.append(
        'image',
        new File([new Uint8Array(makeSyntheticRgbaPng())], 'private-upload-1.png', {
          type: 'image/png',
        }),
      );
      fd.set(
        'mask',
        new File([new Uint8Array(makeSyntheticRgbaPng())], 'private-mask-1.png', {
          type: 'image/png',
        }),
      );
      return fd;
    };

    const s1 = await h.app.request('/api/me/media/tasks', {
      method: 'POST',
      headers: {
        cookie: userA.cookie,
        'Idempotency-Key': 'wb-fixed-key-001',
        'X-Requested-With': 'FlashStudio',
      },
      body: buildEditForm(),
    });
    const s2 = await h.app.request('/api/me/media/tasks', {
      method: 'POST',
      headers: {
        cookie: userA.cookie,
        'Idempotency-Key': 'wb-fixed-key-001',
        'X-Requested-With': 'FlashStudio',
      },
      body: buildEditForm(),
    });
    expect(s1.status).toBe(202);
    expect(s2.status).toBe(202);
    const t1 = (await s1.json()) as { task_id: string; request_id: string };
    const t2 = (await s2.json()) as { task_id: string };
    expect(t1.task_id).toBe(t2.task_id);

    // Drive worker to completion
    for (let i = 0; i < 6; i += 1) {
      if (!(await h.mediaRuntime.worker.runOnce())) break;
    }
    expect(pool.hits).toHaveLength(1);

    // Check task list + session asset download + cross-user 404 + ledger correlation
    const listRes = await h.app.request('/api/me/media/tasks', {
      headers: { cookie: userA.cookie },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      items: Array<{
        task_id: string;
        request_id: string;
        status: string;
        billing: { status: string };
        result?: { data: Array<{ asset_id: string; download_path: string }> };
      }>;
    };
    expect(listed.items[0]!.status).toBe('completed');
    expect(listed.items[0]!.billing.status).toBe('settled');
    const assetPath = listed.items[0]!.result!.data[0]!.download_path;
    expect(assetPath).toMatch(/^\/api\/me\/media\/assets\/masset_/);

    const dlA = await h.app.request(assetPath, {
      headers: { cookie: userA.cookie },
    });
    expect(dlA.status).toBe(200);
    expect(
      Buffer.from(await dlA.arrayBuffer()).equals(makeSyntheticRgbaPng()),
    ).toBe(true);

    // User B cannot see task or download User A's asset!
    expect(
      (
        await h.app.request(`/api/me/media/tasks/${t1.task_id}`, {
          headers: { cookie: userB.cookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(assetPath, {
          headers: { cookie: userB.cookie },
        })
      ).status,
    ).toBe(404);

    // Correlated ledger entry exists for userA with exact request_id!
    const ledgerRes = await h.app.request('/api/me/ledger', {
      headers: { cookie: userA.cookie },
    });
    expect(ledgerRes.status).toBe(200);
    const ledgerJson = (await ledgerRes.json()) as {
      items: Array<{ requestId: string | null; amountCny: number }>;
    };
    const matchedEntry = ledgerJson.items.find(
      (e) => e.requestId === t1.request_id,
    );
    expect(matchedEntry).toBeTruthy();
    expect(matchedEntry!.amountCny).toBeCloseTo(-0.25, 6);

    // 3) Queued cancel -> immediate release without hitting upstream!
    const subCancel = await h.app.request('/api/me/media/tasks', {
      method: 'POST',
      headers: {
        cookie: userA.cookie,
        'content-type': 'application/json',
        'Idempotency-Key': 'wb-cancel-002',
      },
      body: JSON.stringify({
        keyId: userA.key.record.id,
        operation: 'image_generate',
        model: 'flux-studio',
        prompt: 'cancel before start',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(subCancel.status).toBe(202);
    const tCancel = ((await subCancel.json()) as { task_id: string }).task_id;
    const cancelRes = await h.app.request(
      `/api/me/media/tasks/${tCancel}/cancel`,
      { method: 'POST', headers: { cookie: userA.cookie } },
    );
    expect(cancelRes.status).toBe(200);
    const cancelledView = (await cancelRes.json()) as {
      status: string;
      billing: { status: string };
    };
    expect(cancelledView.status).toBe('cancelled');
    expect(cancelledView.billing.status).toBe('released');
    expect(pool.hits).toHaveLength(1); // Never called upstream!

    // 4) Definite upstream failure (400) -> failed + released!
    failNextUpstream = true;
    const subFail = await h.app.request('/api/me/media/tasks', {
      method: 'POST',
      headers: {
        cookie: userA.cookie,
        'content-type': 'application/json',
        'Idempotency-Key': 'wb-fail-003',
      },
      body: JSON.stringify({
        keyId: userA.key.record.id,
        operation: 'image_generate',
        model: 'flux-studio',
        prompt: 'trigger upstream 400',
        n: 1,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(subFail.status).toBe(202);
    const tFail = ((await subFail.json()) as { task_id: string }).task_id;
    for (let i = 0; i < 4; i += 1) {
      if (!(await h.mediaRuntime.worker.runOnce())) break;
    }
    const failViewRes = await h.app.request(`/api/me/media/tasks/${tFail}`, {
      headers: { cookie: userA.cookie },
    });
    const failView = (await failViewRes.json()) as {
      status: string;
      billing: { status: string };
    };
    expect(failView.status).toBe('failed');
    expect(failView.billing.status).toBe('released');

    h.db.flushGroupCommit({ rethrow: true });
    expect(runLedgerReconciliationCheck({ db: h.db }).allOk).toBe(true);
  });

  it('M5.3: exposes redacted operator exception queue, retry-collect, manual hold release, late bill variance logging, single-channel pause-sales, and label-safe /metrics', async () => {
    const h = buildHarness();
    h.db.updateSystemSettings({
      media: {
        ...h.db.getSystemSettings().media,
        asyncTasksEnabled: true,
        workerClaimingEnabled: true,
        maxActiveImageTasksPerPrincipal: 6,
      },
      observability: {
        ...h.db.getSystemSettings().observability,
        metricsEnabled: true,
      },
    });

    let return502 = true;
    const pool = await startMockPool((_req, _buf, res) => {
      if (return502) {
        res.writeHead(502);
        res.end('upstream gateway timeout');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1_760_000_700,
          data: [{ b64_json: TINY_VALID_PNG_BASE64 }],
        }),
      );
    });

    const ch = h.repo.createChannel({
      name: 'M53-Ops-Pool',
      providerPreset: 'new-api-relay',
      baseUrl: pool.origin,
      apiKey: 'sk-m53-super-secret-upstream-key',
      protocols: ['openai-images'],
      upstreamModel: 'flux-ops',
      modelPatterns: ['flux-ops'],
      enabled: true,
    });
    h.mediaRuntime.mediaRepo.upsertMediaProfile({
      id: 'mp_m53_ops',
      version: 1,
      channelId: ch.id,
      enabled: true,
      verifiedAt: Date.now(),
      entryModel: 'flux-ops',
      upstreamModel: 'flux-ops',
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
          { size: '1024x1024', quality: 'standard', unitAmount: 300_000 },
        ],
      },
    });

    const user = await createSignedInUser(h, 'ops_target_user', 10);
    const secretPrompt = 'CONFIDENTIAL_PROMPT_MUST_NOT_APPEAR_IN_ADMIN_QUEUE';

    // Task 1: 502 -> reconciling
    const s1 = await h.app.request('/api/me/media/tasks', {
      method: 'POST',
      headers: {
        cookie: user.cookie,
        'content-type': 'application/json',
        'Idempotency-Key': 'm53-reconciling-1',
      },
      body: JSON.stringify({
        keyId: user.key.record.id,
        operation: 'image_generate',
        model: 'flux-ops',
        prompt: secretPrompt,
        n: 1,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(s1.status).toBe(202);
    const tRecId = ((await s1.json()) as { task_id: string }).task_id;
    expect(await h.mediaRuntime.worker.runOnce()).toBe(true);
    expect(h.mediaRuntime.mediaRepo.getTaskById(tRecId)?.status).toBe(
      'reconciling',
    );

    // Task 2: succeeds -> then operator logs a late bill exceeding user charge!
    return502 = false;
    const s2 = await h.app.request('/api/me/media/tasks', {
      method: 'POST',
      headers: {
        cookie: user.cookie,
        'content-type': 'application/json',
        'Idempotency-Key': 'm53-settled-2',
      },
      body: JSON.stringify({
        keyId: user.key.record.id,
        operation: 'image_generate',
        model: 'flux-ops',
        prompt: secretPrompt,
        n: 1,
        size: '1024x1024',
        quality: 'standard',
      }),
    });
    expect(s2.status).toBe(202);
    const tOkId = ((await s2.json()) as { task_id: string }).task_id;
    for (let i = 0; i < 6; i += 1) {
      if (!(await h.mediaRuntime.worker.runOnce())) break;
    }
    expect(h.mediaRuntime.mediaRepo.getTaskById(tOkId)?.status).toBe(
      'succeeded',
    );

    // Inspect operator overview & redacted tasks & detail
    const ovRes = await h.app.request('/api/media-admin/overview');
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as {
      summary: { reconcilingTasks: number; succeededTasks: number; assetCount: number };
      alerts: Array<{ code: string }>;
      channels: Array<{ channelId: string; salesPaused: boolean }>;
    };
    expect(ov.summary.reconcilingTasks).toBe(1);
    expect(ov.summary.succeededTasks).toBe(1);
    expect(ov.summary.assetCount).toBe(1);
    expect(ov.alerts.some((a) => a.code === 'reconciling_tasks_pending')).toBe(
      true,
    );

    const queueRes = await h.app.request('/api/media-admin/tasks?onlyAbnormal=1');
    const queueText = await queueRes.text();
    expect(queueRes.status).toBe(200);
    expect(queueText).toContain(tRecId);
    // Redaction invariant: NEVER leak user prompt or upstream key!
    expect(queueText).not.toContain(secretPrompt);
    expect(queueText).not.toContain('sk-m53-super-secret');

    const detailRes = await h.app.request(`/api/media-admin/tasks/${tRecId}`);
    const detailText = await detailRes.text();
    expect(detailRes.status).toBe(200);
    expect(detailText).not.toContain(secretPrompt);
    expect(detailText).not.toContain('sk-m53-super-secret');

    // Manual release of reconciling hold
    const relRes = await h.app.request(
      `/api/media-admin/tasks/${tRecId}/release-hold`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'verified upstream 502 with zero bill' }),
      },
    );
    expect(relRes.status).toBe(200);
    expect(h.mediaRuntime.mediaRepo.getTaskById(tRecId)?.status).toBe('failed');
    expect(h.mediaRuntime.holdsRepo.countActiveHoldsForTerminalTasks()).toBe(0);

    // Late bill reconciliation on tOkId (upstream charged ¥0.50 vs ¥0.30 user charge -> logged, NO post-debit!)
    const walletBefore = h.repo.getMemberById(user.member.id)!.usedCostCny;
    const recBillRes = await h.app.request(
      `/api/media-admin/tasks/${tOkId}/reconcile-bill`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          actualPurchaseMicroCny: 500_000,
          reason: 'late upstream invoice',
        }),
      },
    );
    expect(recBillRes.status).toBe(200);
    const recBillJson = (await recBillRes.json()) as {
      ok: boolean;
      exceededUserCharge: boolean;
    };
    expect(recBillJson.ok).toBe(true);
    expect(recBillJson.exceededUserCharge).toBe(true);
    // User wallet MUST NOT be retroactively debited!
    expect(h.repo.getMemberById(user.member.id)!.usedCostCny).toBeCloseTo(
      walletBefore,
      6,
    );

    // Single-channel pause sales
    const pauseRes = await h.app.request(
      `/api/media-admin/channels/${ch.id}/pause-sales`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paused: true }),
      },
    );
    expect(pauseRes.status).toBe(200);
    expect(h.mediaRuntime.mediaRepo.getMediaProfile('mp_m53_ops')?.enabled).toBe(
      false,
    );

    // Prometheus metrics contain per-channel stats & asset bytes and ZERO user/key/task IDs!
    const metricsRes = await h.app.request('/metrics');
    expect(metricsRes.status).toBe(200);
    const mText = await metricsRes.text();
    expect(mText).toContain(`flash_studio_media_channel_tasks_total{channel_id="${ch.id}",status="succeeded"} 1`);
    expect(mText).toContain('flash_studio_media_reconciling_holds_micro_cny 0');
    expect(mText).toContain('flash_studio_media_assets_count 1');
    expect(mText).not.toContain(user.user.id);
    expect(mText).not.toContain(user.key.record.id);
    expect(mText).not.toContain(tRecId);
    expect(mText).not.toContain(tOkId);

    h.db.flushGroupCommit({ rethrow: true });
    expect(runLedgerReconciliationCheck({ db: h.db }).allOk).toBe(true);
  });
});
