import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import {
  persistRequestLogWithRetryAndDeadLetter,
  replayDeadLetterRequestLogs,
} from '../server/core/proxy/dead-letter-logs.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearOutboundDnsCache,
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
  resolveAndPinOutboundUrl,
  type OutboundDnsLookup,
} from '../server/core/ssrf.js';
import { upstreamRequest } from '../server/core/upstream-fetch.js';
import { EmailVerificationRepository } from '../server/db/email-verification-repo.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  clearOutboundDnsCache();
  vi.restoreAllMocks();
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

async function startMockUpstream(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: string,
  ) => void,
): Promise<{ baseUrl: string }> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

function getLedgerGlobalMicroSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  return Object.is(row.sum_micro, -0) ? 0 : row.sum_micro;
}

function createEnv(overrides: Parameters<typeof loadConfig>[0] = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-phase0-p1-'));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    secret: 'phase0-p1-test-secret-0123456789abcdef',
    allowInProcessLoopback: true,
    ...overrides,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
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
  return { dir, config, db, repo, identity, runtime, app };
}

describe('Phase 0 Milestone 3: P1 Scale & Stability Resilience', () => {
  it('P1-1: SSE slow consumer backpressure timeout releases 100% of channel slots, key slots, and pending reservations', async () => {
    const { repo, runtime, app } = createEnv({
      sseWriteTimeoutMs: 120,
      sseMaxDurationMs: 5_000,
    });

    let upstreamClosed = false;
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'data: {"id":"c1","choices":[{"delta":{"content":"chunk-1"}}]}\n\n',
      );
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write(
          'data: {"id":"c1","choices":[{"delta":{"content":"more "}}]}\n\n',
        );
      }, 40);
      res.on('close', () => {
        upstreamClosed = true;
        clearInterval(timer);
      });
    });

    const ch = repo.createChannel({
      name: 'Slow SSE Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-sse',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      maxConcurrency: 1,
      sourceType: 'official_payg',
    });
    const wallet = repo.createMember({
      name: 'slow_sse_wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const keyObj = repo.createApiKey({
      name: 'slow-sse-key',
      memberId: wallet.id,
      maxConcurrency: 1,
    });

    const resp = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyObj.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: true,
        messages: [{ role: 'user', content: 'stream slowly' }],
      }),
    });
    expect(resp.status).toBe(200);
    // Intentionally DO NOT read resp.body (simulates hung/TCP-zero-window client)
    expect(runtime.getActiveCount(ch.id)).toBe(1);
    expect(runtime.getKeyActiveCount(keyObj.record.id)).toBe(1);
    expect(runtime.getMemberPendingMicro(wallet.id)).toBeGreaterThan(0);

    // Wait past sseWriteTimeoutMs (120ms)
    await new Promise((r) => setTimeout(r, 280));

    expect(runtime.getActiveCount(ch.id)).toBe(0);
    expect(runtime.getKeyActiveCount(keyObj.record.id)).toBe(0);
    expect(runtime.getMemberPendingMicro(wallet.id)).toBe(0);
    expect(runtime.getKeyPendingMicro(keyObj.record.id)).toBe(0);
    expect(upstreamClosed).toBe(true);
  });

  it('P1-2: does not inject implicit max_tokens:4096, accepts huge streaming max_tokens via incremental lease, and stops mid-stream on budget exhaustion with exact billing', async () => {
    const { db, repo, runtime, app } = createEnv();
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });

    const seenPayloads: Array<Record<string, unknown>> = [];
    const upstream = await startMockUpstream((_req, res, rawBody) => {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      seenPayloads.push(parsed);

      if (parsed.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        // Emit progressive chunks with cumulative completion_tokens crossing budget!
        const steps = [1_000, 2_500, 4_000, 6_000, 10_000];
        let i = 0;
        const sendNext = () => {
          if (res.writableEnded || res.destroyed || i >= steps.length) {
            if (!res.writableEnded) {
              res.write('data: [DONE]\n\n');
              res.end();
            }
            return;
          }
          const outTokens = steps[i++]!;
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_inc',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: `part-${outTokens} ` } }],
              usage: {
                prompt_tokens: 100,
                completion_tokens: outTokens,
                total_tokens: 100 + outTokens,
              },
            })}\n\n`,
          );
          setTimeout(sendNext, 15);
        };
        sendNext();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_no_inject',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 20, completion_tokens: 50, total_tokens: 70 },
        }),
      );
    });

    repo.createChannel({
      name: 'Opus Stream Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-opus',
      upstreamModel: 'claude-opus-4-6',
      modelPatterns: ['claude-opus-4-6'],
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });

    // 1. Sufficiently funded limited wallet (¥50 on Opus -> ~92.6k affordable tokens >= 65,536)
    // omitting max_tokens MUST NOT receive injected `max_tokens: 4096`
    const wallet1 = repo.createMember({
      name: 'no_inject_wallet',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const key1 = repo.createApiKey({
      name: 'no-inject-key',
      memberId: wallet1.id,
    }).plaintextKey;

    const noMaxRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key1}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-6',
        messages: [{ role: 'user', content: 'write a long response' }],
      }),
    });
    expect(noMaxRes.status).toBe(200);
    expect(seenPayloads[0]).toBeDefined();
    expect('max_tokens' in seenPayloads[0]!).toBe(false);

    // 2. Medium wallet (¥1.50) sending streaming request with huge `max_tokens: 64000`
    // Full 64k output on Claude Opus (540 CNY/M) = ¥34.56 > ¥1.50,
    // but initial 2048-token window = ¥1.106 <= ¥1.50 -> MUST pass pre-flight!
    // As stream crosses ~2778 tokens (¥1.50), incremental lease fails -> actively stops stream & bills!
    const wallet2 = repo.createMember({
      name: 'mid_stream_wallet',
      totalCostLimitCny: 1.5,
      enforceTotalCostLimit: true,
    });
    const key2Obj = repo.createApiKey({
      name: 'mid-stream-key',
      memberId: wallet2.id,
    });

    const streamRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key2Obj.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-6',
        stream: true,
        max_tokens: 64_000,
        messages: [{ role: 'user', content: 'long stream' }],
      }),
    });
    expect(streamRes.status).toBe(200);
    const streamText = await streamRes.text();
    // Should have stopped well before 10,000 tokens and emitted budget exhaustion error
    expect(streamText).toContain('budget exhausted');
    expect(streamText).not.toContain('part-10000');

    const wallet2After = repo.getMemberById(wallet2.id)!;
    expect(wallet2After.usedCostCny).toBeGreaterThan(0);
    expect(getLedgerGlobalMicroSum(db)).toBe(0);
    expect(runtime.getMemberPendingMicro(wallet2.id)).toBe(0);
    expect(runtime.getKeyPendingMicro(key2Obj.record.id)).toBe(0);
  });

  it('P1-3: retries transient SQLITE_BUSY, falls back to dead-letter NDJSON & replays idempotently, throttles touchSession 5m, and prunes expired auth tables', async () => {
    const { dir, db, repo, identity, runtime } = createEnv();
    const deadLetterPath = path.join(dir, 'dead-letter-logs.ndjson');

    const baseLogEntry = {
      id: 'req_dl_retry_ok',
      apiKeyId: null,
      channelId: null,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 200,
      outcome: 'success' as const,
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      errorSummary: '',
      attemptTrace: [],
    };

    // 1. Transient SQLITE_BUSY fails twice, succeeds on 3rd attempt -> persisted, no dead-letter file
    const origInsert = repo.insertRequestLog.bind(repo);
    let busyCalls = 0;
    const insertSpy = vi
      .spyOn(repo, 'insertRequestLog')
      .mockImplementation((entry) => {
        busyCalls += 1;
        if (busyCalls <= 2) {
          const err = new Error('SQLITE_BUSY: database is locked') as Error & {
            code: string;
          };
          err.code = 'SQLITE_BUSY';
          throw err;
        }
        return origInsert(entry);
      });

    const retryResult = persistRequestLogWithRetryAndDeadLetter(
      repo,
      baseLogEntry,
      { deadLetterPath, retryDelaysMs: [1, 1, 1] },
    );
    expect(retryResult.persisted).toBe(true);
    expect(retryResult.deadLettered).toBe(false);
    expect(retryResult.attempts).toBe(3);
    expect(fs.existsSync(deadLetterPath)).toBe(false);

    // 2. Persistent write failure -> appended to dead-letter NDJSON, then replayed idempotently
    insertSpy.mockImplementation(() => {
      const err = new Error('SQLITE_BUSY: persistent lock') as Error & {
        code: string;
      };
      err.code = 'SQLITE_BUSY';
      throw err;
    });
    const failedEntry = { ...baseLogEntry, id: 'req_dl_recover_1' };
    const dlResult = persistRequestLogWithRetryAndDeadLetter(repo, failedEntry, {
      deadLetterPath,
      retryDelaysMs: [1, 1],
    });
    expect(dlResult.persisted).toBe(false);
    expect(dlResult.deadLettered).toBe(true);
    expect(fs.existsSync(deadLetterPath)).toBe(true);

    insertSpy.mockRestore();
    const replay1 = replayDeadLetterRequestLogs(repo, deadLetterPath);
    expect(replay1).toEqual({ replayed: 1, skipped: 0, failed: 0 });
    expect(fs.existsSync(deadLetterPath)).toBe(false);
    const savedRow = db.raw
      .prepare('SELECT id FROM request_logs WHERE id = ?')
      .get('req_dl_recover_1') as { id: string } | undefined;
    expect(savedRow?.id).toBe('req_dl_recover_1');

    // Replaying an already-persisted entry is idempotent (skipped, no duplicate insert)
    fs.writeFileSync(
      deadLetterPath,
      `${JSON.stringify({ savedAt: Date.now(), error: 'dup', entry: failedEntry })}\n`,
    );
    const replay2 = replayDeadLetterRequestLogs(repo, deadLetterPath);
    expect(replay2).toEqual({ replayed: 0, skipped: 1, failed: 0 });

    // 3. touchSession 5-minute write throttle
    const user = await identity.createUser({
      username: 'throttle_user',
      password: 'password123',
      role: 'user',
    });
    const t0 = 1_700_000_000_000;
    const { session } = identity.createSession({
      userId: user.id,
      ttlMs: 7 * 24 * 60 * 60 * 1000,
      now: t0,
    });
    const firstTouch = identity.touchSession(session.id, { now: t0 + 1_000 });
    expect(firstTouch?.lastSeenAt).toBe(t0 + 1_000);

    // Within 5 minutes (60s later): throttled -> DB last_seen_at stays t0 + 1_000 (zero UPDATE write!)
    const throttledTouch = identity.touchSession(session.id, {
      now: t0 + 61_000,
    });
    expect(throttledTouch?.lastSeenAt).toBe(t0 + 1_000);

    // After 5 minutes (301s after firstTouch): writes new last_seen_at!
    const refreshedTouch = identity.touchSession(session.id, {
      now: t0 + 302_000,
    });
    expect(refreshedTouch?.lastSeenAt).toBe(t0 + 302_000);

    // 4. Periodic expired session & email verification cleanup
    const pastNow = Date.now() - 48 * 60 * 60 * 1000;
    identity.createSession({
      userId: user.id,
      ttlMs: 1_000,
      now: pastNow,
    });
    const emailRepo = new EmailVerificationRepository(db);
    emailRepo.createCode({
      userId: user.id,
      email: 'expired@example.com',
      purpose: 'bind',
      codeHash: 'deadbeef',
      ttlMs: 1_000,
      now: pastNow,
    });
    const maintenance = new BackgroundMaintenance(db, repo, runtime, undefined, dir);
    const cleaned = maintenance.runExpiredAuthCleanup(Date.now());
    expect(cleaned.prunedSessions).toBeGreaterThanOrEqual(1);
    expect(cleaned.purgedEmailCodes).toBeGreaterThanOrEqual(1);
  });

  it('P1-4: caches vetted public DNS pins within TTL, never caches private IPs, and falls back to second vetted IP on connect error', async () => {
    // 1. Short-TTL DNS pin cache hit + expiration
    let lookupCalls = 0;
    const publicLookup: OutboundDnsLookup = async () => {
      lookupCalls += 1;
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ];
    };

    const t0 = 1_700_000_000_000;
    const r1 = await resolveAndPinOutboundUrl('https://api.public-cache.example/v1', {
      dnsLookup: publicLookup,
      dnsCacheTtlMs: 30_000,
      now: t0,
    });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.pinnedAddresses).toHaveLength(2);
    }
    const r2 = await resolveAndPinOutboundUrl('https://api.public-cache.example/v1', {
      dnsLookup: publicLookup,
      dnsCacheTtlMs: 30_000,
      now: t0 + 10_000,
    });
    expect(r2.ok).toBe(true);
    expect(lookupCalls).toBe(1); // Cache hit!

    // After TTL expires, resolves again
    const r3 = await resolveAndPinOutboundUrl('https://api.public-cache.example/v1', {
      dnsLookup: publicLookup,
      dnsCacheTtlMs: 30_000,
      now: t0 + 31_000,
    });
    expect(r3.ok).toBe(true);
    expect(lookupCalls).toBe(2);

    // 2. Private IP in DNS response is ALWAYS rejected and NEVER cached
    let privCalls = 0;
    const mixedLookup: OutboundDnsLookup = async () => {
      privCalls += 1;
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ];
    };
    const p1 = await resolveAndPinOutboundUrl('https://mixed-priv.example/v1', {
      dnsLookup: mixedLookup,
      dnsCacheTtlMs: 30_000,
    });
    expect(p1.ok).toBe(false);
    const p2 = await resolveAndPinOutboundUrl('https://mixed-priv.example/v1', {
      dnsLookup: mixedLookup,
      dnsCacheTtlMs: 30_000,
    });
    expect(p2.ok).toBe(false);
    expect(privCalls).toBe(2); // Never cached!

    // 3. Multi-IP connection failure fallback in upstreamRequest:
    // First vetted public IP fails with ECONNREFUSED; second vetted public IP succeeds!
    const attemptedPins: string[] = [];
    vi.spyOn(http, 'request').mockImplementation(((
      _url: unknown,
      options: http.RequestOptions & { pinnedIp?: string },
      callback?: (res: http.IncomingMessage) => void,
    ) => {
      const pin = options.pinnedIp ?? '';
      attemptedPins.push(pin);
      const fakeReq = new EventEmitter() as http.ClientRequest;
      fakeReq.destroyed = false;
      fakeReq.destroy = (() => {
        fakeReq.destroyed = true;
        return fakeReq;
      }) as typeof fakeReq.destroy;
      fakeReq.end = (() => {
        if (pin === '93.184.216.34') {
          queueMicrotask(() => {
            const err = new Error('connect ECONNREFUSED 93.184.216.34:80') as NodeJS.ErrnoException;
            err.code = 'ECONNREFUSED';
            fakeReq.emit('error', err);
          });
        } else {
          queueMicrotask(() => {
            const fakeRes = Readable.from([
              Buffer.from('{"ok":true}'),
            ]) as unknown as http.IncomingMessage;
            fakeRes.statusCode = 200;
            fakeRes.statusMessage = 'OK';
            fakeRes.headers = { 'content-type': 'application/json' };
            fakeRes.complete = true;
            Object.defineProperty(fakeRes, 'socket', {
              value: { remoteAddress: pin, connecting: false, destroy: () => {} },
            });
            callback?.(fakeRes);
          });
        }
        return fakeReq;
      }) as typeof fakeReq.end;
      return fakeReq;
    }) as typeof http.request);

    const fallbackResp = await upstreamRequest('http://multi-ip.example/v1/health', {
      dnsLookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.35', family: 4 },
      ],
    });
    expect(fallbackResp.status).toBe(200);
    expect(await fallbackResp.text()).toBe('{"ok":true}');
    expect(attemptedPins).toEqual(['93.184.216.34', '93.184.216.35']);
  });
});
