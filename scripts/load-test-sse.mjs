#!/usr/bin/env node
/**
 * Flash Studio 500-Concurrency SSE Soak & Backpressure Load Test Suite (Milestone 2C).
 * Pure Node.js 22+ built-in modules (zero external npm dependencies).
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import tls from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_OPTIONS = Object.freeze({
  concurrency: 500, durationSec: 30, slowClients: 20, sseWriteTimeoutMs: 4000,
  targetUrl: '', apiKey: '', metricsToken: '', model: 'deepseek-chat',
  upstreamTtftMs: 50, upstreamChunks: 20, upstreamChunkIntervalMs: 100, upstreamServers: 0,
  warmupSec: -1, reportJson: '', reportMd: '',
  maxOverheadP99Ms: 15, maxEventLoopP99Ms: 25, maxRssMb: 512, maxRssSlopeMbPerMin: 15,
  gatewayEntry: '', quiet: false,
});

const NUM_SPECS = [
  ['concurrency', 'concurrency', 'int', 1, 10_000],
  ['duration', 'durationSec', 'int', 1, 86_400],
  ['warmup', 'warmupSec', 'int', 0, 300],
  ['slow-clients', 'slowClients', 'int', 0, 2_000],
  ['sse-write-timeout-ms', 'sseWriteTimeoutMs', 'int', 200, 600_000],
  ['upstream-ttft-ms', 'upstreamTtftMs', 'int', 0, 30_000],
  ['upstream-chunks', 'upstreamChunks', 'int', 1, 500],
  ['upstream-chunk-interval-ms', 'upstreamChunkIntervalMs', 'int', 0, 10_000],
  ['upstream-servers', 'upstreamServers', 'int', 1, 16],
  ['max-overhead-p99-ms', 'maxOverheadP99Ms', 'float', 0.1, 60_000],
  ['max-event-loop-p99-ms', 'maxEventLoopP99Ms', 'float', 0.1, 60_000],
  ['max-rss-mb', 'maxRssMb', 'float', 32, 65_536],
  ['max-rss-slope-mb-per-min', 'maxRssSlopeMbPerMin', 'float', 0.1, 10_000],
];

export function printUsage() {
  console.log(
    [
      'Usage: node scripts/load-test-sse.mjs [options]',
      '  --concurrency <n>                Normal concurrent SSE workers (default: 500)',
      '  --duration <sec>                 Measured window seconds (default: 30; 1800 for 30m soak)',
      '  --warmup <sec>                   Warmup seconds before measuring (default: auto)',
      '  --slow-clients <n>               TCP Zero-Window paused slow clients (default: 20)',
      '  --sse-write-timeout-ms <ms>      Slow-write timeout forwarded to gateway (default: 4000)',
      '  --target-url <url>               External gateway base URL (omit for self-hosted mode)',
      '  --api-key <key>                  Client API key when using --target-url',
      '  --metrics-token <token>          Optional Bearer token for /metrics',
      '  --model <id>                     Model ID (default: deepseek-chat)',
      '  --upstream-ttft-ms <ms>          Mock upstream TTFT delay ms (default: 50)',
      '  --upstream-chunks <n>            Mock upstream SSE chunks/req (default: 20)',
      '  --upstream-chunk-interval-ms <n> Mock upstream chunk interval ms (default: 100)',
      '  --upstream-servers <n>           Mock upstream listener count (default: auto)',
      '  --gateway-entry <path>           Custom gateway entry (default: dist/server/index.js)',
      '  --report-json <path>             Write structured JSON report',
      '  --report-md <path>               Write Markdown acceptance report',
      '  --max-overhead-p99-ms <ms>       Gate 1: gateway overhead P99 ms (default: 15)',
      '  --max-event-loop-p99-ms <ms>     Gate 2: Event Loop Lag P99 ms (default: 25)',
      '  --max-rss-mb <mb>                Gate 3: gateway peak RSS MB (default: 512)',
      '  --max-rss-slope-mb-per-min <mb>  Gate 3: max steady-state RSS slope >=60s (default: 15)',
      '  --quiet                          Suppress progress logs',
      '  -h, --help                       Show help',
    ].join('\n'),
  );
}

export function resolveRampAndWarmup(opts) {
  const rampMs =
    opts.concurrency <= 1
      ? 0
      : Math.min(2500, Math.max(150, Math.ceil(opts.concurrency / 80) * 350));
  const warmupSec =
    opts.warmupSec >= 0 ? opts.warmupSec : opts.durationSec >= 10 ? Math.max(2, Math.ceil(rampMs / 1000)) : 0;
  return { rampMs, warmupSec };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const optDefs = {
    'target-url': { type: 'string' }, 'api-key': { type: 'string' }, 'metrics-token': { type: 'string' },
    model: { type: 'string' }, 'gateway-entry': { type: 'string' }, 'report-json': { type: 'string' },
    'report-md': { type: 'string' }, quiet: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false },
  };
  for (const [flag] of NUM_SPECS) optDefs[flag] = { type: 'string' };

  const { values } = parseArgs({ args: argv, strict: true, options: optDefs });
  if (values.help) return { help: true, options: { ...DEFAULT_OPTIONS } };

  const opts = {
    ...DEFAULT_OPTIONS,
    targetUrl: values['target-url']?.trim().replace(/\/+$/, '') ?? '',
    apiKey: values['api-key']?.trim() ?? '', metricsToken: values['metrics-token']?.trim() ?? '',
    model: values.model?.trim() || DEFAULT_OPTIONS.model, gatewayEntry: values['gateway-entry']?.trim() ?? '',
    reportJson: values['report-json']?.trim() ?? '', reportMd: values['report-md']?.trim() ?? '', quiet: Boolean(values.quiet),
  };

  for (const [flag, key, kind, min, max] of NUM_SPECS) {
    if (values[flag] === undefined) continue;
    const n = Number(values[flag]);
    if (!(kind === 'int' ? Number.isInteger(n) : Number.isFinite(n)) || n < min || n > max) {
      throw new Error(`Invalid --${flag}: expected ${kind} in [${min}, ${max}], got "${values[flag]}"`);
    }
    opts[key] = n;
  }

  opts.warmupSec = resolveRampAndWarmup(opts).warmupSec;
  if (opts.targetUrl) {
    let parsed;
    try { parsed = new URL(opts.targetUrl); } catch { throw new Error(`Invalid --target-url: "${opts.targetUrl}"`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`--target-url must use http:// or https://, got "${opts.targetUrl}"`);
    if (!opts.apiKey) throw new Error('--api-key is required when using --target-url');
  }
  return { help: false, options: opts };
}

export const round2 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null);

export function computePercentiles(rawValues) {
  if (!rawValues || rawValues.length === 0) return { p50: null, p95: null, p99: null };
  const sorted = Float64Array.from(rawValues).sort();
  const pick = (q) => round2(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))]);
  return { p50: pick(0.5), p95: pick(0.95), p99: pick(0.99) };
}

export class ReservoirSampler {
  constructor(capacity = 200_000) {
    this.capacity = capacity; this.values = []; this.count = 0; this.sum = 0; this.min = Infinity; this.max = -Infinity;
  }
  add(val) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return;
    this.count += 1; this.sum += val;
    if (val < this.min) this.min = val;
    if (val > this.max) this.max = val;
    if (this.values.length < this.capacity) this.values.push(val);
    else { const idx = Math.floor(Math.random() * this.count); if (idx < this.capacity) this.values[idx] = val; }
  }
  summary() {
    if (this.count === 0) return { count: 0, minMs: null, avgMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
    const pct = computePercentiles(this.values);
    return { count: this.count, minMs: round2(this.min), avgMs: round2(this.sum / this.count), p50Ms: pct.p50, p95Ms: pct.p95, p99Ms: pct.p99, maxMs: round2(this.max) };
  }
}

export function computeRssSlopeMbPerMin(samples) {
  if (!samples || samples.length < 2) return 0;
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  for (const s of samples) { const x = s.tSec / 60; sx += x; sy += s.rssMb; sxy += x * s.rssMb; sxx += x * x; }
  const denom = samples.length * sxx - sx * sx;
  return Math.abs(denom) < 1e-9 ? 0 : (round2((samples.length * sxy - sx * sy) / denom) ?? 0);
}

export function parsePrometheusMetrics(text) {
  const out = {
    channelActiveConcurrencyTotal: 0, channelActiveCountSeen: false, activeRequestsGauge: null,
    eventLoopLagP99Ms: null, eventLoopLagP95Ms: null, eventLoopLagP50Ms: null, rssMb: null,
    ledgerZeroSumOk: null, deadLetterQueueSize: null, reconciliationOk: null, reconciliationLastRunSec: null,
  };
  if (!text || typeof text !== 'string') return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/.exec(line);
    if (!m) continue;
    const [, name, labels = '', numStr] = m;
    const val = Number(numStr);
    if (!Number.isFinite(val)) continue;
    if (name === 'flash_studio_channel_active_concurrency') {
      out.channelActiveCountSeen = true;
      out.channelActiveConcurrencyTotal += val;
    } else if (/^flash_studio_(?:active_requests|in_flight_requests|sse_active_streams)$/.test(name)) {
      out.activeRequestsGauge = Math.max(out.activeRequestsGauge ?? 0, val);
    } else if (/^(?:flash_studio_event_loop_(?:lag|delay)|nodejs_eventloop_lag)_p99_ms$/.test(name)) {
      out.eventLoopLagP99Ms = round2(val);
    } else if (/^flash_studio_event_loop_(?:lag|delay)_p95_ms$/.test(name)) {
      out.eventLoopLagP95Ms = round2(val);
    } else if (/^flash_studio_event_loop_(?:lag|delay)_p50_ms$/.test(name)) {
      out.eventLoopLagP50Ms = round2(val);
    } else if (/^(?:nodejs_eventloop_lag|flash_studio_event_loop_(?:lag|delay))_p99_seconds$/.test(name)) {
      out.eventLoopLagP99Ms = round2(val * 1000);
    } else if (/^flash_studio_event_loop_(?:lag|delay)_ms$/.test(name)) {
      if (/(?:quantile="0\.99"|stat="p99")/.test(labels)) out.eventLoopLagP99Ms = round2(val);
      else if (/(?:quantile="0\.95"|stat="p95")/.test(labels)) out.eventLoopLagP95Ms = round2(val);
      else if (/(?:quantile="0\.50?"|stat="p50")/.test(labels)) out.eventLoopLagP50Ms = round2(val);
    } else if (/^(?:flash_studio_event_loop_lag|nodejs_eventloop_lag)_seconds$/.test(name) && /(?:quantile="0\.99"|stat="p99")/.test(labels)) {
      out.eventLoopLagP99Ms = round2(val * 1000);
    } else if (name === 'process_resident_memory_bytes' || name === 'flash_studio_process_rss_bytes') {
      out.rssMb = round2(val / (1024 * 1024));
    } else if (name === 'flash_studio_process_rss_mb') {
      out.rssMb = round2(val);
    } else if (name === 'flash_studio_ledger_zero_sum_ok') { out.ledgerZeroSumOk = val;
    } else if (name === 'flash_studio_dead_letter_queue_size') { out.deadLetterQueueSize = val;
    } else if (name === 'flash_studio_reconciliation_ok') { out.reconciliationOk = val;
    } else if (name === 'flash_studio_reconciliation_last_run_seconds') { out.reconciliationLastRunSec = val; }
  }
  return out;
}

const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

async function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const port = srv.address()?.port ?? 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/**
 * Multi-port local Mock Upstream SSE server pool.
 * Uses W3C SSE comment frames (`: pad...`) for slow-client TCP Zero-Window buffer saturation
 * so backpressure is tested cleanly without artificially triggering BPE tokenization storms.
 */
