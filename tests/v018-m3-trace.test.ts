import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  recordSpanDuration,
  renderOtelMetrics,
  resetTraceMetrics,
} from '../server/core/trace.js';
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
import { FlashDatabase } from '../server/db/sqlite.js';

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

const OTEL_TOKEN = 'test-otel-token';

function setupApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v018-m3-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'm3.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    modelPricing: [
      ...MAINSTREAM_RELAY_PRICING_PRESETS,
      ...DEFAULT_MODEL_PRICING,
    ],
    observability: { metricsEnabled: true, metricsBearerToken: OTEL_TOKEN },
  });

  const config = loadConfig({
    dataDir: dir,
    dbPath,
    secret: '{{SECRET_ve8cxufi}}',
    envAdminPassword: '{{SECRET_yaxgfgii}}',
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
  return { db, repo, app };
}

// First upstream call fails 500, every later call succeeds 200.
function startFlakyMock() {
  let calls = 0;
  return startMockServer((_req, res) => {
    calls += 1;
    if (calls === 1) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom', type: 'upstream_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-trace',
        object: 'chat.completion',
        created: 1,
        model: 'trace-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
      }),
    );
  });
}

function seedTwoChannels(repo: FlashRepository, baseUrl: string) {
  const common = {
    providerPreset: 'siliconflow',
    baseUrl: `${baseUrl}/v1`,
    apiKey: 'sk-trace',
    upstreamModel: 'trace-model',
    modelPatterns: ['trace-model'],
    protocols: ['openai-chat'],
    tier: 1,
  } as const;
  repo.createChannel({ name: 'Trace Node A', ...common });
  repo.createChannel({ name: 'Trace Node B', ...common });
}

function latestTraceEnvelope(db: FlashDatabase): {
  trace_id: string;
  spans: Array<{ name: string; startMs: number; endMs: number }>;
  outcome: string;
  attempts: number;
} {
  const row = db.raw
    .prepare(
      'SELECT attempt_trace_json, outcome, attempts FROM request_logs ORDER BY rowid DESC LIMIT 1',
    )
    .get() as { attempt_trace_json: string; outcome: string; attempts: number };
  const parsed = JSON.parse(row.attempt_trace_json) as Array<{
    trace_id: string;
    spans: Array<{ name: string; startMs: number; endMs: number }>;
  }>;
  return { ...parsed[0]!, outcome: row.outcome, attempts: row.attempts };
}

describe('v0.18.0 M3: OTel trace across authenticate/route/attempt/settle', () => {
  it('fallback keeps one trace_id and spans cover authenticate/route/attempt-0/attempt-1/settle', async () => {
    resetTraceMetrics();
    const { db, repo, app } = setupApp();
    const upstream = await startFlakyMock();
    seedTwoChannels(repo, upstream.baseUrl);
    const { plaintextKey } = repo.createApiKey({ name: 'Trace Key' });

    const res = await app.request('http://localhost:3456/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'trace-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(200);

    const headerTraceId = res.headers.get('x-trace-id') ?? '';
    expect(headerTraceId).toMatch(/^[0-9a-f]{32}$/);

    const log = latestTraceEnvelope(db);
    expect(log.attempts).toBe(2);
    expect(log.outcome).toBe('failover_success');
    expect(log.trace_id).toBe(headerTraceId);
    const names = log.spans.map((s) => s.name);
    for (const required of [
      'authenticate',
      'route',
      'attempt-0',
      'attempt-1',
      'settle',
    ]) {
      expect(names).toContain(required);
    }
    for (const span of log.spans) {
      expect(span.endMs).toBeGreaterThanOrEqual(span.startMs);
    }
    assertLedgerZeroSum(db);
  });

  it('propagates W3C traceparent so upstream trace matches downstream', async () => {
    resetTraceMetrics();
    const { db, repo, app } = setupApp();
    const upstream = await startFlakyMock();
    seedTwoChannels(repo, upstream.baseUrl);
    const { plaintextKey } = repo.createApiKey({ name: 'Trace Key 2' });

    const propagated = '0123456789abcdef0123456789abcdef';
    const res = await app.request('http://localhost:3456/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
        traceparent: `00-${propagated}-abcdef0123456789-01`,
      },
      body: JSON.stringify({
        model: 'trace-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-trace-id')).toBe(propagated);
    expect(latestTraceEnvelope(db).trace_id).toBe(propagated);
    assertLedgerZeroSum(db);
  });

  it('Prometheus histogram buckets are cumulative, monotonic and capped by +Inf', () => {
    resetTraceMetrics();
    recordSpanDuration('unit-span', 3);
    recordSpanDuration('unit-span', 42);
    recordSpanDuration('unit-span', 7500);
    const text = renderOtelMetrics();
    const bucketValue = (le: string): number => {
      const line = text
        .split('\n')
        .find(
          (l) =>
            l.includes('flash_studio_trace_span_duration_ms_bucket') &&
            l.includes('span="unit-span"') &&
            l.includes(`le="${le}"`),
        );
      return line ? Number(line.trim().split(' ').pop()) : Number.NaN;
    };
    const bounds = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
    let previous = 0;
    for (const bound of bounds) {
      const value = bucketValue(String(bound));
      expect(Number.isFinite(value)).toBe(true);
      // A single 3ms span must not increment every bucket eleven times.
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
    const inf = bucketValue('+Inf');
    expect(inf).toBe(3);
    expect(bucketValue('5')).toBe(1);
    expect(bucketValue('50')).toBe(2);
    expect(bucketValue('10000')).toBeLessThanOrEqual(inf);
  });

  it('GET /metrics/otel requires auth and exposes span counters without touching /metrics', async () => {
    const { app } = setupApp();

    const anon = await app.request('http://localhost:3456/metrics/otel');
    expect(anon.status).toBe(401);

    const authed = await app.request('http://localhost:3456/metrics/otel', {
      headers: { authorization: `Bearer ${OTEL_TOKEN}` },
    });
    expect(authed.status).toBe(200);
    const text = await authed.text();
    expect(text).toContain('flash_studio_trace_spans_total');
    expect(text).toContain('span_duration_ms');
  });
});
