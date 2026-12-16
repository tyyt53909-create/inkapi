import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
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
import {
  buildMultipartAudioBody,
  createSilentWavBuffer,
  isValidSynthesizedAudioPayload,
} from '../server/protocols/audio-handler.js';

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

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    buf: Buffer,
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

describe('v0.17.0 Adversarial Security & Ledger Hardening (P0-1..P2-2)', () => {
  it('P0-1 & P1-3: caps ASR JSON output tokens, falls back to platformInputTokens on inflation_flagged, protects daily hard limit, and strips upstream_model/x_groq', async () => {
    const hugeTranscript = '字'.repeat(40_000);
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'secret-provider-whisper-internal-v9',
          x_groq: { id: 'req_internal_leak' },
          text: hugeTranscript,
          usage: {
            prompt_tokens: 9_000_000,
            completion_tokens: 4_000_000,
            total_tokens: 13_000_000,
          },
        }),
      );
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v017-aud1-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'aud1.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    db.updateSystemSettings({
      featureFlags: {
        publicMarket: true,
        merchantSelfService: true,
        multiHopResale: true,
        fraudArbitration3x: true,
      },
      modelPricing: [
        ...MAINSTREAM_RELAY_PRICING_PRESETS,
        ...DEFAULT_MODEL_PRICING,
      ],
    });

    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v017-audit-secret-1111111111abcdef',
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
      name: 'ASR Node',
      providerPreset: 'siliconflow',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-asr',
      upstreamModel: 'secret-provider-whisper-internal-v9',
      modelPatterns: ['gpt-4o-transcribe'],
      protocols: ['openai-audio-transcriptions'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    // Wallet with strict daily hard limit ONLY (no totalCostLimitCny)
    const wallet = repo.createMember({
      name: 'Daily Cap Wallet',
      dailyCostLimitCny: 0.5,
      enforceDailyCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'ASR Key',
      memberId: wallet.id,
      modelAliases: { 'my-asr': 'gpt-4o-transcribe' },
    });

    const wav = createSilentWavBuffer(800); // ~50ms WAV -> 25 platformInputTokens, reservedOutputTokens = 512
    const mp = buildMultipartAudioBody({
      fileBuffer: wav,
      fileName: 'clip.wav',
      model: 'my-asr',
      responseFormat: 'json',
    });

    const res = await app.request(
      'http://localhost:3456/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': mp.contentType,
        },
        body: new Uint8Array(mp.body.buffer, mp.body.byteOffset, mp.body.byteLength),
      },
    );
    expect(res.status).toBe(200);
    const bodyJson = (await res.json()) as Record<string, unknown>;
    // P1-3: upstream_model & x_groq stripped/rewritten to resolved requestModel
    expect(bodyJson.model).toBe('gpt-4o-transcribe');
    expect(bodyJson.x_groq).toBeUndefined();

    // P0-1: inflation_flagged fell back to platformInputTokens (25) and capped output tokens to reservedOutputTokens (512)
    const logRow = db.raw
      .prepare('SELECT input_tokens, output_tokens, usage_audit_status, cost_cny FROM request_logs LIMIT 1')
      .get() as {
      input_tokens: number;
      output_tokens: number;
      usage_audit_status: string;
      cost_cny: number;
    };
    expect(logRow.usage_audit_status).toBe('inflation_flagged');
    expect(logRow.input_tokens).toBe(25);
    expect(logRow.output_tokens).toBeLessThanOrEqual(512);
    expect(logRow.cost_cny).toBeLessThan(0.05);
    expect(repo.getMemberTodayEstimatedCost(wallet.id).estimatedCostCny).toBeLessThanOrEqual(0.5);
    assertLedgerZeroSum(db);
  });

  it('P0-2: rejects application/problem+json, image/svg+xml, and octet-stream HTML/JSON error bodies in both live TTS proxy and channel probe', async () => {
    expect(
      isValidSynthesizedAudioPayload(
        'application/problem+json',
        Buffer.from('{"title":"Quota Exceeded"}'),
      ),
    ).toBe(false);
    expect(
      isValidSynthesizedAudioPayload(
        'image/svg+xml',
        Buffer.from('<svg onload="alert(1)"></svg>'),
      ),
    ).toBe(false);
    expect(
      isValidSynthesizedAudioPayload(
        'application/octet-stream',
        Buffer.from('  <!DOCTYPE html><html>Error</html>'),
      ),
    ).toBe(false);
    expect(
      isValidSynthesizedAudioPayload(
        'audio/mpeg',
        Buffer.from('{"error":"upstream failed"}'),
      ),
    ).toBe(false);

    const badNode = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/problem+json' });
      res.end('{"type":"about:blank","title":"Upstream Outage"}');
    });
    const goodAudio = createSilentWavBuffer(320);
    const goodNode = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(goodAudio);
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v017-aud2-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'aud2.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);

    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v017-audit-secret-2222222222abcdef',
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

    const badCh = repo.createChannel({
      name: 'Broken ProblemJson TTS',
      providerPreset: 'siliconflow',
      baseUrl: `${badNode.baseUrl}/v1`,
      apiKey: 'sk-bad',
      upstreamModel: 'tts-1',
      modelPatterns: ['tts-1'],
      protocols: ['openai-audio-speech'],
      tier: 1,
    });
    repo.createChannel({
      name: 'Healthy Wav TTS',
      providerPreset: 'siliconflow',
      baseUrl: `${goodNode.baseUrl}/v1`,
      apiKey: 'sk-good',
      upstreamModel: 'tts-1',
      modelPatterns: ['tts-1'],
      protocols: ['openai-audio-speech'],
      tier: 2,
    });

    const { plaintextKey } = repo.createApiKey({ name: 'TTS Key' });
    const ttsRes = await app.request('http://localhost:3456/v1/audio/speech', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'tts-1',
        input: 'Failover over problem+json',
        response_format: 'wav',
      }),
    });
    expect(ttsRes.status).toBe(200);
    expect(Buffer.from(await ttsRes.arrayBuffer()).equals(goodAudio)).toBe(true);

    // Operator channel test on badCh must report ok: false instead of marking healthy
    const admin = identity.getUserByUsername('admin')!;
    const { rawToken: adminTok } = identity.createSession({ userId: admin.id });
    const testRes = await app.request(
      `http://localhost:3456/api/channels/${badCh.id}/test`,
      {
        method: 'POST',
        headers: {
          Cookie: `flash_studio_session=${adminTok}`,
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
          'content-type': 'application/json',
        },
        body: '{}',
      },
    );
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean };
    expect(testJson.ok).toBe(false);
  });

  it('P0-3, P1-1, P1-2, P1-4 & P2-1: enforces pre-upload quota/concurrency gates, 64KB TTS body cap, 429 on 0-attempt saturation, disabled-wallet rotate block,expired-key audit log, and hourly_stats index', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v017-aud3-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'aud3.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);

    // P2-1: Verify idx_hourly_stats_api_key_date exists
    const idxRow = db.raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_hourly_stats_api_key_date'",
      )
      .get() as { name?: string } | undefined;
    expect(idxRow?.name).toBe('idx_hourly_stats_api_key_date');

    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v017-audit-secret-3333333333abcdef',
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

    const satCh = repo.createChannel({
      name: 'Single Slot TTS',
      providerPreset: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-1',
      upstreamModel: 'tts-1',
      modelPatterns: ['tts-1', 'whisper-1'],
      protocols: ['openai-audio-speech', 'openai-audio-transcriptions'],
      maxConcurrency: 1,
    });

    // Occupy the single channel slot so attempts === 0
    expect(runtime.tryAcquire(satCh.id, 1)).toBe(true);

    const wallet = repo.createMember({
      name: 'Buyer Wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const buyer = await identity.createUser({
      username: 'buyer_aud3',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const { record: buyerKey, plaintextKey: buyerPlain } = repo.createApiKey({
      name: 'Buyer Key',
      memberId: wallet.id,
      ownerUserId: buyer.id,
      maxConcurrency: 1,
    });

    // P1-1: Channel saturated (attempts === 0) returns 429, NOT 502!
    const satRes = await app.request('http://localhost:3456/v1/audio/speech', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerPlain}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'tts-1', input: 'Hello' }),
    });
    expect(satRes.status).toBe(429);
    runtime.release(satCh.id);

    // P1-4a: >64KB JSON body on /v1/audio/speech rejected with 413
    const hugeJson = JSON.stringify({
      model: 'tts-1',
      input: 'ok',
      extra: 'x'.repeat(70 * 1024),
    });
    const bigSpeechRes = await app.request(
      'http://localhost:3456/v1/audio/speech',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerPlain}`,
          'content-type': 'application/json',
        },
        body: hugeJson,
      },
    );
    expect(bigSpeechRes.status).toBe(413);

    // P0-3: Pre-upload fast rejection before reading stream when key concurrency is full!
    expect(runtime.tryAcquireKey(buyerKey.id, 1)).toBe(true);
    let bodyStreamRead = false;
    const trackedStream = new ReadableStream<Uint8Array>(
      {
        pull(ctrl) {
          bodyStreamRead = true;
          ctrl.enqueue(new Uint8Array(1024));
          ctrl.close();
        },
      },
      { highWaterMark: 0 },
    );
    const preflightBlocked = await app.request(
      'http://localhost:3456/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerPlain}`,
          'content-type': 'multipart/form-data; boundary=----Test',
        },
        body: trackedStream,
        duplex: 'half',
      } as RequestInit,
    );
    expect(preflightBlocked.status).toBe(429);
    expect(bodyStreamRead).toBe(false);
    runtime.releaseKey(buyerKey.id);

    // P1-2: Disable wallet -> POST /api/me/keys/:id/rotate rejected with 400 wallet_disabled
    repo.updateMember(wallet.id, { enabled: false });
    const { rawToken: buyerTok } = identity.createSession({ userId: buyer.id });
    const disabledRotRes = await app.request(
      `http://localhost:3456/api/me/keys/${buyerKey.id}/rotate`,
      {
        method: 'POST',
        headers: {
          Cookie: `flash_studio_session=${buyerTok}`,
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
          'content-type': 'application/json',
        },
        body: '{}',
      },
    );
    expect(disabledRotRes.status).toBe(400);
    expect(((await disabledRotRes.json()) as { error: string }).error).toBe(
      'wallet_disabled',
    );

    // P1-4b: Expired key on /v1/audio/speech logs 401 row into request_logs
    const { record: expRec, plaintextKey: expPlain } = repo.createApiKey({
      name: 'Expired Audio Key',
      expiresAt: Date.now() - 5_000,
    });
    const expRes = await app.request('http://localhost:3456/v1/audio/speech', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${expPlain}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'tts-1', input: 'hi' }),
    });
    expect(expRes.status).toBe(401);
    const expLog = db.raw
      .prepare(
        'SELECT status_code, client_protocol FROM request_logs WHERE api_key_id = ?',
      )
      .get(expRec.id) as { status_code: number; client_protocol: string } | undefined;
    expect(expLog?.status_code).toBe(401);
    expect(expLog?.client_protocol).toBe('openai-audio-speech');
  });
});
