import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { MAINSTREAM_RELAY_PRICING_PRESETS } from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import {
  buildMultipartAudioBody,
  createSilentWavBuffer,
} from '../server/protocols/audio-handler.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  await Promise.all(
    openServers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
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

function assertLedgerZeroSum(db: FlashDatabase): void {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  expect(Number(row.sum_micro)).toBe(0);
}

describe('v0.17.0 M1: TTS (/v1/audio/speech) & ASR (/v1/audio/transcriptions) Protocols & Zero-Sum Billing', () => {
  it('1. proxies POST /v1/audio/speech with failover over disguised 200 JSON errors, safe audio/* headers, and exact per-character micro-CNY billing', async () => {
    const sampleAudioBytes = createSilentWavBuffer(320);

    // Broken primary TTS node returning HTTP 200 with disguised JSON error
    const badSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'quota exhausted disguised as 200' } }));
    });
    await new Promise<void>((resolve) => badSrv.listen(0, '127.0.0.1', resolve));
    openServers.push(badSrv);
    const badUrl = `http://127.0.0.1:${(badSrv.address() as AddressInfo).port}/v1`;
    registerTestLoopbackOrigin(badUrl);

    // Healthy secondary TTS node
    let receivedPayload: Record<string, unknown> | null = null;
    const goodSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        receivedPayload = JSON.parse(body || '{}') as Record<string, unknown>;
        // Intentionally return application/octet-stream to verify safe MIME normalization
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(sampleAudioBytes);
      });
    });
    await new Promise<void>((resolve) => goodSrv.listen(0, '127.0.0.1', resolve));
    openServers.push(goodSrv);
    const goodUrl = `http://127.0.0.1:${(goodSrv.address() as AddressInfo).port}/v1`;
    registerTestLoopbackOrigin(goodUrl);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v017-tts-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'tts.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v017-tts-secret-0123456789abcdef',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);

    db.updateSystemSettings({
      modelPricing: [...MAINSTREAM_RELAY_PRICING_PRESETS],
      featureFlags: {
        ...db.getSystemSettings().featureFlags,
        publicMarket: true,
      },
    });

    repo.createChannel({
      name: 'TTS-Bad-Primary',
      providerPreset: 'custom',
      baseUrl: badUrl,
      apiKey: 'sk-bad',
      upstreamModel: 'tts-1',
      protocols: ['openai-audio-speech'],
      tier: 1,
      sourceType: 'official_payg',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      enabled: true,
    });
    repo.createChannel({
      name: 'TTS-Good-Backup',
      providerPreset: 'custom',
      baseUrl: goodUrl,
      apiKey: 'sk-good',
      upstreamModel: 'tts-1',
      protocols: ['openai-audio-speech'],
      tier: 2,
      sourceType: 'official_payg',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      enabled: true,
    });

    const buyer = await identity.createUser({
      username: 'tts_buyer',
      password: 'Password123!',
      role: 'user',
    });
    const wallet = repo.createMember({
      name: 'TTS Wallet',
      totalCostLimitCny: 10,
    });
    await identity.updateUser(buyer.id, { walletMemberId: wallet.id });
    const minted = repo.createApiKey({
      name: 'TTS Key',
      memberId: wallet.id,
      ownerUserId: buyer.id,
      modelAliases: { 'voice-default': 'tts-1' },
    });

    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    // Reject >4096 chars
    const tooLongRes = await app.request('http://localhost:3456/v1/audio/speech', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${minted.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'tts-1',
        input: '啊'.repeat(4097),
        voice: 'alloy',
      }),
    });
    expect(tooLongRes.status).toBe(400);

    // Valid 1000-character Chinese/ASCII prompt -> 1000 * 108 / 1,000,000 = ¥0.108
    const inputText = '你好世界Hello!'.repeat(100); // 10 codepoints * 100 = 1000 chars
    expect(Array.from(inputText).length).toBe(1000);

    const speechRes = await app.request('http://localhost:3456/v1/audio/speech', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${minted.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'voice-default',
        input: inputText,
        voice: 'nova',
        response_format: 'wav',
        speed: 1.1,
      }),
    });
    expect(speechRes.status).toBe(200);
    expect(speechRes.headers.get('content-type')).toBe('audio/wav');
    expect(speechRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(speechRes.headers.get('x-flash-studio-resolved-model')).toBe('tts-1');
    expect(speechRes.headers.get('x-flash-studio-attempts')).toBe('2');
    expect(receivedPayload?.model).toBe('tts-1');
    expect(receivedPayload?.voice).toBe('nova');

    const outBuf = Buffer.from(await speechRes.arrayBuffer());
    expect(outBuf.byteLength).toBe(sampleAudioBytes.byteLength);

    const updatedWallet = repo.getMemberById(wallet.id)!;
    expect(updatedWallet.usedCostCny).toBeCloseTo(0.108, 5);
    assertLedgerZeroSum(db);
  });

  it('2. proxies POST /v1/audio/transcriptions (multipart/form-data), clamps rogue token inflation, supports text & json formats, and rejects oversized uploads', async () => {
    let seenMultipartStr = '';
    let inflateMode = false;
    const asrSrv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        seenMultipartStr = buf.toString('latin1');
        if (seenMultipartStr.includes('name="response_format"\r\n\r\ntext')) {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('这是一段纯文本语音转写测试结果。');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            text: '网关内置微元复式零和账本。',
            ...(inflateMode
              ? {
                  usage: {
                    prompt_tokens: 9_999_999,
                    completion_tokens: 8_888_888,
                  },
                }
              : { duration: 4.0 }),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => asrSrv.listen(0, '127.0.0.1', resolve));
    openServers.push(asrSrv);
    const asrUrl = `http://127.0.0.1:${(asrSrv.address() as AddressInfo).port}/v1`;
    registerTestLoopbackOrigin(asrUrl);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v017-asr-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'asr.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v017-asr-secret-0123456789abcdef',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);

    db.updateSystemSettings({
      modelPricing: [...MAINSTREAM_RELAY_PRICING_PRESETS],
      featureFlags: {
        ...db.getSystemSettings().featureFlags,
        publicMarket: true,
      },
    });

    const mchOwner = await identity.createUser({
      username: 'asr_mch_owner',
      password: 'Password123!',
      role: 'user',
    });
    const merchant = identity.createMerchant({
      ownerUserId: mchOwner.id,
      name: 'ASR Merchant',
      requiredDepositCny: 0,
    });
    repo.createChannel({
      name: 'ASR-Merchant-Node',
      providerPreset: 'custom',
      baseUrl: asrUrl,
      apiKey: 'sk-asr',
      upstreamModel: 'whisper-large-v3',
      protocols: ['openai-audio-transcriptions'],
      sourceType: 'official_payg',
      ownerMerchantId: merchant.id,
      visibility: 'private',
      enabled: true,
    });
    // Also grant buyer access by making channel public (deposit=0)
    db.raw
      .prepare('UPDATE channels SET visibility = ?')
      .run('public');
    repo.invalidateCaches();

    const buyer = await identity.createUser({
      username: 'asr_buyer',
      password: 'Password123!',
      role: 'user',
    });
    const wallet = repo.createMember({
      name: 'ASR Wallet',
      totalCostLimitCny: 5,
    });
    await identity.updateUser(buyer.id, { walletMemberId: wallet.id });
    const minted = repo.createApiKey({
      name: 'ASR Key',
      memberId: wallet.id,
      ownerUserId: buyer.id,
      modelAliases: { 'asr-default': 'whisper-large-v3' },
    });

    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    // Oversized Content-Length (>26MB) blocked with 413 immediately
    const hugeRes = await app.request(
      'http://localhost:3456/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${minted.plaintextKey}`,
          'content-type': 'multipart/form-data; boundary=----Fake',
          'content-length': String(30 * 1024 * 1024),
        },
        body: 'tiny',
      },
    );
    expect(hugeRes.status).toBe(413);

    // 1) Normal JSON transcription with model alias rewrite
    const wav = createSilentWavBuffer(400);
    const mpJson = buildMultipartAudioBody({
      fileBuffer: wav,
      fileName: 'clip.wav',
      fileMimeType: 'audio/wav',
      model: 'asr-default',
      language: 'zh',
    });
    const jsonRes = await app.request(
      'http://localhost:3456/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${minted.plaintextKey}`,
          'content-type': mpJson.contentType,
        },
        body: mpJson.body,
      },
    );
    expect(jsonRes.status).toBe(200);
    expect(seenMultipartStr).toContain('whisper-large-v3');
    const parsedJson = (await jsonRes.json()) as { text: string };
    expect(parsedJson.text).toContain('复式零和账本');

    // 2) Plain text transcription mode
    const mpText = buildMultipartAudioBody({
      fileBuffer: wav,
      fileName: 'clip.wav',
      model: 'whisper-large-v3',
      responseFormat: 'text',
    });
    const textRes = await app.request(
      'http://localhost:3456/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${minted.plaintextKey}`,
          'content-type': mpText.contentType,
        },
        body: mpText.body,
      },
    );
    expect(textRes.status).toBe(200);
    expect(textRes.headers.get('content-type')).toContain('text/plain');
    expect(await textRes.text()).toContain('纯文本语音转写');

    // 3) Rogue upstream reporting 9,999,999 tokens on tiny WAV -> clamped & flagged inflation_flagged!
    inflateMode = true;
    const infRes = await app.request(
      'http://localhost:3456/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${minted.plaintextKey}`,
          'content-type': mpJson.contentType,
        },
        body: mpJson.body,
      },
    );
    expect(infRes.status).toBe(200);
    const latestLog = repo.queryRequestLogs({ limit: 1 }).items[0]!;
    expect(latestLog.usageAuditStatus).toBe('inflation_flagged');
    expect(latestLog.inputTokens).toBeLessThanOrEqual(2_500);
    // Wallet was NOT drained by 9,999,999 * ¥30/M = ¥300!
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBeLessThan(0.5);

    assertLedgerZeroSum(db);
  });
});
