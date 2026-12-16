import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../server/config.js';
import { reverseHourlyStatsRefund } from '../server/core/hourly-stats.js';
import { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import {
  createProxySseStream,
  isPureSseCommentBytes,
} from '../server/core/proxy/stream-finalize.js';
import type { ProxyDeps, ProxyLogEntry } from '../server/core/proxy/headers.js';
import { buildCostQualityStats } from '../server/core/router/cost-quality.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { getBeijingDateKey, isBeijingOffPeak } from '../server/core/time.js';
import { createNodeReadableChunkReader } from '../server/core/upstream-fetch.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { tryExtractSimpleOpenAiChatSseContent } from '../server/protocols/translator/shared.js';
import { SseUsageObserver } from '../server/protocols/translator/sse-translators.js';
import { createComplaintsRoutes } from '../server/routes/complaints.js';
import { createKeysRoutes } from '../server/routes/keys.js';
import { renderPrometheusMetrics } from '../server/routes/metrics.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // Ignore already closed handles
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestConfig(dir: string): AppConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    dbPath: path.join(dir, 'test.sqlite'),
    secret: 'test-secret-r1-f1',
    adminPassword: '',
    logRetentionDays: 30,
    sseWriteTimeoutMs: 4000,
    sseMaxDurationMs: 600_000,
    trustProxy: false,
    trustedProxyIps: [],
    allowPrivateUpstreamTargets: true,
    corsOrigins: [],
    nodeEnv: 'test',
  } as unknown as AppConfig;
}

function createFakeReader(chunks: Uint8Array[]) {
  let idx = 0;
  return {
    async read() {
      if (idx < chunks.length) {
        return { value: chunks[idx++]!, done: false as const };
      }
      return { value: undefined, done: true as const };
    },
    async cancel() {},
  };
}