export async function createMockUpstreamPool(config) {
  const { serverCount, upstreamTtftMs, upstreamChunks, upstreamChunkIntervalMs, slowStreamMaxMs } = config;
  const modelId = config.model || 'deepseek-chat';

  const normalChunkBuffers = Array.from({ length: upstreamChunks }, (_, i) =>
    Buffer.from(
      `data: ${JSON.stringify({
        id: `chatcmpl-lt-${i}`,
        object: 'chat.completion.chunk',
        created: 1733600000,
        model: modelId,
        choices: [{ index: 0, delta: i === 0 ? { role: 'assistant', content: 'hello world ' } : { content: 'token chunk ' }, finish_reason: null }],
      })}\n\n`,
      'utf8',
    ),
  );

  const approxTokens = Math.max(4, upstreamChunks * 2);
  const normalFinalBuffer = Buffer.from(
    `data: ${JSON.stringify({
      id: 'chatcmpl-lt-final',
      object: 'chat.completion.chunk',
      created: 1733600000,
      model: modelId,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 16, completion_tokens: approxTokens, total_tokens: 16 + approxTokens },
    })}\n\ndata: [DONE]\n\n`,
    'utf8',
  );

  // Valid W3C SSE comment frame (24KB) fills kernel TCP buffers into Zero-Window smoothly without fake text tokens
  const slowPadFrame = Buffer.from(`: ${'p'.repeat(24 * 1024)}\n\n`, 'utf8');

  const upstreamTtftMap = new Map();
  const slowUpstreamStats = new Map();
  const servers = [];
  const baseUrls = [];
  let totalNormalRequests = 0;
  let totalSlowRequests = 0;
  let closed = false;

  const recordTtft = (tag, ms) => {
    if (!tag) return;
    if (upstreamTtftMap.size >= 20_000) upstreamTtftMap.delete(upstreamTtftMap.keys().next().value);
    upstreamTtftMap.set(tag, ms);
  };

  const handleRequest = (req, res) => {
    const reqUrl = req.url || '/';
    if (req.method === 'GET' && (reqUrl.startsWith('/v1/models') || reqUrl === '/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model' }] }));
      return;
    }
    if (req.method === 'GET' && reqUrl.startsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.method !== 'POST' || (!reqUrl.startsWith('/v1/chat/completions') && !reqUrl.startsWith('/chat/completions'))) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not_found"}');
      return;
    }

    const receivedAt = performance.now();
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const slowMatch = /\[LOADTEST_SLOW_CLIENT:([^\]]+)\]/.exec(bodyStr);

      if (slowMatch) {
        totalSlowRequests += 1;
        const info = { tag: slowMatch[1], backpressureHit: false, chunksWritten: 0, abortedByGateway: false };
        slowUpstreamStats.set(info.tag, info);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });

        let stopped = false;
        let timer = null;
        let imm = null;
        const deadline = Date.now() + slowStreamMaxMs;
        const stop = (aborted) => {
          if (stopped) return;
          stopped = true;
          if (timer) clearTimeout(timer);
          if (imm) clearImmediate(imm);
          if (aborted) info.abortedByGateway = true;
        };
        res.on('close', () => { if (!res.writableEnded) stop(true); });
        res.on('error', () => stop(true));

        const pump = () => {
          imm = null;
          if (stopped || closed || res.destroyed || res.writableEnded) return stop(true);
          if (Date.now() >= deadline) {
            stop(false);
            try { res.end(normalFinalBuffer); } catch {}
            return;
          }
          const ok = res.write(slowPadFrame);
          info.chunksWritten += 1;
          if (!ok) {
            info.backpressureHit = true;
            res.once('drain', () => { if (!stopped) { timer = setTimeout(pump, 10); timer.unref?.(); } });
          } else {
            imm = setImmediate(pump);
          }
        };
        res.write(normalChunkBuffers[0]);
        info.chunksWritten += 1;
        timer = setTimeout(pump, 10);
        timer.unref?.();
        return;
      }

      totalNormalRequests += 1;
      const reqTag = /\[LT:([^\]]+)\]/.exec(bodyStr)?.[1] ?? null;
      let aborted = false;
      let timer = null;
      const onClose = () => { if (!res.writableEnded) { aborted = true; if (timer) clearTimeout(timer); } };
      res.on('close', onClose);
      res.on('error', onClose);

      const startStream = () => {
        if (aborted || closed || res.destroyed) return;
        recordTtft(reqTag, Math.max(0, performance.now() - receivedAt));
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
        let idx = 0;
        const next = () => {
          if (aborted || closed || res.destroyed) return;
          res.write(normalChunkBuffers[idx++]);
          if (idx < normalChunkBuffers.length) {
            if (upstreamChunkIntervalMs > 0) { timer = setTimeout(next, upstreamChunkIntervalMs); timer.unref?.(); }
            else setImmediate(next);
          } else {
            res.end(normalFinalBuffer);
          }
        };
        next();
      };
      if (upstreamTtftMs > 0) { timer = setTimeout(startStream, upstreamTtftMs); timer.unref?.(); }
      else startStream();
    });
  };

  for (let i = 0; i < serverCount; i += 1) {
    const srv = http.createServer(handleRequest);
    srv.keepAliveTimeout = 65_000;
    srv.headersTimeout = 66_000;
    srv.requestTimeout = 0;
    srv.maxRequestsPerSocket = 0;
    await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
    servers.push(srv);
    baseUrls.push(`http://127.0.0.1:${srv.address().port}/v1`);
  }

  return {
    baseUrls,
    consumeUpstreamTtft(tag) {
      if (!tag) return null;
      const v = upstreamTtftMap.get(tag);
      if (v !== undefined) { upstreamTtftMap.delete(tag); return v; }
      return null;
    },
    getSlowUpstreamStats: () => Array.from(slowUpstreamStats.values()),
    getCounts: () => ({ totalNormalRequests, totalSlowRequests }),
    async close() {
      closed = true;
      await Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); })));
    },
  };
}

/**
 * Runs the Mock Upstream SSE server pool on an isolated worker thread so upstream
 * socket I/O does not contend with the 500 client workers on the same JS event loop.
 */
