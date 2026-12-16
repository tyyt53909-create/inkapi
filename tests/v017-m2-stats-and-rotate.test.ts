import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { backfillHourlyStatsFromRequestLogs } from '../server/core/hourly-stats.js';
import {
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { createSilentWavBuffer } from '../server/protocols/audio-handler.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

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

async function startMockAudioUpstream(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBuf: Buffer,
  ) => void,
): Promise<{ baseUrl: string }> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

function assertLedgerZeroSum(db: FlashDatabase) {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  expect(Object.is(row.sum_micro, -0) ? 0 : row.sum_micro).toBe(0);
}

describe('v0.17.0 M2: Audio Browser Playground, Buyer 7/30d Analytics, Sub-Key Secret Rotation & Overview 24h Cost Pulse', () => {
  it('1. Audio browser playground enforces key ownership, CSP media-src blob:, strips keyId/channel leaks, and settles zero-sum', async () => {
    let capturedMultipartRaw = '';
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x64]);
    const upstream = await startMockAudioUpstream((req, res, rawBuf) => {
      if (req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        res.end(fakeMp3);
        return;
      }
      if (req.url === '/v1/audio/transcriptions') {
        capturedMultipartRaw = rawBuf.toString('latin1');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            text: '清晰简洁的语音转写结果',
            duration: 2.0,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v017-m2-1-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'm2-1.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    db.updateSystemSettings({
      modelPricing: [
        ...MAINSTREAM_RELAY_PRICING_PRESETS,
        ...DEFAULT_MODEL_PRICING,
      ],
    });

    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v017-m2-secret-0123456789abcdef',
      envAdminPassword: 'OperatorPassword123!',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const merchantPortal = new MerchantPortalRepository(db, identity);
    const runtime = new RuntimeState(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      merchantPortal,
      startedAt: Date.now(),
    });

    repo.createChannel({
      name: 'INTERNAL_VOICE_CHANNEL',
      providerPreset: 'siliconflow',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-voice-secret',
      upstreamModel: '*',
      modelPatterns: ['tts-1', 'whisper-1'],
      protocols: ['openai-audio-speech', 'openai-audio-transcriptions'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    const wallet = repo.createMember({
      name: 'Voice Buyer Wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const alice = await identity.createUser({
      username: 'alice_voice',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const bob = await identity.createUser({
      username: 'bob_voice',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });

    const { record: aliceKey } = repo.createApiKey({
      name: 'Alice Voice Key',
      memberId: wallet.id,
      ownerUserId: alice.id,
    });
    const { record: bobKey } = repo.createApiKey({
      name: 'Bob Voice Key',
      memberId: wallet.id,
      ownerUserId: bob.id,
    });

    const { rawToken: aliceTok } = identity.createSession({ userId: alice.id });
    const baseHeaders = {
      Cookie: `flash_studio_session=${aliceTok}`,
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
    };

    // Verify CSP includes media-src 'self' blob: data: and models-catalog includes audio protocols
    const catRes = await app.request('http://localhost:3456/api/me/models-catalog', {
      headers: baseHeaders,
    });
    expect(catRes.status).toBe(200);
    expect(catRes.headers.get('content-security-policy')).toContain(
      "media-src 'self' blob: data:",
    );
    const catJson = (await catRes.json()) as {
      models: Array<{ id: string; protocols: string[] }>;
    };
    const ttsCatalog = catJson.models.find((m) => m.id === 'tts-1');
    const asrCatalog = catJson.models.find((m) => m.id === 'whisper-1');
    expect(ttsCatalog?.protocols).toContain('openai-audio-speech');
    expect(asrCatalog?.protocols).toContain('openai-audio-transcriptions');

    // Cross-user keyId rejected with 404
    const crossSpeech = await app.request(
      'http://localhost:3456/api/me/playground/audio/speech',
      {
        method: 'POST',
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          keyId: bobKey.id,
          model: 'tts-1',
          input: '你好世界',
        }),
      },
    );
    expect(crossSpeech.status).toBe(404);

    // Valid TTS playground synthesis
    const speechRes = await app.request(
      'http://localhost:3456/api/me/playground/audio/speech',
      {
        method: 'POST',
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          keyId: aliceKey.id,
          model: 'tts-1',
          input: '你好，欢迎体验语音合成试玩台。',
          voice: 'nova',
          responseFormat: 'mp3',
          speed: 1.0,
        }),
      },
    );
    expect(speechRes.status).toBe(200);
    expect(speechRes.headers.get('content-type')).toBe('audio/mpeg');
    expect(speechRes.headers.get('x-flash-studio-channel')).toBeNull();
    const audioBytes = Buffer.from(await speechRes.arrayBuffer());
    expect(audioBytes.equals(fakeMp3)).toBe(true);

    // Valid ASR playground transcription via multipart/form-data
    const wavBuf = createSilentWavBuffer(800);
    const fd = new FormData();
    fd.append('keyId', aliceKey.id);
    fd.append('model', 'whisper-1');
    fd.append('language', 'zh');
    fd.append('responseFormat', 'json');
    fd.append(
      'file',
      new Blob([new Uint8Array(wavBuf)], { type: 'audio/wav' }),
      'sample.wav',
    );

    // Without X-Requested-With custom header, multipart form POST is blocked by CSRF guard (415)
    const bareFormFd = new FormData();
    bareFormFd.append('keyId', aliceKey.id);
    bareFormFd.append('model', 'whisper-1');
    bareFormFd.append(
      'file',
      new Blob([new Uint8Array(wavBuf)], { type: 'audio/wav' }),
      'sample.wav',
    );
    const bareAsrRes = await app.request(
      'http://localhost:3456/api/me/playground/audio/transcriptions',
      {
        method: 'POST',
        headers: baseHeaders,
        body: bareFormFd,
      },
    );
    expect(bareAsrRes.status).toBe(415);

    const asrRes = await app.request(
      'http://localhost:3456/api/me/playground/audio/transcriptions',
      {
        method: 'POST',
        headers: { ...baseHeaders, 'x-requested-with': 'FlashStudio' },
        body: fd,
      },
    );
    expect(asrRes.status).toBe(200);
    expect(asrRes.headers.get('x-flash-studio-channel')).toBeNull();
    const asrJson = (await asrRes.json()) as { text: string; duration: number };
    expect(asrJson.text).toBe('清晰简洁的语音转写结果');
    // Ensure internal keyId field was stripped before forwarding upstream
    expect(capturedMultipartRaw).not.toContain('name="keyId"');
    expect(capturedMultipartRaw).not.toContain(aliceKey.id);

    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBeGreaterThan(0);
    assertLedgerZeroSum(db);
  });

  it('2. GET /api/me/stats strictly isolates shared-wallet teammates, hides channel/merchant internals, and survives request_logs pruning (plus overview hourly24h costCny)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v017-m2-2-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'm2-2.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);

    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v017-m2-secret-2222222222abcdef',
      envAdminPassword: 'OperatorPassword123!',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    const ch = repo.createChannel({
      name: 'TOP_SECRET_PHYSICAL_NODE',
      providerPreset: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-top-secret',
      upstreamModel: 'provider-secret-model-v9',
      modelPatterns: ['gpt-4o-mini', 'tts-1', 'claude-sonnet-4'],
      protocols: ['openai-chat', 'openai-audio-speech'],
    });

    const sharedWallet = repo.createMember({
      name: 'Shared Team Wallet',
      totalCostLimitCny: 100,
      enforceTotalCostLimit: true,
    });

    const alice = await identity.createUser({
      username: 'alice_stats',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: sharedWallet.id,
    });
    const bob = await identity.createUser({
      username: 'bob_stats',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: sharedWallet.id,
    });

    const { record: aliceKeyA } = repo.createApiKey({
      name: 'Alice Main Key',
      memberId: sharedWallet.id,
      ownerUserId: alice.id,
    });
    const { record: aliceKeyB } = repo.createApiKey({
      name: 'Alice TTS Key',
      memberId: sharedWallet.id,
      ownerUserId: alice.id,
    });
    const { record: bobKey } = repo.createApiKey({
      name: 'Bob Secret Key',
      memberId: sharedWallet.id,
      ownerUserId: bob.id,
    });
    const { record: unownedKey } = repo.createApiKey({
      name: 'Legacy Unowned Key',
      memberId: sharedWallet.id,
      ownerUserId: null,
    });

    const now = Date.now();
    // Alice usage: today (gpt-4o-mini, 0.12 CNY) + 10 days ago (tts-1, 0.05 CNY)
    repo.insertRequestLog({
      createdAt: now - 15 * 60 * 1000,
      apiKeyId: aliceKeyA.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o-mini',
      upstreamModel: 'provider-secret-model-v9',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      durationMs: 120,
      ttftMs: 40,
      inputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 0.12,
      errorSummary: null,
    });
    const oldLogId = repo.insertRequestLog({
      apiKeyId: aliceKeyB.id,
      channelId: ch.id,
      clientProtocol: 'openai-audio-speech',
      upstreamProtocol: 'openai-audio-speech',
      translated: false,
      requestModel: 'tts-1',
      upstreamModel: 'provider-secret-model-v9',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      durationMs: 240,
      ttftMs: 240,
      inputTokens: 400,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costCny: 0.05,
      errorSummary: null,
    });
    db.raw
      .prepare('UPDATE request_logs SET created_at = ? WHERE id = ?')
      .run(now - 10 * 24 * 60 * 60 * 1000, oldLogId);

    // Teammate Bob & unowned key usage on the SAME shared wallet (must NEVER leak to Alice)
    repo.insertRequestLog({
      createdAt: now - 10 * 60 * 1000,
      apiKeyId: bobKey.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'claude-sonnet-4',
      upstreamModel: 'provider-secret-model-v9',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      durationMs: 300,
      ttftMs: 80,
      inputTokens: 5_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 2_000,
      costCny: 1.5,
      errorSummary: null,
    });
    repo.insertRequestLog({
      createdAt: now - 5 * 60 * 1000,
      apiKeyId: unownedKey.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'claude-sonnet-4',
      upstreamModel: 'provider-secret-model-v9',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      durationMs: 100,
      ttftMs: 30,
      inputTokens: 900,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      costCny: 0.88,
      errorSummary: null,
    });

    // Rebuild hourly_stats with the backdated 10-day-old row, then wipe raw request_logs completely!
    backfillHourlyStatsFromRequestLogs(db.raw);
    db.raw.exec('DELETE FROM request_logs');

    const { rawToken: aliceTok } = identity.createSession({ userId: alice.id });
    const aliceHeaders = {
      Cookie: `flash_studio_session=${aliceTok}`,
      host: 'localhost:3456',
    };

    // Invalid days rejected
    const badDaysRes = await app.request(
      'http://localhost:3456/api/me/stats?days=99',
      { headers: aliceHeaders },
    );
    expect(badDaysRes.status).toBe(400);

    // 7-day window for Alice -> sees ONLY today's 0.12 CNY on gpt-4o-mini
    const stats7Res = await app.request(
      'http://localhost:3456/api/me/stats?days=7',
      { headers: aliceHeaders },
    );
    expect(stats7Res.status).toBe(200);
    const stats7Raw = await stats7Res.text();
    expect(stats7Raw).not.toContain('TOP_SECRET_PHYSICAL_NODE');
    expect(stats7Raw).not.toContain('provider-secret-model-v9');
    expect(stats7Raw).not.toContain('claude-sonnet-4');
    expect(stats7Raw).not.toContain('Bob Secret Key');
    expect(stats7Raw).not.toContain('Legacy Unowned Key');

    const stats7 = JSON.parse(stats7Raw) as {
      days: number;
      totals: { requests: number; totalTokens: number; spentCny: number; spentCredits: number };
      daily: Array<{ date: string; requests: number; spentCny: number }>;
      hourly24h: Array<{ timestamp: number; requests: number; totalTokens: number; spentCny: number }>;
      byModel: Array<{ model: string; spentCny: number }>;
      byKey: Array<{ keyId: string; keyName: string; spentCny: number }>;
    };
    expect(stats7.days).toBe(7);
    expect(stats7.daily).toHaveLength(7);
    expect(stats7.hourly24h).toHaveLength(24);
    expect(stats7.hourly24h.reduce((s, h) => s + h.requests, 0)).toBe(1);
    expect(
      Math.round(stats7.hourly24h.reduce((s, h) => s + h.spentCny, 0) * 100) /
        100,
    ).toBe(0.12);
    expect(stats7.totals.requests).toBe(1);
    expect(stats7.totals.totalTokens).toBe(1_500);
    expect(stats7.totals.spentCny).toBe(0.12);
    expect(stats7.totals.spentCredits).toBe(12);
    expect(stats7.byModel.map((m) => m.model)).toEqual(['gpt-4o-mini']);
    expect(stats7.byKey.map((k) => k.keyId)).toEqual([aliceKeyA.id]);

    // 30-day window for Alice -> includes 10-day-old tts-1 (0.12 + 0.05 = 0.17 CNY)
    const stats30Res = await app.request(
      'http://localhost:3456/api/me/stats?days=30',
      { headers: aliceHeaders },
    );
    expect(stats30Res.status).toBe(200);
    const stats30 = (await stats30Res.json()) as typeof stats7;
    expect(stats30.days).toBe(30);
    expect(stats30.daily).toHaveLength(30);
    expect(stats30.totals.requests).toBe(2);
    expect(stats30.totals.spentCny).toBe(0.17);
    expect(stats30.byModel.map((m) => m.model)).toEqual(['gpt-4o-mini', 'tts-1']);
    expect(stats30.byKey.map((k) => k.keyId)).toEqual([
      aliceKeyA.id,
      aliceKeyB.id,
    ]);

    // Operator overview hourly24h still reflects 0.12 + 1.5 + 0.88 = 2.50 CNY even after request_logs deletion
    const adminUser = identity.getUserByUsername('admin')!;
    const { rawToken: adminTok } = identity.createSession({ userId: adminUser.id });
    const ovRes = await app.request('http://localhost:3456/api/stats/overview', {
      headers: {
        Cookie: `flash_studio_session=${adminTok}`,
        host: 'localhost:3456',
      },
    });
    expect(ovRes.status).toBe(200);
    const ovJson = (await ovRes.json()) as {
      hourly24h: Array<{ requests: number; costCny: number }>;
    };
    expect(ovJson.hourly24h).toHaveLength(24);
    const sum24hCost = ovJson.hourly24h.reduce((s, h) => s + h.costCny, 0);
    expect(Math.round(sum24hCost * 100) / 100).toBe(2.5);
  });

  it('3. Sub-key secret rotation invalidates old key in 0ms, preserves quotas/allowlists/aliases, blocks cross-tenant rotation, and logs secret-free audit', async () => {
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]);
    const upstream = await startMockAudioUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(fakeMp3);
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v017-m2-3-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'm2-3.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    db.updateSystemSettings({
      modelPricing: [
        ...MAINSTREAM_RELAY_PRICING_PRESETS,
        ...DEFAULT_MODEL_PRICING,
      ],
    });

    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v017-m2-secret-3333333333abcdef',
      envAdminPassword: 'OperatorPassword123!',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    repo.createChannel({
      name: 'TTS Node',
      providerPreset: 'siliconflow',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-tts',
      upstreamModel: '*',
      modelPatterns: ['tts-1'],
      protocols: ['openai-audio-speech'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    const wallet = repo.createMember({
      name: 'Rotate Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const alice = await identity.createUser({
      username: 'alice_rot',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const bob = await identity.createUser({
      username: 'bob_rot',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });

    const { record: initialRecord, plaintextKey: firstSecret } =
      repo.createApiKey({
        name: 'Prod Service Key',
        memberId: wallet.id,
        ownerUserId: alice.id,
        totalCostLimitCny: 8.5,
        enforceTotalCostLimit: true,
        rpmLimit: 60,
        allowedModels: ['tts-1', 'my-voice'],
        allowedIps: ['127.0.0.1'],
        modelAliases: { 'my-voice': 'tts-1' },
      });

    const loopbackEnv = {
      incoming: { socket: { remoteAddress: '127.0.0.1' } },
    };

    // 1) Warm up key hash cache with a real call using firstSecret + modelAlias
    const warmRes = await app.request(
      'http://localhost:3456/v1/audio/speech',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${firstSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'my-voice', input: 'Warm up cache' }),
      },
      loopbackEnv,
    );
    expect(warmRes.status).toBe(200);
    const beforeUsedReqs = repo.getApiKeyById(initialRecord.id)!.usedRequests;
    expect(beforeUsedReqs).toBe(1);

    // 2) Bob attempts cross-user rotation -> 404
    const { rawToken: bobTok } = identity.createSession({ userId: bob.id });
    const crossRot = await app.request(
      `http://localhost:3456/api/me/keys/${initialRecord.id}/rotate`,
      {
        method: 'POST',
        headers: {
          Cookie: `flash_studio_session=${bobTok}`,
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
        },
      },
    );
    expect(crossRot.status).toBe(404);

    // 3) Alice rotates her own key via /api/me/keys/:id/rotate
    const { rawToken: aliceTok } = identity.createSession({ userId: alice.id });
    const selfRotRes = await app.request(
      `http://localhost:3456/api/me/keys/${initialRecord.id}/rotate`,
      {
        method: 'POST',
        headers: {
          Cookie: `flash_studio_session=${aliceTok}`,
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
        },
      },
    );
    expect(selfRotRes.status).toBe(200);
    const selfRotJson = (await selfRotRes.json()) as {
      plaintextKey: string;
      key: {
        id: string;
        keyPrefix: string;
        totalCostLimitCny: number;
        rpmLimit: number;
        allowedModels: string[];
        allowedIps: string[];
        modelAliases: Record<string, string>;
        usedRequests: number;
      };
    };
    const secondSecret = selfRotJson.plaintextKey;
    expect(secondSecret.startsWith('fs-sk-')).toBe(true);
    expect(secondSecret).not.toBe(firstSecret);
    expect(selfRotJson.key.id).toBe(initialRecord.id);
    expect(selfRotJson.key.totalCostLimitCny).toBe(8.5);
    expect(selfRotJson.key.rpmLimit).toBe(60);
    expect(selfRotJson.key.allowedModels).toEqual(['tts-1', 'my-voice']);
    expect(selfRotJson.key.allowedIps).toEqual(['127.0.0.1']);
    expect(selfRotJson.key.modelAliases).toEqual({ 'my-voice': 'tts-1' });
    expect(selfRotJson.key.usedRequests).toBe(1);

    // 4) Old secret fails within 0ms (401), new secret succeeds immediately with preserved alias & IP allowlist!
    const oldCall = await app.request(
      'http://localhost:3456/v1/audio/speech',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${firstSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'my-voice', input: 'Should fail' }),
      },
      loopbackEnv,
    );
    expect(oldCall.status).toBe(401);

    const disallowedIpCall = await app.request(
      'http://localhost:3456/v1/audio/speech',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secondSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'my-voice', input: 'Blocked IP' }),
      },
      { incoming: { socket: { remoteAddress: '203.0.113.9' } } },
    );
    expect(disallowedIpCall.status).toBe(403);

    const newCall = await app.request(
      'http://localhost:3456/v1/audio/speech',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secondSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'my-voice', input: 'Should succeed' }),
      },
      loopbackEnv,
    );
    expect(newCall.status).toBe(200);

    // 5) Operator rotates via POST /api/keys/:id/rotate
    const adminUser = identity.getUserByUsername('admin')!;
    const { rawToken: adminTok } = identity.createSession({ userId: adminUser.id });
    const adminHeaders = {
      Cookie: `flash_studio_session=${adminTok}`,
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
    };
    const opRotRes = await app.request(
      `http://localhost:3456/api/keys/${initialRecord.id}/rotate`,
      {
        method: 'POST',
        headers: adminHeaders,
      },
    );
    expect(opRotRes.status).toBe(200);
    const opRotJson = (await opRotRes.json()) as { plaintextKey: string };
    const thirdSecret = opRotJson.plaintextKey;
    expect(thirdSecret).not.toBe(secondSecret);

    // 6) Verify security_audit_logs has 2 api_key_rotated events and ZERO plaintext secrets
    const auditRes = await app.request(
      'http://localhost:3456/api/security-audit?action=api_key_rotated',
      { headers: adminHeaders },
    );
    expect(auditRes.status).toBe(200);
    const auditRaw = await auditRes.text();
    expect(auditRaw).not.toContain(firstSecret);
    expect(auditRaw).not.toContain(secondSecret);
    expect(auditRaw).not.toContain(thirdSecret);
    const auditJson = JSON.parse(auditRaw) as {
      total: number;
      items: Array<{
        action: string;
        targetId: string;
        details: {
          keyName: string;
          previousKeyPrefix: string;
          newKeyPrefix: string;
          selfService: boolean;
        };
      }>;
    };
    expect(auditJson.total).toBe(2);
    expect(auditJson.items[0]!.details.selfService).toBe(false);
    expect(auditJson.items[1]!.details.selfService).toBe(true);
    expect(auditJson.items[1]!.details.previousKeyPrefix).toBe(
      initialRecord.keyPrefix,
    );

    assertLedgerZeroSum(db);
  });
});