describe('Phase 1 Audit R1-F1: DB, SSE Hotpath, Cost-Quality & P2 Regressions', () => {
  it('P0-1: keeps WAL checkpoint worker resident without re-spawning and waits synchronously for worker close on db.close()', async () => {
    const dir = createTempDir('r1-f1-wal-');
    const dbPath = path.join(dir, 'wal.sqlite');
    const db = new FlashDatabase(dbPath, {
      walWorkerSpawnWrites: 1,
      walCheckpointIntervalMs: 80,
      walWorkerCloseTimeoutMs: 2000,
    });
    openDbs.push(db);
    const repo = new FlashRepository(db, 'secret');

    const ch = repo.createChannel({
      name: 'wal-ch',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'sk-test',
      upstreamModel: 'gpt-4o-mini',
      protocols: ['openai-chat'],
    });

    // Trigger group-commit write -> spawns persistent WAL worker once
    repo.insertRequestLog({
      id: 'req_wal_1',
      apiKeyId: null,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o-mini',
      upstreamModel: 'gpt-4o-mini',
      stream: true,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 20,
      durationMs: 100,
      inputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 5,
      requestUnits: 1,
      errorSummary: '',
      attemptTrace: [],
    });

    const statsAfterFirst = db.getWalCheckpointWorkerStats();
    expect(statsAfterFirst.spawnCount).toBe(1);
    expect(statsAfterFirst.active).toBe(true);

    // Wait across multiple checkpoint intervals (80ms * 3 = 240ms) and write again
    await new Promise((r) => setTimeout(r, 240));
    repo.insertRequestLog({
      id: 'req_wal_2',
      apiKeyId: null,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o-mini',
      upstreamModel: 'gpt-4o-mini',
      stream: true,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 15,
      durationMs: 90,
      inputTokens: 12,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 6,
      requestUnits: 1,
      errorSummary: '',
      attemptTrace: [],
    });

    const statsBeforeClose = db.getWalCheckpointWorkerStats();
    expect(statsBeforeClose.spawnCount).toBe(1);
    expect(statsBeforeClose.active).toBe(true);

    // Close synchronously while req_wal_2 is still in the 20ms group-commit window
    db.close();
    openDbs.splice(openDbs.indexOf(db), 1);

    const statsAfterClose = db.getWalCheckpointWorkerStats();
    expect(statsAfterClose.active).toBe(false);
    expect(statsAfterClose.lastClosedCleanly).toBe(true);

    // Reopen and verify both writes persisted cleanly without corruption
    const reopened = new FlashDatabase(dbPath);
    openDbs.push(reopened);
    const cnt = reopened.raw
      .prepare("SELECT COUNT(*) AS c FROM request_logs WHERE id IN ('req_wal_1', 'req_wal_2')")
      .get() as { c: number };
    expect(cnt.c).toBe(2);
  });

  it('P0-2: never skips SSE sampling on TCP fragmentation starting with ":" or split UTF-8 multi-byte characters', async () => {
    const enc = new TextEncoder();

    // Unit checks on isPureSseCommentBytes + SseUsageObserver.hasPendingIncompleteState
    const cleanObs = new SseUsageObserver('openai-chat', 'gpt-4o-mini');
    expect(cleanObs.hasPendingIncompleteState()).toBe(false);
    expect(isPureSseCommentBytes(enc.encode(': keepalive\n\n'), cleanObs)).toBe(true);
    expect(isPureSseCommentBytes(enc.encode(': pad1\r\n: pad2\r\n'), cleanObs)).toBe(true);
    expect(isPureSseCommentBytes(enc.encode(': no-newline'), cleanObs)).toBe(false);
    expect(isPureSseCommentBytes(enc.encode(': c1\ndata: {}\n'), cleanObs)).toBe(false);

    // Case A: Previous chunk ended mid-JSON without '\n', next chunk starts with ':'
    const part1 = enc.encode('data: {"id":"1","choices":[{"delta":{"content":"hello');
    const part2 = enc.encode(
      ':world"}}],"usage":{"prompt_tokens":42,"completion_tokens":18,"total_tokens":60}}\n\n',
    );
    const part3 = enc.encode('data: [DONE]\n\n');

    const fragObs = new SseUsageObserver('openai-chat', 'gpt-4o-mini');
    fragObs.trackDecodedBytes(part1);
    fragObs.observe(new TextDecoder().decode(part1, { stream: true }));
    expect(fragObs.hasPendingIncompleteState()).toBe(true);
    expect(isPureSseCommentBytes(part2, fragObs)).toBe(false);

    // Case B: Chunk ends with '\n' + first byte of 3-byte UTF-8 '中' (0xE4):
    // line buffer is empty, ONLY pendingUtf8Needed detects incomplete state!
    const utf8LeadChunk = Buffer.concat([Buffer.from(': keepalive\n', 'utf8'), Buffer.from([0xe4])]);
    const utf8Obs = new SseUsageObserver('openai-chat', 'gpt-4o-mini');
    const utf8Dec = new TextDecoder();
    utf8Obs.trackDecodedBytes(utf8LeadChunk);
    utf8Obs.observe(utf8Dec.decode(utf8LeadChunk, { stream: true }));
    expect(utf8Obs.hasPendingIncompleteState()).toBe(true);
    expect(isPureSseCommentBytes(enc.encode(': another\n'), utf8Obs)).toBe(false);

    // End-to-end createProxySseStream test with both ':' split and multi-byte CJK UTF-8 split
    const dir = createTempDir('r1-f1-sse-');
    const db = new FlashDatabase(path.join(dir, 'sse.sqlite'));
    openDbs.push(db);
    const repo = new FlashRepository(db, 'secret');
    const runtime = new RuntimeState(db);
    const ch = repo.createChannel({
      name: 'sse-ch',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'sk-test',
      upstreamModel: 'gpt-4o-mini',
      protocols: ['openai-chat'],
    });

    const cjkEvent = Buffer.from(
      'data: {"id":"2","choices":[{"delta":{"content":"你好世界"}}]}\n\n',
      'utf8',
    );
    // Split right inside the 3-byte UTF-8 sequence for '你' (0xE4 0xBD 0xA0)
    const niIdx = cjkEvent.indexOf(Buffer.from('你', 'utf8'));
    const cjkPart1 = cjkEvent.subarray(0, niIdx + 1); // ends with 0xE4
    const cjkPart2 = cjkEvent.subarray(niIdx + 1); // starts with 0xBD 0xA0

    const recordedLogs: ProxyLogEntry[] = [];
    const deps = {
      config: makeTestConfig(dir),
      db,
      repo,
      runtime,
    } as unknown as ProxyDeps;

    const stream = createProxySseStream({
      requestId: 'req_sse_frag',
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o-mini',
      upstreamModel: 'gpt-4o-mini',
      entryChannel: ch,
      channel: ch,
      channelSnapshot: repo.snapshotChannelBilling(ch),
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      firstChunkLatencyMs: 10,
      fingerprint: '',
      shouldWriteSticky: false,
      stickyTtlSeconds: 0,
      exposeInternalDetails: false,
      settings: db.getSystemSettings(),
      streamTimeoutMs: 5000,
      platformInputTokens: 42,
      maxCompletionTokens: null,
      verificationSettings: db.getSystemSettings().verification,
      firstChunk: part1,
      reader: createFakeReader([part2, cjkPart1, cjkPart2, part3]),
      upstreamController: new AbortController(),
      clientSignal: new AbortController().signal,
      attemptTrace: [],
      deps,
      recordLog: (entry) => recordedLogs.push(entry),
      releaseSlot: () => {},
      releaseKeySlot: () => {},
      releaseMerchantInFlight: () => {},
      reservationId: '',
    });

    const outChunks: Uint8Array[] = [];
    const outReader = stream.getReader();
    while (true) {
      const { value, done } = await outReader.read();
      if (done) break;
      if (value) outChunks.push(value);
    }
    const fullText = Buffer.concat(outChunks).toString('utf8');
    expect(fullText).toContain('hello:world');
    expect(fullText).toContain('你好世界');
    expect(fullText).not.toContain('\uFFFD');

    expect(recordedLogs).toHaveLength(1);
    expect(recordedLogs[0]!.usage?.inputTokens).toBe(42);
    expect(recordedLogs[0]!.usage?.outputTokens).toBe(18);
  });

  it('P1-1: redacts error logs, dead-letters batch entries, invalidates all caches on COMMIT failure, and flushes high-sensitivity routes', async () => {
    const dir = createTempDir('r1-f1-gc-');
    const dbPath = path.join(dir, 'gc.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const repo = new FlashRepository(db, 'secret');

    const member = repo.createMember({ name: 'gc-member', totalCostLimitCny: 100 });
    const { record: apiKey } = repo.createApiKey({ name: 'gc-key', memberId: member.id });
    const ch = repo.createChannel({
      name: 'gc-ch',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'sk-test',
      upstreamModel: 'gpt-4o-mini',
      protocols: ['openai-chat'],
    });

    // Warm in-memory caches in both FlashDatabase and FlashRepository
    const settingsVerBefore = db.getSettingsVersion();
    const membersVerBefore = db.getMembersVersion();
    db.getSystemSettingsReadonly();
    expect(repo.getApiKeyByIdReadonly(apiKey.id)!.usedRequests).toBe(0);
    expect(repo.getMemberById(member.id)!.usedRequests).toBe(0);

    // Enqueue a request log into active group-commit batch (not yet committed)
    repo.insertRequestLog({
      id: 'req_gc_fail_1',
      apiKeyId: apiKey.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o-mini',
      upstreamModel: 'gpt-4o-mini',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 50,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      requestUnits: 1,
      costCny: 0.25,
      errorSummary: 'upstream leaked Bearer sk-entry-secret-abc',
      attemptTrace: [],
    });

    // Optimistic in-memory cache sees usedRequests === 1 prior to COMMIT
    expect(repo.getApiKeyByIdReadonly(apiKey.id)!.usedRequests).toBe(1);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const origExec = db.raw.exec.bind(db.raw);
    vi.spyOn(db.raw, 'exec').mockImplementation((sql: string) => {
      if (sql.trim().toUpperCase() === 'COMMIT') {
        throw new Error('SQLITE_IOERR failed with Bearer sk-commit-secret-xyz');
      }
      return origExec(sql);
    });

    db.flushGroupCommit();

    // 1. Redacted console.error emitted
    const loggedMsgs = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(loggedMsgs).toContain('WAL group-commit COMMIT failed');
    expect(loggedMsgs).toContain('Bearer [REDACTED]');
    expect(loggedMsgs).not.toContain('sk-commit-secret-xyz');

    // 2. Dead-letter NDJSON captured the rolled-back log with idempotent ID & redacted secrets
    const dlPath = db.getDeadLetterPath();
    expect(fs.existsSync(dlPath)).toBe(true);
    const dlRaw = fs.readFileSync(dlPath, 'utf8').trim();
    expect(dlRaw).not.toContain('sk-entry-secret-abc');
    expect(dlRaw).not.toContain('sk-commit-secret-xyz');
    const dlParsed = JSON.parse(dlRaw) as { entry: { id: string; errorSummary: string } };
    expect(dlParsed.entry.id).toBe('req_gc_fail_1');
    expect(dlParsed.entry.errorSummary).toContain('Bearer [REDACTED]');

    // 3. Both FlashDatabase and FlashRepository caches fully invalidated -> reads match rolled-back SQLite truth
    expect(db.getSettingsVersion()).toBeGreaterThan(settingsVerBefore);
    expect(db.getMembersVersion()).toBeGreaterThan(membersVerBefore);
    expect(repo.getApiKeyByIdReadonly(apiKey.id)!.usedRequests).toBe(0);
    expect(repo.getMemberById(member.id)!.usedRequests).toBe(0);
    const rowInDb = db.raw
      .prepare('SELECT 1 FROM request_logs WHERE id = ?')
      .get('req_gc_fail_1');
    expect(rowInDb).toBeUndefined();

    // 4. High-sensitivity route flushes active group commit before returning 201
    vi.restoreAllMocks();
    const flushSpy = vi.spyOn(db, 'flushGroupCommit');
    const keysApp = new Hono();
    keysApp.route('/api/keys', createKeysRoutes({ db, repo }));
    const res = await keysApp.request('/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'flushed-key', memberId: member.id }),
    });
    expect(res.status).toBe(201);
    expect(flushSpy).toHaveBeenCalled();
  });

  it('P1-4: buildCostQualityStats aggregates strictly from hourly_stats + runtime latency even when request_logs is empty', () => {
    const dir = createTempDir('r1-f1-cq-');
    const db = new FlashDatabase(path.join(dir, 'cq.sqlite'));
    openDbs.push(db);
    const repo = new FlashRepository(db, 'secret');
    const runtime = new RuntimeState(db);

    const chA = repo.createChannel({
      name: 'cq-a',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9999/a',
      apiKey: 'sk-a',
      upstreamModel: 'gpt-4o-mini',
      protocols: ['openai-chat'],
    });
    const chB = repo.createChannel({
      name: 'cq-b',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9999/b',
      apiKey: 'sk-b',
      upstreamModel: 'gpt-4o-mini',
      protocols: ['openai-chat'],
    });

    const now = Date.now();
    const hourStartMs = Math.floor(now / 3_600_000) * 3_600_000;
    const dateKey = getBeijingDateKey(hourStartMs);

    // Ensure request_logs is completely empty
    db.raw.exec('DELETE FROM request_logs');
    const logCount = (db.raw.prepare('SELECT COUNT(*) AS c FROM request_logs').get() as { c: number }).c;
    expect(logCount).toBe(0);

    // Seed only hourly_stats
    const stmt = db.raw.prepare(
      `INSERT INTO hourly_stats
         (hour_start_ms, is_off_peak, date_key, channel_id, api_key_id,
          request_model, upstream_model, requests, success_requests, cost_cny, ttft_sum_ms, ttft_count)
       VALUES (?, 0, ?, ?, '', 'gpt-4o-mini', 'gpt-4o-mini', ?, ?, ?, ?, ?)`,
    );
    stmt.run(hourStartMs, dateKey, chA.id, 20, 19, 0.4, 8000, 20);
    stmt.run(hourStartMs, dateKey, chB.id, 10, 7, 1.5, 12000, 10);

    // Feed live latency window for chA in runtime (should override hourly average)
    runtime.recordChannelLatency(chA.id, 100, now);
    runtime.recordChannelLatency(chA.id, 150, now);
    runtime.recordChannelLatency(chA.id, 300, now);

    const stats = buildCostQualityStats(db, now, { bypassCache: true, runtime });
    expect(stats).toBeDefined();
    const statA = stats!.get(chA.id)!;
    const statB = stats!.get(chB.id)!;

    const liveA = runtime.getChannelRecentLatency(chA.id, undefined, now);
    expect(statA.successRate).toBeCloseTo(0.95, 5);
    expect(statA.avgCost).toBeCloseTo(0.02, 5);
    expect(statA.p50).toBe(liveA.p50Ms);
    expect(statA.p95).toBe(liveA.p95Ms);
    expect(statA.p50).toBe(150);
    expect(statA.p95).toBeLessThan(400);

    expect(statB.successRate).toBeCloseTo(0.7, 5);
    expect(statB.avgCost).toBeCloseTo(0.15, 5);
    expect(statB.p50).toBe(1200);
    expect(statB.p95).toBe(1200);
  });

  it('P2-1: allows "usage":null / "usage": null on zero-JSON.parse fast path while falling back for non-null usage and error', () => {
    expect(
      tryExtractSimpleOpenAiChatSseContent(
        '{"id":"1","choices":[{"delta":{"content":"hi"}}],"usage":null}',
      ),
    ).toBe('hi');
    expect(
      tryExtractSimpleOpenAiChatSseContent(
        '{"id":"1","choices":[{"delta":{"content":"there"}}],"usage": null}',
      ),
    ).toBe('there');
    expect(
      tryExtractSimpleOpenAiChatSseContent(
        '{"id":"1","choices":[{"delta":{"content":"x"}}],"usage":{"prompt_tokens":1,"completion_tokens":2}}',
      ),
    ).toBeNull();
    expect(
      tryExtractSimpleOpenAiChatSseContent(
        '{"error":{"message":"bad"},"choices":[{"delta":{"content":"x"}}]}',
      ),
    ).toBeNull();

    const parseSpy = vi.spyOn(JSON, 'parse');
    const obs = new SseUsageObserver('openai-chat', 'gpt-4o-mini');
    obs.observe(
      'data: {"id":"1","choices":[{"delta":{"content":"hello "}}],"usage":null}\n' +
        'data: {"id":"2","choices":[{"delta":{"content":"world"}}],"usage": null}\n',
    );
    expect(parseSpy).not.toHaveBeenCalled();
    expect(obs.getObservedOutputChars()).toBe(11);

    // Non-null usage falls back to JSON.parse and records tokens
    obs.observe(
      'data: {"id":"3","choices":[{"delta":{}}],"usage":{"prompt_tokens":15,"completion_tokens":7}}\n',
    );
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(obs.usage.inputTokens).toBe(15);
    expect(obs.usage.outputTokens).toBe(7);
  });

  it('P2-2: createNodeReadableChunkReader settles immediately on already-errored/ended/destroyed streams and socket resetAndDestroy falls back to destroy()', async () => {
    // 1. Already-ended stream
    const endedStream = new Readable({ read() {} });
    endedStream.push(null);
    endedStream.resume();
    await new Promise((r) => endedStream.once('end', r));
    const endedReader = createNodeReadableChunkReader(endedStream);
    expect(await endedReader.read()).toEqual({ value: undefined, done: true });

    // 2. Already-destroyed stream
    const destroyedStream = new Readable({ read() {} });
    destroyedStream.destroy();
    const destroyedReader = createNodeReadableChunkReader(destroyedStream);
    expect(await destroyedReader.read()).toEqual({ value: undefined, done: true });

    // 3. Already-errored stream
    const erroredStream = new Readable({ read() {} });
    const boom = new Error('upstream-already-errored');
    erroredStream.on('error', () => {});
    erroredStream.destroy(boom);
    const erroredReader = createNodeReadableChunkReader(erroredStream);
    await expect(erroredReader.read()).rejects.toThrow('upstream-already-errored');

    // 4. resetAndDestroy() throwing falls back to sock.destroy(err)
    const dir = createTempDir('r1-f1-sock-');
    const db = new FlashDatabase(path.join(dir, 'sock.sqlite'));
    openDbs.push(db);
    const repo = new FlashRepository(db, 'secret');
    const runtime = new RuntimeState(db);
    const ch = repo.createChannel({
      name: 'sock-ch',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'sk-test',
      upstreamModel: 'gpt-4o-mini',
      protocols: ['openai-chat'],
    });
    const destroySpy = vi.fn();
    const resetSpy = vi.fn(() => {
      throw new Error('EBADF');
    });
    const stream = createProxySseStream({
      requestId: 'req_sock_fallback',
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o-mini',
      upstreamModel: 'gpt-4o-mini',
      entryChannel: ch,
      channel: ch,
      channelSnapshot: repo.snapshotChannelBilling(ch),
      attempts: 1,
      stickyHit: false,
      ttftMs: 5,
      firstChunkLatencyMs: 5,
      fingerprint: '',
      shouldWriteSticky: false,
      stickyTtlSeconds: 0,
      exposeInternalDetails: false,
      settings: db.getSystemSettings(),
      streamTimeoutMs: 5000,
      writeTimeoutMs: 40,
      platformInputTokens: 5,
      maxCompletionTokens: null,
      verificationSettings: db.getSystemSettings().verification,
      firstChunk: Buffer.from('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'),
      reader: {
        read: () => new Promise(() => {}),
        cancel: async () => {},
      },
      upstreamController: new AbortController(),
      clientSignal: new AbortController().signal,
      attemptTrace: [],
      deps: { config: makeTestConfig(dir), db, repo, runtime } as unknown as ProxyDeps,
      recordLog: () => {},
      releaseSlot: () => {},
      releaseKeySlot: () => {},
      releaseMerchantInFlight: () => {},
      reservationId: '',
      outgoing: {
        destroyed: false,
        socket: {
          destroyed: false,
          resetAndDestroy: resetSpy,
          destroy: destroySpy,
        },
      },
    });
    expect(stream).toBeDefined();
    await new Promise((r) => setTimeout(r, 120));
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it('P2-3 & metrics: hourly_stats fallback filters by api_key_id, complaints checks alreadyRefunded before balance updates, and /metrics exposes process RSS', async () => {
    const dir = createTempDir('r1-f1-p23-');
    const db = new FlashDatabase(path.join(dir, 'p23.sqlite'));
    openDbs.push(db);
    const repo = new FlashRepository(db, 'secret');
    const identity = new IdentityRepository(db);
    const ledgerRepo = new LedgerRepository(db);
    const runtime = new RuntimeState(db);

    // 1. hourly_stats fallback strictly filters by api_key_id
    const now = Date.now();
    const hourStartMs = Math.floor(now / 3_600_000) * 3_600_000;
    const isOffPeak = isBeijingOffPeak(now) ? 1 : 0;
    const dateKey = getBeijingDateKey(hourStartMs);

    const insertHourly = db.raw.prepare(
      `INSERT INTO hourly_stats
         (hour_start_ms, is_off_peak, date_key, channel_id, api_key_id,
          request_model, upstream_model, requests, success_requests, cost_cny)
       VALUES (?, ?, ?, 'ch_shared', ?, 'gpt-4o-mini', 'gpt-4o-mini', 5, 5, ?)`,
    );
    insertHourly.run(hourStartMs, isOffPeak, dateKey, 'key_A', 1.0);
    insertHourly.run(hourStartMs, isOffPeak, dateKey, 'key_B', 5.0);

    const revRes = reverseHourlyStatsRefund(db.raw, {
      requestId: 'req_pruned_missing',
      refundCny: 0.4,
      fallbackCreatedAt: now,
      fallbackChannelId: 'ch_shared',
      fallbackApiKeyId: 'key_A',
      fallbackRequestModel: 'gpt-4o-mini',
    });
    expect(revRes.reversed).toBe(true);
    const costA = (
      db.raw
        .prepare("SELECT cost_cny FROM hourly_stats WHERE channel_id = 'ch_shared' AND api_key_id = 'key_A'")
        .get() as { cost_cny: number }
    ).cost_cny;
    const costB = (
      db.raw
        .prepare("SELECT cost_cny FROM hourly_stats WHERE channel_id = 'ch_shared' AND api_key_id = 'key_B'")
        .get() as { cost_cny: number }
    ).cost_cny;
    expect(costA).toBeCloseTo(0.6, 5);
    expect(costB).toBeCloseTo(5.0, 5);

    // 2. complaints POST /:id/resolve checks alreadyRefunded BEFORE mutating wallet/key/merchant balances
    const buyerWallet = repo.createMember({ name: 'buyer-w', totalCostLimitCny: 50 });
    const buyerUser = await identity.createUser({
      username: 'buyer_p23',
      password: 'Password123!',
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const { record: buyerKey } = repo.createApiKey({
      name: 'buyer-key',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
    });
    const ch = repo.createChannel({
      name: 'cmp-ch',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'sk-test',
      upstreamModel: 'gpt-4o-mini',
      protocols: ['openai-chat'],
    });
    repo.insertRequestLog({
      id: 'req_cmp_idem',
      apiKeyId: buyerKey.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o-mini',
      upstreamModel: 'gpt-4o-mini',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 10,
      requestUnits: 1,
      costCny: 1.0,
      errorSummary: '',
      attemptTrace: [],
    });
    db.flushGroupCommit();

    // Simulate an already-recorded complaint_refund ledger entry for this request
    ledgerRepo.insertEntries(
      [
        {
          createdAt: now,
          requestId: 'req_cmp_idem',
          accountType: 'wallet',
          accountId: buyerWallet.id,
          kind: 'complaint_refund',
          amountCny: 1.0,
          merchantId: null,
          hop: 0,
          note: 'pre-existing refund',
        },
        {
          createdAt: now,
          requestId: 'req_cmp_idem',
          accountType: 'platform',
          accountId: 'platform',
          kind: 'complaint_commission_reversal',
          amountCny: -1.0,
          merchantId: PLATFORM_MERCHANT_ID,
          hop: 0,
          note: 'pre-existing reversal',
        },
      ],
      { now },
    );

    const earnedBefore = (
      db.raw.prepare('SELECT earned_cny FROM members WHERE id = ?').get(buyerWallet.id) as {
        earned_cny: number;
      }
    ).earned_cny;
    const keyUsedBefore = (
      db.raw.prepare('SELECT used_cost_cny FROM api_keys WHERE id = ?').get(buyerKey.id) as {
        used_cost_cny: number;
      }
    ).used_cost_cny;

    db.raw
      .prepare(
        `INSERT INTO complaints (
          id, created_at, request_id, complainant_user_id, complainant_wallet_id,
          merchant_id, channel_id, reason_code, user_evidence, request_snapshot_json,
          followup_probe_id, status, resolved_by_user_id, resolved_at,
          resolution_note, refund_cny, compensation_cny
        ) VALUES ('cmp_idem_1', ?, 'req_cmp_idem', ?, ?, ?, ?, 'quality_issue', 'test', '{}', NULL, 'open', NULL, NULL, '', 0, 0)`,
      )
      .run(now, buyerUser.id, buyerWallet.id, PLATFORM_MERCHANT_ID, ch.id);

    const cmpApp = new Hono();
    cmpApp.use('*', async (c, next) => {
      c.set('user' as never, { id: 'op_1', username: 'admin', role: 'operator' } as never);
      await next();
    });
    cmpApp.route(
      '/api/complaints',
      createComplaintsRoutes({
        db,
        repo,
        identity,
        mysteryShopper: new MysteryShopperEngine(db, repo, runtime),
      }),
    );

    const resolveRes = await cmpApp.request('/api/complaints/cmp_idem_1/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'upheld_refund_1x', resolutionNote: 'idempotency check' }),
    });
    expect(resolveRes.status).toBe(200);

    const earnedAfter = (
      db.raw.prepare('SELECT earned_cny FROM members WHERE id = ?').get(buyerWallet.id) as {
        earned_cny: number;
      }
    ).earned_cny;
    const keyUsedAfter = (
      db.raw.prepare('SELECT used_cost_cny FROM api_keys WHERE id = ?').get(buyerKey.id) as {
        used_cost_cny: number;
      }
    ).used_cost_cny;
    expect(earnedAfter).toBe(earnedBefore);
    expect(keyUsedAfter).toBe(keyUsedBefore);

    // 3. /metrics exposes flash_studio_process_rss_bytes gauge
    const promText = renderPrometheusMetrics({
      db,
      repo,
      runtime,
      config: makeTestConfig(dir),
    });
    expect(promText).toMatch(/flash_studio_process_rss_bytes \d+/);
    expect(promText).toContain('flash_studio_ledger_zero_sum_ok 1');
    expect(promText).toContain('flash_studio_dead_letter_queue_size 0');
  });
});