async function createIsolatedMockUpstreamPool(config) {
  const upstreamTtftMap = new Map();
  let latestSlowStats = [];
  let latestCounts = { totalNormalRequests: 0, totalSlowRequests: 0 };

  const workerCode = `
    const http = require('node:http');
    const { performance } = require('node:perf_hooks');
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {

    const { serverCount, model: modelId, upstreamTtftMs, upstreamChunks, upstreamChunkIntervalMs, slowStreamMaxMs } = workerData;
    const normalChunkBuffers = Array.from({ length: upstreamChunks }, (_, i) =>
      Buffer.from(
        'data: ' + JSON.stringify({
          id: 'chatcmpl-lt-' + i,
          object: 'chat.completion.chunk',
          created: 1733600000,
          model: modelId,
          choices: [{ index: 0, delta: i === 0 ? { role: 'assistant', content: 'hello world ' } : { content: 'token chunk ' }, finish_reason: null }],
        }) + '\\n\\n',
        'utf8',
      ),
    );
    const approxTokens = Math.max(4, upstreamChunks * 2);
    const normalFinalBuffer = Buffer.from(
      'data: ' + JSON.stringify({
        id: 'chatcmpl-lt-final',
        object: 'chat.completion.chunk',
        created: 1733600000,
        model: modelId,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 16, completion_tokens: approxTokens, total_tokens: 16 + approxTokens },
      }) + '\\n\\ndata: [DONE]\\n\\n',
      'utf8',
    );
    const slowPadFrame = Buffer.from(': ' + 'p'.repeat(24 * 1024) + '\\n\\n', 'utf8');
    const slowUpstreamStats = new Map();
    const servers = [];
    const baseUrls = [];
    let totalNormalRequests = 0;
    let totalSlowRequests = 0;
    let closed = false;
    let ttftBatch = [];
    const flushBatch = () => {
      if (ttftBatch.length === 0) return;
      parentPort.postMessage({ type: 'ttft_batch', items: ttftBatch });
      ttftBatch = [];
    };
    const batchTimer = setInterval(flushBatch, 50);
    batchTimer.unref?.();

    const handleRequest = (req, res) => {
      const reqUrl = req.url || '/';
      if (req.method === 'GET' && (reqUrl.startsWith('/v1/models') || reqUrl === '/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model' }] }));
        return;
      }
      if (req.method === 'GET' && reqUrl.startsWith('/health')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"ok"}');
        return;
      }
      if (req.method !== 'POST' || (!reqUrl.startsWith('/v1/chat/completions') && !reqUrl.startsWith('/chat/completions'))) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not_found"}');
        return;
      }
      const receivedAt = performance.now();
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        const slowMatch = /\\[LOADTEST_SLOW_CLIENT:([^\\]]+)\\]/.exec(bodyStr);
        if (slowMatch) {
          totalSlowRequests += 1;
          const info = { tag: slowMatch[1], backpressureHit: false, chunksWritten: 0, abortedByGateway: false };
          slowUpstreamStats.set(info.tag, info);
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
          let stopped = false, timer = null, imm = null;
          const deadline = Date.now() + slowStreamMaxMs;
          const stop = (aborted) => {
            if (stopped) return;
            stopped = true;
            if (timer) clearTimeout(timer);
            if (imm) clearImmediate(imm);
            if (aborted) info.abortedByGateway = true;
            parentPort.postMessage({ type: 'slow_stats', stats: Array.from(slowUpstreamStats.values()) });
          };
          res.on('close', () => { if (!res.writableEnded) stop(true); });
          res.on('error', () => stop(true));
          const pump = () => {
            imm = null;
            if (stopped || closed || res.destroyed || res.writableEnded) return stop(true);
            if (Date.now() >= deadline) { stop(false); try { res.end(normalFinalBuffer); } catch {} return; }
            const ok = res.write(slowPadFrame);
            info.chunksWritten += 1;
            if (!ok) {
              if (!info.backpressureHit) {
                info.backpressureHit = true;
                parentPort.postMessage({ type: 'slow_stats', stats: Array.from(slowUpstreamStats.values()) });
              }
              res.once('drain', () => { if (!stopped) { timer = setTimeout(pump, 10); timer.unref?.(); } });
            } else {
              imm = setImmediate(pump);
            }
          };
          res.write(normalChunkBuffers[0]);
          info.chunksWritten += 1;
          timer = setTimeout(pump, 10);
          timer.unref?.();
          return;
        }

        totalNormalRequests += 1;
        const reqTag = /\\[LT:([^\\]]+)\\]/.exec(bodyStr)?.[1] ?? null;
        let aborted = false, timer = null;
        const onClose = () => { if (!res.writableEnded) { aborted = true; if (timer) clearTimeout(timer); } };
        res.on('close', onClose);
        res.on('error', onClose);
        const startStream = () => {
          if (aborted || closed || res.destroyed) return;
          if (reqTag) ttftBatch.push([reqTag, Math.max(0, performance.now() - receivedAt)]);
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
          let idx = 0;
          const next = () => {
            if (aborted || closed || res.destroyed) return;
            res.write(normalChunkBuffers[idx++]);
            if (idx < normalChunkBuffers.length) {
              if (upstreamChunkIntervalMs > 0) { timer = setTimeout(next, upstreamChunkIntervalMs); timer.unref?.(); }
              else setImmediate(next);
            } else {
              res.end(normalFinalBuffer);
            }
          };
          next();
        };
        if (upstreamTtftMs > 0) { timer = setTimeout(startStream, upstreamTtftMs); timer.unref?.(); }
        else startStream();
      });
    };

    for (let i = 0; i < serverCount; i += 1) {
      const srv = http.createServer(handleRequest);
      srv.keepAliveTimeout = 65_000;
      srv.headersTimeout = 66_000;
      srv.requestTimeout = 0;
      srv.maxRequestsPerSocket = 0;
      await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
      servers.push(srv);
      baseUrls.push('http://127.0.0.1:' + srv.address().port + '/v1');
    }
    parentPort.postMessage({ type: 'ready', baseUrls });
    parentPort.on('message', async (m) => {
      if (m?.type === 'snapshot') {
        flushBatch();
        parentPort.postMessage({ type: 'snapshot_ack', stats: Array.from(slowUpstreamStats.values()), counts: { totalNormalRequests, totalSlowRequests } });
      } else if (m?.type === 'close') {
        closed = true;
        clearInterval(batchTimer);
        await Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); })));
        parentPort.postMessage({ type: 'closed' });
      }
    });
    })();
  `;

  const worker = new Worker(workerCode, { eval: true, workerData: config });
  const baseUrls = await new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.on('message', (msg) => {
      if (msg.type === 'ready') {
        resolve(msg.baseUrls);
      } else if (msg.type === 'ttft_batch') {
        for (const [tag, ms] of msg.items) {
          if (upstreamTtftMap.size >= 20_000) upstreamTtftMap.delete(upstreamTtftMap.keys().next().value);
          upstreamTtftMap.set(tag, ms);
        }
      } else if (msg.type === 'slow_stats') {
        latestSlowStats = msg.stats;
      } else if (msg.type === 'snapshot_ack') {
        latestSlowStats = msg.stats;
        latestCounts = msg.counts;
      }
    });
  });

  return {
    baseUrls,
    consumeUpstreamTtft(tag) {
      if (!tag) return null;
      const v = upstreamTtftMap.get(tag);
      if (v !== undefined) { upstreamTtftMap.delete(tag); return v; }
      return null;
    },
    getSlowUpstreamStats: () => latestSlowStats,
    getCounts: () => latestCounts,
    async close() {
      try {
        await Promise.race([
          new Promise((resolve) => {
            worker.once('message', (m) => { if (m?.type === 'closed') resolve(); });
            worker.postMessage({ type: 'close' });
          }),
          sleep(1500),
        ]);
      } catch {}
      await worker.terminate().catch(() => {});
    },
  };
}

function writeEventLoopProbeScript(tempDir) {
  const probePath = path.join(tempDir, 'gateway-telemetry-probe.mjs');
  fs.writeFileSync(
    probePath,
    `import { monitorEventLoopDelay } from 'node:perf_hooks';
const win = monitorEventLoopDelay({ resolution: 10 });
const cum = monitorEventLoopDelay({ resolution: 10 });
win.enable(); cum.enable();
const ms = (ns) => (!Number.isFinite(ns) || ns < 0 ? 0 : Math.round((ns / 1e6) * 100) / 100);
function emit(kind = 'tick') {
  if (typeof process.send !== 'function') return;
  const mem = process.memoryUsage();
  const msg = {
    type: 'gateway_telemetry', kind, ts: Date.now(), pid: process.pid,
    rssBytes: mem.rss, heapUsedBytes: mem.heapUsed,
    windowElP99Ms: ms(win.percentile(99)),
    cumElP50Ms: ms(cum.percentile(50)), cumElP95Ms: ms(cum.percentile(95)),
    cumElP99Ms: ms(cum.percentile(99)), cumElMaxMs: ms(cum.max),
  };
  win.reset();
  try { process.send(msg); } catch {}
}
process.on('message', (m) => {
  if (m?.type === 'reset_window') { win.reset(); cum.reset(); emit('reset_ack'); }
  else if (m?.type === 'flush_now') emit('flush');
});
const t = setInterval(() => emit('tick'), 1000);
t.unref(); emit('boot');
`,
    'utf8',
  );
  return probePath;
}

function resolveGatewayLaunchSpec(customEntry) {
  if (customEntry) {
    const abs = path.resolve(REPO_ROOT, customEntry);
    if (!fs.existsSync(abs)) throw new Error(`Custom --gateway-entry not found: ${abs}`);
    return { entryPath: abs, useTsx: abs.endsWith('.ts'), modeLabel: abs.endsWith('.ts') ? 'tsx-custom' : 'dist-custom' };
  }
  const distEntry = path.join(REPO_ROOT, 'dist', 'server', 'index.js');
  if (fs.existsSync(distEntry)) return { entryPath: distEntry, useTsx: false, modeLabel: 'dist' };
  const tsEntry = path.join(REPO_ROOT, 'server', 'index.ts');
  if (fs.existsSync(tsEntry)) return { entryPath: tsEntry, useTsx: true, modeLabel: 'tsx-fallback' };
  throw new Error(`Gateway entry not found. Run "npm run build:server" first (expected ${distEntry}).`);
}

async function httpJson(url, { method = 'GET', headers = {}, body, timeoutMs = 10_000 } = {}) {
  const parsed = new URL(url);
  const mod = parsed.protocol === 'https:' ? https : http;
  const bodyBuf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const reqHeaders = {
    accept: 'application/json',
    ...headers,
    ...(bodyBuf ? { 'content-type': 'application/json', 'content-length': String(bodyBuf.byteLength) } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch {}
          resolve({ status: res.statusCode ?? 0, text, json, setCookie: res.headers['set-cookie'] ?? [] });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`HTTP timeout (${timeoutMs}ms) for ${method} ${url}`)));
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function startSelfHostedGateway(opts) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-sse-loadtest-'));
  const dataDir = path.join(tempDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const probePath = writeEventLoopProbeScript(tempDir);
  const launch = resolveGatewayLaunchSpec(opts.gatewayEntry);
  const port = await getFreePort('127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;

  const nodeArgs = [];
  if (launch.useTsx) {
    const tsxLoader = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
    nodeArgs.push('--import', fs.existsSync(tsxLoader) ? pathToFileURL(tsxLoader).href : 'tsx');
  }
  nodeArgs.push('--import', pathToFileURL(probePath).href, launch.entryPath);

  const adminPassword = `LtPass!${crypto.randomBytes(12).toString('hex')}`;
  const childEnv = {
    ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir,
    FLASH_STUDIO_SECRET: crypto.randomBytes(32).toString('hex'),
    FLASH_STUDIO_ADMIN_PASSWORD: adminPassword, FLASH_STUDIO_SHUTDOWN_TIMEOUT_MS: '5000',
    SSE_WRITE_TIMEOUT_MS: String(opts.sseWriteTimeoutMs),
    FLASH_STUDIO_SSE_WRITE_TIMEOUT_MS: String(opts.sseWriteTimeoutMs), NODE_ENV: 'production',
  };

  const stderrLines = [], telemetrySamples = [];
  let latestTelemetry = null, measureStartTs = null, childExited = false, childExitCode = null, childSignal = null;

  const child = spawn(process.execPath, nodeArgs, { cwd: tempDir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.stderr?.on('data', (buf) => {
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (line.trim()) { stderrLines.push(line); if (stderrLines.length > 60) stderrLines.shift(); }
    }
  });
  child.on('message', (msg) => {
    if (!msg || msg.type !== 'gateway_telemetry') return;
    latestTelemetry = msg;
    telemetrySamples.push({
      ts: msg.ts, inMeasureWindow: measureStartTs !== null && msg.ts >= measureStartTs,
      rssMb: round2(msg.rssBytes / (1024 * 1024)) ?? 0, windowElP99Ms: msg.windowElP99Ms,
      cumElP50Ms: msg.cumElP50Ms, cumElP95Ms: msg.cumElP95Ms, cumElP99Ms: msg.cumElP99Ms, cumElMaxMs: msg.cumElMaxMs,
    });
  });
  child.on('exit', (code, signal) => { childExited = true; childExitCode = code; childSignal = signal; });

  const cleanup = async () => {
    if (!childExited && child.pid) {
      try { child.kill('SIGTERM'); } catch {}
      const deadline = Date.now() + 4_000;
      while (!childExited && Date.now() < deadline) await sleep(50);
      if (!childExited) {
        try { child.kill('SIGKILL'); } catch {}
        const killEnd = Date.now() + 1_500;
        while (!childExited && Date.now() < killEnd) await sleep(50);
      }
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  };

  const readyDeadline = Date.now() + 15_000;
  let healthy = false;
  while (Date.now() < readyDeadline) {
    if (childExited) {
      await cleanup();
      throw new Error(`Self-hosted gateway exited early (code=${childExitCode}, signal=${childSignal}).\n${stderrLines.join('\n')}`);
    }
    try {
      const res = await httpJson(`${baseUrl}/health`, { timeoutMs: 1500 });
      if (res.status === 200 && res.json?.status === 'ok') { healthy = true; break; }
    } catch {}
    await sleep(100);
  }
  if (!healthy) {
    await cleanup();
    throw new Error(`Self-hosted gateway failed health check within 15s.\n${stderrLines.join('\n')}`);
  }

  return {
    baseUrl,
    adminPassword,
    pid: child.pid,
    tempDir,
    launchMode: launch.modeLabel,
    markMeasureStart() {
      measureStartTs = Date.now();
      try { if (child.connected) child.send({ type: 'reset_window' }); } catch {}
    },
    async flushTelemetry() {
      const before = telemetrySamples.length;
      try { if (child.connected) child.send({ type: 'flush_now' }); } catch { return; }
      const end = Date.now() + 400;
      while (telemetrySamples.length === before && Date.now() < end) await sleep(25);
    },
    getTelemetrySamples: () => telemetrySamples,
    getLatestTelemetry: () => latestTelemetry,
    cleanup,
  };
}

async function bootstrapSelfHostedGateway(baseUrl, mockBaseUrls, opts, adminPassword = '') {
  let adminCookie = '';
  if (adminPassword) {
    const loginRes = await httpJson(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { origin: baseUrl },
      body: { username: 'admin', password: adminPassword },
    });
    if (loginRes.status === 200 && Array.isArray(loginRes.setCookie) && loginRes.setCookie.length > 0) {
      adminCookie = loginRes.setCookie.map((c) => c.split(';')[0]).join('; ');
    }
  }
  const adminHeaders = {
    origin: baseUrl,
    ...(adminCookie ? { cookie: adminCookie } : {}),
  };

  const settingsRes = await httpJson(`${baseUrl}/api/settings`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { observability: { metricsEnabled: true }, stickyTtlSeconds: 0, firstByteTimeoutMs: 15_000, streamTimeoutMs: 60_000, adaptiveRouting: { enabled: false } },
  });
  if (settingsRes.status !== 200) throw new Error(`Failed to update settings (HTTP ${settingsRes.status}): ${settingsRes.text}`);

  let sseWriteTimeoutSettingAccepted = false;
  try {
    const wt = await httpJson(`${baseUrl}/api/settings`, { method: 'PATCH', headers: adminHeaders, body: { sseWriteTimeoutMs: opts.sseWriteTimeoutMs } });
    if (wt.status === 200 && wt.json?.settings?.sseWriteTimeoutMs === opts.sseWriteTimeoutMs) sseWriteTimeoutSettingAccepted = true;
  } catch {}

  const channelIds = [];
  for (let i = 0; i < mockBaseUrls.length; i += 1) {
    const res = await httpJson(`${baseUrl}/api/channels`, {
      method: 'POST',
      headers: adminHeaders,
      body: {
        name: `loadtest-mock-${i + 1}`, providerPreset: 'custom', baseUrl: mockBaseUrls[i],
        apiKey: 'sk-loadtest-mock', authType: 'bearer', upstreamModel: opts.model,
        modelPatterns: ['*'], protocols: ['openai-chat'], sourceType: 'self_hosted',
        engineType: 'openai-compatible', allowPrivateTarget: true, tier: 1, weight: 100,
        maxConcurrency: 500, minConcurrency: 500, concurrencyMode: 'manual', enabled: true, quotaProbeType: 'none',
      },
    });
    if (res.status !== 201 && res.status !== 200) throw new Error(`Failed to create channel #${i + 1} (HTTP ${res.status}): ${res.text}`);
    channelIds.push(res.json?.channel?.id ?? res.json?.id ?? `mock-${i + 1}`);
  }

  const keyRes = await httpJson(`${baseUrl}/api/keys`, { method: 'POST', headers: adminHeaders, body: { name: 'sse-loadtest-key', maxConcurrency: null, rpmLimit: null } });
  if ((keyRes.status !== 201 && keyRes.status !== 200) || !keyRes.json?.plaintextKey) {
    throw new Error(`Failed to create API key (HTTP ${keyRes.status}): ${keyRes.text}`);
  }
  return { apiKey: keyRes.json.plaintextKey, channelIds, sseWriteTimeoutSettingAccepted, adminCookie };
}

export async function pollGatewayState(baseUrl, metricsToken = '', adminCookie = '') {
  const out = {
    healthOk: false, healthActiveRequests: null, overviewActiveConcurrency: null,
    keysActiveConcurrency: null, metricsActiveConcurrency: null,
    metricsEventLoopLagP99Ms: null, metricsRssMb: null,
    metricsLedgerZeroSumOk: null, metricsDeadLetterQueueSize: null, metricsReconciliationOk: null, metricsReconciliationLastRunSec: null, activeRequests: null,
  };
  const auth = metricsToken ? { authorization: `Bearer ${metricsToken}` } : {};
  const cookieHdr = adminCookie ? { cookie: adminCookie } : {};
  const metricsHeaders = { ...auth, ...cookieHdr };
  const [hRes, oRes, mRes, kRes] = await Promise.allSettled([
    httpJson(`${baseUrl}/health`, { timeoutMs: 4000 }),
    httpJson(`${baseUrl}/api/stats/overview`, { headers: cookieHdr, timeoutMs: 4000 }),
    httpJson(`${baseUrl}/metrics`, { headers: metricsHeaders, timeoutMs: 4000 }),
    httpJson(`${baseUrl}/api/keys`, { headers: cookieHdr, timeoutMs: 4000 }),
  ]);

  if (hRes.status === 'fulfilled' && hRes.value.status === 200) {
    out.healthOk = true;
    if (typeof hRes.value.json?.activeRequests === 'number') out.healthActiveRequests = hRes.value.json.activeRequests;
  }
  if (oRes.status === 'fulfilled' && oRes.value.status === 200 && oRes.value.json) {
    const ov = oRes.value.json;
    const sumCh = Array.isArray(ov.channels) ? ov.channels.reduce((a, ch) => a + (ch?.runtime?.activeConcurrency ?? ch?.runtime?.activeRequests ?? 0), 0) : 0;
    const top = ov.runtime?.activeRequests ?? ov.activeRequests ?? 0;
    out.overviewActiveConcurrency = Math.max(sumCh, typeof top === 'number' ? top : 0);
  }
  if (kRes.status === 'fulfilled' && kRes.value.status === 200 && Array.isArray(kRes.value.json?.keys)) {
    out.keysActiveConcurrency = kRes.value.json.keys.reduce((a, k) => a + (typeof k?.activeConcurrency === 'number' ? k.activeConcurrency : 0), 0);
  }
  if (mRes.status === 'fulfilled' && mRes.value.status === 200) {
    const p = parsePrometheusMetrics(mRes.value.text);
    if (p.channelActiveCountSeen || p.activeRequestsGauge !== null) {
      out.metricsActiveConcurrency = Math.max(p.channelActiveConcurrencyTotal, p.activeRequestsGauge ?? 0);
    }
    out.metricsEventLoopLagP99Ms = p.eventLoopLagP99Ms; out.metricsRssMb = p.rssMb;
    out.metricsLedgerZeroSumOk = p.ledgerZeroSumOk; out.metricsDeadLetterQueueSize = p.deadLetterQueueSize;
    out.metricsReconciliationOk = p.reconciliationOk; out.metricsReconciliationLastRunSec = p.reconciliationLastRunSec;
  }

  const nums = [out.healthActiveRequests, out.overviewActiveConcurrency, out.keysActiveConcurrency, out.metricsActiveConcurrency]
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  out.activeRequests = nums.length > 0 ? Math.max(...nums) : null;
  return out;
}

function executeNormalSseRequest({ targetParsed, httpMod, agent, apiKey, model, workerId, reqSeq, requestTimeoutMs }) {
  const reqTag = `w${workerId}-${reqSeq}`;
  const bodyBuf = Buffer.from(
    JSON.stringify({ model, stream: true, max_tokens: 64, messages: [{ role: 'user', content: `[LT:${reqTag}] worker ${workerId} seq ${reqSeq}` }] }),
    'utf8',
  );
  return new Promise((resolve) => {
    const sentAt = performance.now();
    let firstChunkAt = null, statusCode = 0, sseDataFrames = 0, sawDone = false, settled = false, rem = '';
    const finish = (ok, errorCode = null, errorMessage = '') => {
      if (settled) return;
      settled = true;
      resolve({
        ok, reqTag, statusCode, errorCode, errorMessage,
        clientTtftMs: firstChunkAt !== null ? Math.max(0, firstChunkAt - sentAt) : null,
        totalMs: Math.max(0, performance.now() - sentAt),
        sseDataFrames,
      });
    };
    const req = httpMod.request(
      {
        protocol: targetParsed.protocol, hostname: targetParsed.hostname,
        port: targetParsed.port || (targetParsed.protocol === 'https:' ? 443 : 80),
        path: '/v1/chat/completions', method: 'POST', agent, timeout: requestTimeoutMs,
        headers: {
          authorization: `Bearer ${apiKey}`, 'content-type': 'application/json',
          accept: 'text/event-stream', 'content-length': String(bodyBuf.byteLength), connection: 'keep-alive',
        },
      },
      (res) => {
        statusCode = res.statusCode ?? 0;
        if (statusCode !== 200) {
          const errs = [];
          res.on('data', (c) => errs.length < 4 && errs.push(c));
          res.on('end', () => finish(false, `HTTP_${statusCode}`, Buffer.concat(errs).toString('utf8').slice(0, 160)));
          res.on('error', (err) => finish(false, `HTTP_${statusCode}`, err.message));
          return;
        }
        res.setEncoding('utf8');
        const consumeLine = (raw) => {
          const line = raw.trim();
          if (!line.startsWith('data:')) return;
          if (firstChunkAt === null) firstChunkAt = performance.now();
          const data = line.slice(5).trim();
          if (data === '[DONE]') sawDone = true;
          else if (data.length > 0) sseDataFrames += 1;
        };
        res.on('data', (chunk) => {
          const lines = (rem + chunk).split('\n');
          rem = lines.pop() ?? '';
          for (const l of lines) consumeLine(l);
        });
        res.on('end', () => {
          if (rem) consumeLine(rem);
          if (firstChunkAt === null || sseDataFrames === 0) finish(false, 'EMPTY_SSE_STREAM', 'No SSE data');
          else if (!sawDone) finish(false, 'TRUNCATED_SSE_STREAM', 'Missing [DONE]');
          else finish(true);
        });
        res.on('error', (err) => finish(false, err.code || 'RESPONSE_ERROR', err.message));
      },
    );
    req.on('timeout', () => { req.destroy(new Error(`Timeout ${requestTimeoutMs}ms`)); finish(false, 'CLIENT_TIMEOUT', `Timeout ${requestTimeoutMs}ms`); });
    req.on('error', (err) => finish(false, err.code || 'REQUEST_ERROR', err.message));
    req.write(bodyBuf);
    req.end();
  });
}

function launchSlowClients({ count, targetParsed, apiKey, model, sseWriteTimeoutMs = 4000 }) {
  const host = targetParsed.hostname;
  const port = Number(targetParsed.port || (targetParsed.protocol === 'https:' ? 443 : 80));
  const isHttps = targetParsed.protocol === 'https:';
  return Array.from({ length: count }, (_, i) => {
    const tag = `slow-${i + 1}`;
    const bodyBuf = Buffer.from(
      JSON.stringify({ model, stream: true, max_tokens: 4096, messages: [{ role: 'user', content: `[LOADTEST_SLOW_CLIENT:${tag}] hold TCP zero window` }] }),
      'utf8',
    );
    const rawReq =
      `POST /v1/chat/completions HTTP/1.1\r\nHost: ${host}:${port}\r\nAuthorization: Bearer ${apiKey}\r\n` +
      `Content-Type: application/json\r\nAccept: text/event-stream\r\nConnection: close\r\nContent-Length: ${bodyBuf.byteLength}\r\n\r\n`;

    let observeTimer = null;
    const st = {
      tag, connected: false, got200: false, pausedAt: null, gatewayEvicted: false, evictedAfterMs: null, forceClosed: false, socket: null,
      forceClose() {
        if (observeTimer) { clearTimeout(observeTimer); observeTimer = null; }
        if (!st.forceClosed) { st.forceClosed = true; try { st.socket?.destroy(); } catch {} }
      },
    };
    const socket = isHttps ? tls.connect({ host, port, servername: host }) : net.createConnection({ host, port });
    st.socket = socket;
    socket.setNoDelay(true);
    let hdr = '';
    socket.on(isHttps ? 'secureConnect' : 'connect', () => { st.connected = true; socket.write(rawReq); socket.write(bodyBuf); });
    socket.on('data', (chunk) => {
      if (st.pausedAt !== null) return;
      hdr += chunk.toString('latin1');
      if (hdr.includes('\r\n\r\n')) {
        if (/^HTTP\/1\.[01]\s+200\b/i.test(hdr)) st.got200 = true;
        st.pausedAt = performance.now();
        socket.pause();
        // Hold strict TCP Zero-Window pause through the full sseWriteTimeoutMs window,
        // then resume reading solely to let libuv deliver any pending server-initiated RST/FIN.
        observeTimer = setTimeout(() => {
          observeTimer = null;
          if (!st.forceClosed && !st.gatewayEvicted && !socket.destroyed) {
            socket.resume();
          }
        }, sseWriteTimeoutMs + 1200);
        observeTimer.unref?.();
      }
    });
    const markEvicted = () => {
      if (observeTimer) { clearTimeout(observeTimer); observeTimer = null; }
      if (st.forceClosed || st.gatewayEvicted) return;
      st.gatewayEvicted = true;
      st.evictedAfterMs = st.pausedAt !== null ? round2(performance.now() - st.pausedAt) : 0;
    };
    socket.on('end', markEvicted);
    socket.on('close', markEvicted);
    socket.on('error', markEvicted);
    return st;
  });
}

export function evaluateGates(summary, thresholds) {
  const ohP99 = summary.latency.overhead.p99Ms;
  const g1 = ohP99 !== null && ohP99 < thresholds.maxOverheadP99Ms;
  const elP99 = summary.eventLoop.p99Ms;
  const g2 = elP99 !== null && elP99 < thresholds.maxEventLoopP99Ms;
  const peakRss = summary.memory.peakRssMb;
  const leak = Boolean(summary.memory.leakSuspected);
  const g3 = peakRss !== null && peakRss < thresholds.maxRssMb && !leak;

  const normalOk = summary.throughput.normalSucceeded > 0 && summary.throughput.normalFailed === 0;
  const slowReq = summary.slowClients.requested;
  const slowEvictOk = slowReq === 0 || (summary.slowClients.got200 === slowReq && summary.slowClients.gatewayAutoEvicted === slowReq && summary.slowClients.activeRequestsBeforeForceClose === 0);
  const cleanupOk = summary.slowClients.activeRequestsAfterCleanup === 0;
  const g4 = normalOk && slowEvictOk && cleanupOk;

  const g4Issues = [];
  if (!normalOk) g4Issues.push(`normal ${(summary.throughput.normalSuccessRate * 100).toFixed(2)}% (${summary.throughput.normalFailed} failed)`);
  if (slowReq > 0 && !slowEvictOk) g4Issues.push(`slow auto-evict ${summary.slowClients.gatewayAutoEvicted}/${slowReq} (activePre=${summary.slowClients.activeRequestsBeforeForceClose})`);
  if (!cleanupOk) g4Issues.push(`residual activePost=${summary.slowClients.activeRequestsAfterCleanup}`);

  const rec = summary.reconciliation ?? { ledgerZeroSumOk: null, deadLetterQueueSize: null, reconciliationOk: null };
  const ledgerOk = rec.ledgerZeroSumOk === 1;
  const dlqOk = rec.deadLetterQueueSize === 0;
  const sentinelOk = rec.reconciliationOk === undefined || rec.reconciliationOk === null ? true : rec.reconciliationOk === 1;
  const g5 = ledgerOk && dlqOk && sentinelOk;
  const g5Issues = [];
  if (!ledgerOk) g5Issues.push(`flash_studio_ledger_zero_sum_ok=${rec.ledgerZeroSumOk ?? 'missing'} (expected 1)`);
  if (!dlqOk) g5Issues.push(`flash_studio_dead_letter_queue_size=${rec.deadLetterQueueSize ?? 'missing'} (expected 0)`);
  if (!sentinelOk) g5Issues.push(`flash_studio_reconciliation_ok=${rec.reconciliationOk} (expected 1)`);

  const gates = [
    {
      id: 'gateway_overhead_p99', name: 'Gateway Overhead P99', threshold: `< ${thresholds.maxOverheadP99Ms} ms`,
      actual: ohP99 !== null ? `${ohP99} ms` : 'unavailable', pass: g1,
      reason: g1 ? `Overhead P99 (${ohP99}ms) < ${thresholds.maxOverheadP99Ms}ms` : ohP99 === null ? 'No normal SSE samples' : `Overhead P99 (${ohP99}ms) >= ${thresholds.maxOverheadP99Ms}ms`,
    },
    {
      id: 'event_loop_lag_p99', name: 'Node Event Loop Lag P99', threshold: `< ${thresholds.maxEventLoopP99Ms} ms`,
      actual: elP99 !== null ? `${elP99} ms (${summary.eventLoop.source})` : 'unavailable', pass: g2,
      reason: g2 ? `Event loop lag P99 (${elP99}ms) < ${thresholds.maxEventLoopP99Ms}ms` : elP99 === null ? 'Event loop lag unavailable' : `Event loop lag P99 (${elP99}ms) >= ${thresholds.maxEventLoopP99Ms}ms`,
    },
    {
      id: 'memory_rss_and_leak', name: 'Gateway Peak RSS & Memory Stability', threshold: `< ${thresholds.maxRssMb} MB & no runaway leak`,
      actual: peakRss !== null ? `peak ${peakRss} MB (slope ${summary.memory.steadyStateSlopeMbPerMin} MB/min)` : 'unavailable', pass: g3,
      reason: g3 ? `Peak RSS (${peakRss} MB) < ${thresholds.maxRssMb} MB with stable trend` : peakRss === null ? 'Gateway RSS unavailable' : peakRss >= thresholds.maxRssMb ? `Peak RSS (${peakRss} MB) >= ${thresholds.maxRssMb} MB` : `Memory leak suspected (${summary.memory.steadyStateSlopeMbPerMin} MB/min > ${thresholds.maxRssSlopeMbPerMin} MB/min)`,
    },
    {
      id: 'reliability_and_backpressure_recovery', name: 'Normal 100% Success & Slow-Client Slot Recovery',
      threshold: slowReq > 0 ? '100% normal & 100% slow auto-evict & activeRequests === 0' : '100% normal & activeRequests === 0',
      actual: slowReq > 0
        ? `normal ${(summary.throughput.normalSuccessRate * 100).toFixed(2)}%, slow evicted ${summary.slowClients.gatewayAutoEvicted}/${slowReq}, active(pre/post)=${summary.slowClients.activeRequestsBeforeForceClose}/${summary.slowClients.activeRequestsAfterCleanup}`
        : `normal ${(summary.throughput.normalSuccessRate * 100).toFixed(2)}%, active=${summary.slowClients.activeRequestsAfterCleanup}`,
      pass: g4,
      reason: g4 ? `100% normal (${summary.throughput.normalSucceeded}/${summary.throughput.normalTotal}), activeRequests === 0` : g4Issues.join('; '),
    },
    {
      id: 'ledger_and_dlq_reconciliation', name: 'Ledger Zero-Sum & Dead-Letter Queue Reconciliation',
      threshold: 'flash_studio_ledger_zero_sum_ok === 1 & dlq === 0 & reconciliation_ok === 1',
      actual: `ledger_zero_sum_ok=${rec.ledgerZeroSumOk ?? 'unavailable'}, dlq=${rec.deadLetterQueueSize ?? 'unavailable'}, reconciliation_ok=${rec.reconciliationOk ?? 'n/a'}`,
      pass: g5,
      reason: g5 ? 'Ledger zero-sum verified (1), reconciliation sentinel ok (1), 0 dead-letter records' : g5Issues.join('; '),
    },
  ];
  const overallPass = gates.every((g) => g.pass);
  return { overallPass, verdict: overallPass ? 'PASS' : 'FAIL', exitCode: overallPass ? 0 : 1, gates };
}

export function formatMarkdownReport(report) {
  const { meta, throughput, latency, eventLoop, memory, slowClients, evaluation } = report;
  const lines = [
    '# Flash Studio 500-Concurrency SSE Load Test Report',
    '',
    `- **Verdict**: **${evaluation.verdict}** (exit \`${evaluation.exitCode}\`)`,
    `- **Window**: ${meta.startedAtIso} -> ${meta.finishedAtIso}`,
    `- **Mode**: \`${meta.mode}\` (\`${meta.targetUrl}\`, launch=\`${meta.gatewayLaunchMode}\`)`,
    `- **Config**: concurrency=\`${meta.options.concurrency}\`, duration=\`${meta.options.durationSec}s\`, warmup=\`${meta.options.warmupSec}s\`, slowClients=\`${meta.options.slowClients}\`, sseWriteTimeoutMs=\`${meta.options.sseWriteTimeoutMs}ms\`, upstreamServers=\`${meta.upstreamServerCount}\``,
    `- **Host**: Node \`${meta.nodeVersion}\` (\`${meta.platform}/${meta.arch}\`, ${meta.cpuCount} CPUs)`,
    '',
    '## Hard Gate Verdict',
    '',
    '| Gate | Threshold | Actual | Status | Details |',
    '| :--- | :--- | :--- | :---: | :--- |',
    ...evaluation.gates.map((g) => `| ${g.name} | ${g.threshold} | ${g.actual} | **${g.pass ? 'PASS' : 'FAIL'}** | ${g.reason} |`),
    '',
    '## Telemetry Summary',
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| Normal Requests (OK / Total) | ${throughput.normalSucceeded} / ${throughput.normalTotal} (${(throughput.normalSuccessRate * 100).toFixed(2)}%) |`,
    `| Throughput | ${throughput.requestsPerSec} req/s · ${throughput.chunksPerSec} chunks/s (${throughput.totalChunks} chunks) |`,
    `| Gateway Overhead (P50 / P95 / P99 / Max) | ${latency.overhead.p50Ms ?? '-'} / ${latency.overhead.p95Ms ?? '-'} / **${latency.overhead.p99Ms ?? '-'}** / ${latency.overhead.maxMs ?? '-'} ms |`,
    `| Client TTFT (P50 / P95 / P99) | ${latency.clientTtft.p50Ms ?? '-'} / ${latency.clientTtft.p95Ms ?? '-'} / ${latency.clientTtft.p99Ms ?? '-'} ms |`,
    `| Event Loop Lag P99 (Peak 1s / Source) | **${eventLoop.p99Ms ?? '-'} ms** (${eventLoop.peakWindowP99Ms ?? '-'} ms · \`${eventLoop.source}\`) |`,
    `| Gateway RSS (Init / Peak / End) | ${memory.initialRssMb ?? '-'} / **${memory.peakRssMb ?? '-'}** / ${memory.endRssMb ?? '-'} MB (slope=${memory.steadyStateSlopeMbPerMin} MB/min) |`,
    `| Slow Clients (Evicted / Backpressure Hits) | ${slowClients.gatewayAutoEvicted}/${slowClients.requested} · hits=${slowClients.upstreamBackpressureHits} · active(pre/post)=${slowClients.activeRequestsBeforeForceClose ?? '?'}/${slowClients.activeRequestsAfterCleanup ?? '?'} |`,
    `| Reconciliation (Zero-Sum / DLQ / Sentinel) | zeroSumOk=${report.reconciliation?.ledgerZeroSumOk ?? '?'} · dlq=${report.reconciliation?.deadLetterQueueSize ?? '?'} · reconciliationOk=${report.reconciliation?.reconciliationOk ?? '?'} |`,
  ];
  const errs = Object.entries(throughput.errorBreakdown);
  if (errs.length > 0) {
    lines.push('', '## Error Breakdown', '', '| Error Code | Count |', '| :--- | ---: |');
    for (const [k, v] of errs) lines.push(`| \`${k}\` | ${v} |`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatTerminalSummary(report) {
  const { meta, throughput, latency, eventLoop, memory, slowClients, evaluation } = report;
  const bar = '='.repeat(74);
  const rows = [
    '', bar,
    `  Flash Studio SSE Load Test  |  Verdict: ${evaluation.verdict}  (exit=${evaluation.exitCode})`,
    bar,
    `  Mode        : ${meta.mode} (${meta.targetUrl}, launch=${meta.gatewayLaunchMode})`,
    `  Workload    : concurrency=${meta.options.concurrency}, duration=${meta.options.durationSec}s (warmup=${meta.options.warmupSec}s), slow=${meta.options.slowClients}`,
    `  Throughput  : ${throughput.normalSucceeded}/${throughput.normalTotal} ok (${(throughput.normalSuccessRate * 100).toFixed(2)}%) | ${throughput.requestsPerSec} req/s | ${throughput.chunksPerSec} chunks/s`,
    `  Overhead    : P50=${latency.overhead.p50Ms ?? '-'}ms  P95=${latency.overhead.p95Ms ?? '-'}ms  P99=${latency.overhead.p99Ms ?? '-'}ms  Max=${latency.overhead.maxMs ?? '-'}ms`,
    `  Client TTFT : P50=${latency.clientTtft.p50Ms ?? '-'}ms  P95=${latency.clientTtft.p95Ms ?? '-'}ms  P99=${latency.clientTtft.p99Ms ?? '-'}ms`,
    `  Event Loop  : P99=${eventLoop.p99Ms ?? '-'}ms (peak1s=${eventLoop.peakWindowP99Ms ?? '-'}ms, src=${eventLoop.source})`,
    `  Gateway RSS : init=${memory.initialRssMb ?? '-'}MB  peak=${memory.peakRssMb ?? '-'}MB  end=${memory.endRssMb ?? '-'}MB  slope=${memory.steadyStateSlopeMbPerMin}MB/min`,
    `  Slow Clients: evicted=${slowClients.gatewayAutoEvicted}/${slowClients.requested}  backpressureHits=${slowClients.upstreamBackpressureHits}  active(pre/post)=${slowClients.activeRequestsBeforeForceClose ?? '?'}/${slowClients.activeRequestsAfterCleanup ?? '?'}`,
    `  Reconcile   : ledger_zero_sum_ok=${report.reconciliation?.ledgerZeroSumOk ?? '?'}  dead_letter_queue_size=${report.reconciliation?.deadLetterQueueSize ?? '?'}  reconciliation_ok=${report.reconciliation?.reconciliationOk ?? '?'} (lastRun=${report.reconciliation?.reconciliationLastRunSec ?? 0})`,
  ];
  const errs = Object.entries(throughput.errorBreakdown);
  if (errs.length > 0) rows.push(`  Errors      : ${errs.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  rows.push('-'.repeat(74), '  Gates:');
  for (const g of evaluation.gates) {
    rows.push(`   [${g.pass ? 'PASS' : 'FAIL'}] ${g.name}: ${g.actual} (limit: ${g.threshold})`);
    if (!g.pass) rows.push(`          -> ${g.reason}`);
  }
  rows.push(bar, '');
  return rows.join('\n');
}

function summarizeTelemetry({ probeSamples, metricsSnapshots, measuredDurationSec, maxRssSlopeMbPerMin }) {
  const metricsElP99s = metricsSnapshots.map((s) => s.metricsEventLoopLagP99Ms).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const probeMeasured = probeSamples.filter((s) => s.inMeasureWindow);
  const probeEff = probeMeasured.length > 0 ? probeMeasured : probeSamples;
  const lastProbe = probeEff[probeEff.length - 1] ?? null;

  const eventLoop = {
    source: 'unavailable',
    p50Ms: lastProbe?.cumElP50Ms ?? null,
    p95Ms: lastProbe?.cumElP95Ms ?? null,
    p99Ms: null,
    maxMs: lastProbe?.cumElMaxMs ?? null,
    peakWindowP99Ms: lastProbe ? round2(Math.max(...probeEff.map((s) => s.windowElP99Ms ?? 0))) : null,
  };
  if (metricsElP99s.length > 0) {
    eventLoop.source = 'gateway:/metrics';
    eventLoop.p99Ms = round2(Math.max(...metricsElP99s));
  } else if (lastProbe) {
    eventLoop.source = 'child-probe:monitorEventLoopDelay';
    eventLoop.p99Ms = lastProbe.cumElP99Ms;
  }

  let rssPoints = [];
  if (probeSamples.length > 0) {
    const t0 = probeSamples[0].ts;
    rssPoints = probeSamples.map((s) => ({ tSec: round2((s.ts - t0) / 1000) ?? 0, rssMb: s.rssMb, inMeasureWindow: s.inMeasureWindow }));
  } else {
    const mRss = metricsSnapshots.filter((s) => typeof s.metricsRssMb === 'number');
    if (mRss.length > 0) {
      const t0 = mRss[0].ts;
      rssPoints = mRss.map((s) => ({ tSec: round2((s.ts - t0) / 1000) ?? 0, rssMb: s.metricsRssMb, inMeasureWindow: true }));
    }
  }
  const rssMeasure = rssPoints.filter((p) => p.inMeasureWindow);
  const rssSeries = rssMeasure.length >= 2 ? rssMeasure : rssPoints;
  const steadyHalf = rssSeries.length >= 4 ? rssSeries.slice(Math.floor(rssSeries.length / 2)) : rssSeries;
  const steadyStateSlopeMbPerMin = computeRssSlopeMbPerMin(steadyHalf);
  const steadyDelta = steadyHalf.length >= 2 ? (round2(steadyHalf[steadyHalf.length - 1].rssMb - steadyHalf[0].rssMb) ?? 0) : 0;

  return {
    eventLoop,
    memory: {
      initialRssMb: rssPoints[0]?.rssMb ?? null,
      peakRssMb: rssPoints.length > 0 ? round2(Math.max(...rssPoints.map((p) => p.rssMb))) : null,
      endRssMb: rssPoints[rssPoints.length - 1]?.rssMb ?? null,
      slopeMbPerMin: computeRssSlopeMbPerMin(rssSeries), steadyStateSlopeMbPerMin,
      leakSuspected: measuredDurationSec >= 60 && steadyStateSlopeMbPerMin > maxRssSlopeMbPerMin && steadyDelta > 20,
      sampleCount: rssPoints.length, samples: rssPoints.slice(0, 120),
    },
  };
}

export async function runSseLoadTest(rawOptions = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...rawOptions };
  const { rampMs, warmupSec } = resolveRampAndWarmup(opts);
  opts.warmupSec = warmupSec;

  const startedAt = new Date();
  const isSelfHosted = !opts.targetUrl;
  const upstreamServerCount = isSelfHosted
    ? opts.upstreamServers > 0
      ? opts.upstreamServers
      : Math.min(8, Math.max(2, Math.ceil((opts.concurrency + opts.slowClients) / 200)))
    : 0;

  let mockPool = null, gateway = null, agent = null, slowClientHandles = [], metricsPoller = null;
  const log = (msg) => { if (!opts.quiet) console.log(`[load-test-sse] ${msg}`); };

  const cleanupAll = async () => {
    if (metricsPoller) { clearInterval(metricsPoller); metricsPoller = null; }
    for (const sc of slowClientHandles) sc.forceClose();
    if (agent) { try { agent.destroy(); } catch {} agent = null; }
    if (gateway) { await gateway.cleanup(); gateway = null; }
    if (mockPool) { await mockPool.close(); mockPool = null; }
  };

  const onSignal = () => void cleanupAll().finally(() => process.exit(130));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    let targetUrl = opts.targetUrl, apiKey = opts.apiKey, gatewayLaunchMode = 'external', sseWriteTimeoutSettingAccepted = false, adminCookie = '';

    if (isSelfHosted) {
      const slowStreamMaxMs = Math.max((opts.durationSec + opts.warmupSec) * 1000 + 25_000, opts.sseWriteTimeoutMs * 4);
      log(`Starting ${upstreamServerCount} local Mock Upstream SSE server(s) (ttft=${opts.upstreamTtftMs}ms, chunks=${opts.upstreamChunks}x${opts.upstreamChunkIntervalMs}ms)...`);
      mockPool = await createIsolatedMockUpstreamPool({
        serverCount: upstreamServerCount, model: opts.model,
        upstreamTtftMs: opts.upstreamTtftMs, upstreamChunks: opts.upstreamChunks,
        upstreamChunkIntervalMs: opts.upstreamChunkIntervalMs, slowStreamMaxMs,
      });
      log('Spawning isolated self-hosted Flash Studio gateway child process...');
      gateway = await startSelfHostedGateway(opts);
      targetUrl = gateway.baseUrl;
      gatewayLaunchMode = gateway.launchMode;
      const boot = await bootstrapSelfHostedGateway(targetUrl, mockPool.baseUrls, opts, gateway.adminPassword);
      apiKey = boot.apiKey;
      sseWriteTimeoutSettingAccepted = boot.sseWriteTimeoutSettingAccepted;
      adminCookie = boot.adminCookie;
      log(`Gateway ready at ${targetUrl} (pid=${gateway.pid}, channels=${boot.channelIds.length}, launch=${gatewayLaunchMode})`);
    } else {
      log(`Targeting external Flash Studio gateway at ${targetUrl}`);
    }

    const targetParsed = new URL(targetUrl);
    const httpMod = targetParsed.protocol === 'https:' ? https : http;
    agent = new httpMod.Agent({ keepAlive: true, maxSockets: opts.concurrency + 128, maxFreeSockets: opts.concurrency + 64, keepAliveMsecs: 30_000 });

    const metricsSnapshots = [];
    const scrapePrometheusOnly = async () => {
      try {
        const auth = {
          ...(opts.metricsToken ? { authorization: `Bearer ${opts.metricsToken}` } : {}),
          ...(adminCookie ? { cookie: adminCookie } : {}),
        };
        const mRes = await httpJson(`${targetUrl}/metrics`, { headers: auth, timeoutMs: 4000 });
        if (mRes.status === 200) {
          const p = parsePrometheusMetrics(mRes.text);
          metricsSnapshots.push({
            ts: Date.now(),
            metricsEventLoopLagP99Ms: p.eventLoopLagP99Ms,
            metricsRssMb: p.rssMb,
          });
        }
      } catch {}
    };
    await scrapePrometheusOnly();
    metricsPoller = setInterval(() => void scrapePrometheusOnly(), 5000);
    metricsPoller.unref?.();

    const overheadSampler = new ReservoirSampler(200_000);
    const clientTtftSampler = new ReservoirSampler(200_000);
    const totalDurationSampler = new ReservoirSampler(200_000);
    const errorBreakdown = {};
    const sampleErrors = [];
    let normalTotal = 0, normalSucceeded = 0, normalFailed = 0, totalChunks = 0;
    let measuring = opts.warmupSec === 0, stopRequested = false;

    const requestTimeoutMs = Math.max(15_000, opts.upstreamTtftMs + opts.upstreamChunks * opts.upstreamChunkIntervalMs + 10_000);
    let measureStartedAtPerf = measuring ? performance.now() : 0;
    if (measuring) gateway?.markMeasureStart();

    log(`Launching ${opts.concurrency} normal SSE worker(s) (ramp=${rampMs}ms, warmup=${opts.warmupSec}s, duration=${opts.durationSec}s)...`);
    const workerPromises = Array.from({ length: opts.concurrency }, (_, w) =>
      (async () => {
        const delayMs = rampMs > 0 && opts.concurrency > 1 ? Math.floor((w / opts.concurrency) * rampMs) : 0;
        if (delayMs > 0) await sleep(delayMs);
        let seq = 0;
        while (!stopRequested) {
          seq += 1;
          const res = await executeNormalSseRequest({ targetParsed, httpMod, agent, apiKey, model: opts.model, workerId: w + 1, reqSeq: seq, requestTimeoutMs });
          const actualUp = mockPool ? mockPool.consumeUpstreamTtft(res.reqTag) : opts.upstreamTtftMs;
          if (!measuring) continue;
          normalTotal += 1;
          if (res.ok) {
            normalSucceeded += 1;
            totalChunks += res.sseDataFrames;
            if (res.clientTtftMs !== null) {
              clientTtftSampler.add(res.clientTtftMs);
              overheadSampler.add(Math.max(0, res.clientTtftMs - (typeof actualUp === 'number' ? actualUp : opts.upstreamTtftMs)));
            }
            totalDurationSampler.add(res.totalMs);
          } else {
            normalFailed += 1;
            const key = res.errorCode || 'UNKNOWN_ERROR';
            errorBreakdown[key] = (errorBreakdown[key] ?? 0) + 1;
            if (sampleErrors.length < 3) {
              sampleErrors.push(`${key}: ${res.errorMessage}`);
              log(`Sample error #${sampleErrors.length}: ${key} -> ${res.errorMessage}`);
            }
          }
        }
      })(),
    );

    if (opts.warmupSec > 0) {
      await sleep(opts.warmupSec * 1000);
      gateway?.markMeasureStart();
      measuring = true;
      measureStartedAtPerf = performance.now();
      log(`Warmup complete; measuring for ${opts.durationSec}s...`);
    }

    if (opts.slowClients > 0) {
      log(`Injecting ${opts.slowClients} TCP Zero-Window slow client(s) (expected eviction <= ${opts.sseWriteTimeoutMs}ms)...`);
      slowClientHandles = launchSlowClients({ count: opts.slowClients, targetParsed, apiKey, model: opts.model, sseWriteTimeoutMs: opts.sseWriteTimeoutMs });
    }

    const measureEndPerf = measureStartedAtPerf + opts.durationSec * 1000;
    const progressStepMs = opts.durationSec >= 60 ? 10_000 : 5_000;
    let nextProgressAt = performance.now() + progressStepMs;
    while (performance.now() < measureEndPerf) {
      await sleep(Math.min(250, Math.max(10, measureEndPerf - performance.now())));
      if (!opts.quiet && performance.now() >= nextProgressAt && performance.now() < measureEndPerf) {
        const tel = gateway?.getLatestTelemetry();
        log(`Progress ${((performance.now() - measureStartedAtPerf) / 1000).toFixed(1)}/${opts.durationSec}s: reqs=${normalTotal} (ok=${normalSucceeded}, fail=${normalFailed}) rss=${tel ? `${(tel.rssBytes / (1024 * 1024)).toFixed(1)}MB` : 'n/a'} elP99=${tel ? `${tel.windowElP99Ms}ms` : 'n/a'}`);
        nextProgressAt = performance.now() + progressStepMs;
      }
    }

    const measureEndedAtPerf = performance.now();
    stopRequested = true;
    await Promise.all(workerPromises);
    await gateway?.flushTelemetry();
    await scrapePrometheusOnly();
    if (metricsPoller) { clearInterval(metricsPoller); metricsPoller = null; }

    let activeBeforeForceClose = null;
    if (opts.slowClients > 0) {
      const maxPaused = slowClientHandles.reduce((a, sc) => (sc.pausedAt !== null ? Math.max(a, sc.pausedAt) : a), measureStartedAtPerf);
      const evictDeadline = maxPaused + opts.sseWriteTimeoutMs + 2_000;
      while (performance.now() < evictDeadline && !slowClientHandles.every((sc) => sc.gatewayEvicted)) await sleep(100);
      const preEnd = Date.now() + 1_500;
      while (Date.now() < preEnd) {
        activeBeforeForceClose = (await pollGatewayState(targetUrl, opts.metricsToken, adminCookie)).activeRequests;
        if (activeBeforeForceClose === 0) break;
        await sleep(100);
      }
    }

    for (const sc of slowClientHandles) sc.forceClose();

    let activeAfterCleanup = null;
    let finalState = null;
    const postEnd = Date.now() + 4_000;
    while (Date.now() < postEnd) {
      finalState = await pollGatewayState(targetUrl, opts.metricsToken, adminCookie);
      activeAfterCleanup = finalState.activeRequests;
      if (activeAfterCleanup === 0) break;
      await sleep(100);
    }
    // Wait briefly so any pending 20ms WAL group-commit window flushes before triggering live reconciliation & final /metrics scrape.
    await new Promise((r) => setTimeout(r, 60));
    if (adminCookie) { try { await httpJson(`${targetUrl}/api/payments/admin/reconcile-check`, { method: 'POST', headers: { origin: targetUrl, cookie: adminCookie }, timeoutMs: 4000 }); } catch {} }
    const reconcileState = await pollGatewayState(targetUrl, opts.metricsToken, adminCookie);
    if (reconcileState.metricsEventLoopLagP99Ms !== null || reconcileState.metricsRssMb !== null) {
      metricsSnapshots.push({ ts: Date.now(), metricsEventLoopLagP99Ms: reconcileState.metricsEventLoopLagP99Ms, metricsRssMb: reconcileState.metricsRssMb });
    }
    const reconciliation = {
      ledgerZeroSumOk: reconcileState.metricsLedgerZeroSumOk ?? finalState?.metricsLedgerZeroSumOk ?? null,
      deadLetterQueueSize: reconcileState.metricsDeadLetterQueueSize ?? finalState?.metricsDeadLetterQueueSize ?? null,
      reconciliationOk: reconcileState.metricsReconciliationOk ?? finalState?.metricsReconciliationOk ?? null,
      reconciliationLastRunSec: reconcileState.metricsReconciliationLastRunSec ?? finalState?.metricsReconciliationLastRunSec ?? null,
    };

    const measuredDurationSec = round2(Math.max(0.001, (measureEndedAtPerf - measureStartedAtPerf) / 1000)) ?? 1;
    const { eventLoop, memory } = summarizeTelemetry({
      probeSamples: gateway ? gateway.getTelemetrySamples() : [],
      metricsSnapshots,
      measuredDurationSec,
      maxRssSlopeMbPerMin: opts.maxRssSlopeMbPerMin,
    });
    const slowUpstream = mockPool ? mockPool.getSlowUpstreamStats() : [];
    const evictionPct = computePercentiles(
      slowClientHandles.filter((sc) => sc.gatewayEvicted && typeof sc.evictedAfterMs === 'number').map((sc) => sc.evictedAfterMs),
    );

    const summary = {
      throughput: {
        measuredDurationSec, normalTotal, normalSucceeded, normalFailed,
        normalSuccessRate: normalTotal > 0 ? normalSucceeded / normalTotal : 0,
        requestsPerSec: round2(normalTotal / measuredDurationSec) ?? 0,
        totalChunks, chunksPerSec: round2(totalChunks / measuredDurationSec) ?? 0, errorBreakdown,
      },
      latency: { overhead: overheadSampler.summary(), clientTtft: clientTtftSampler.summary(), totalDuration: totalDurationSampler.summary() },
      eventLoop,
      memory,
      slowClients: {
        requested: opts.slowClients,
        connected: slowClientHandles.filter((sc) => sc.connected).length,
        got200: slowClientHandles.filter((sc) => sc.got200).length,
        upstreamBackpressureHits: slowUpstream.filter((s) => s.backpressureHit).length,
        gatewayAutoEvicted: slowClientHandles.filter((sc) => sc.gatewayEvicted).length,
        evictionP50Ms: evictionPct.p50,
        evictionP99Ms: evictionPct.p99,
        sseWriteTimeoutSettingAccepted,
        activeRequestsBeforeForceClose: opts.slowClients > 0 ? activeBeforeForceClose : activeAfterCleanup,
        activeRequestsAfterCleanup: activeAfterCleanup,
      },
      reconciliation,
    };

    const evaluation = evaluateGates(summary, {
      maxOverheadP99Ms: opts.maxOverheadP99Ms,
      maxEventLoopP99Ms: opts.maxEventLoopP99Ms,
      maxRssMb: opts.maxRssMb,
      maxRssSlopeMbPerMin: opts.maxRssSlopeMbPerMin,
    });

    const report = {
      meta: {
        startedAtIso: startedAt.toISOString(), finishedAtIso: new Date().toISOString(),
        mode: isSelfHosted ? 'self-hosted' : 'external-target', targetUrl, gatewayLaunchMode, upstreamServerCount,
        nodeVersion: process.version, platform: process.platform, arch: process.arch, cpuCount: os.cpus().length,
        options: { ...opts, apiKey: opts.apiKey ? '***redacted***' : '', metricsToken: opts.metricsToken ? '***redacted***' : '' },
      },
      ...summary,
      evaluation,
    };

    if (opts.reportJson) {
      const p = path.resolve(process.cwd(), opts.reportJson);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      log(`JSON report written to ${p}`);
    }
    if (opts.reportMd) {
      const p = path.resolve(process.cwd(), opts.reportMd);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, formatMarkdownReport(report), 'utf8');
      log(`Markdown report written to ${p}`);
    }
    return report;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await cleanupAll();
  }
}

async function main() {
  const { help, options } = parseCliArgs(process.argv.slice(2));
  if (help) { printUsage(); process.exit(0); }
  const report = await runSseLoadTest(options);
  console.log(formatTerminalSummary(report));
  process.exit(report.evaluation.exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().catch((err) => {
    console.error(`[load-test-sse] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
