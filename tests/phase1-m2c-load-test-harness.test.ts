import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

interface LoadTestOptions {
  concurrency: number;
  durationSec: number;
  slowClients: number;
  sseWriteTimeoutMs: number;
  targetUrl: string;
  apiKey: string;
  metricsToken: string;
  model: string;
  upstreamTtftMs: number;
  upstreamChunks: number;
  upstreamChunkIntervalMs: number;
  upstreamServers: number;
  warmupSec: number;
  reportJson: string;
  reportMd: string;
  maxOverheadP99Ms: number;
  maxEventLoopP99Ms: number;
  maxRssMb: number;
  maxRssSlopeMbPerMin: number;
  gatewayEntry: string;
  quiet: boolean;
}

interface GateVerdict {
  id: string;
  name: string;
  threshold: string;
  actual: string;
  pass: boolean;
  reason: string;
}

interface LoadTestReport {
  meta: {
    mode: string;
    targetUrl: string;
    gatewayLaunchMode: string;
    upstreamServerCount: number;
    options: LoadTestOptions;
  };
  throughput: {
    measuredDurationSec: number;
    normalTotal: number;
    normalSucceeded: number;
    normalFailed: number;
    normalSuccessRate: number;
    requestsPerSec: number;
    totalChunks: number;
    chunksPerSec: number;
    errorBreakdown: Record<string, number>;
  };
  latency: {
    overhead: {
      count: number;
      minMs: number | null;
      avgMs: number | null;
      p50Ms: number | null;
      p95Ms: number | null;
      p99Ms: number | null;
      maxMs: number | null;
    };
    clientTtft: {
      count: number;
      p50Ms: number | null;
      p95Ms: number | null;
      p99Ms: number | null;
    };
    totalDuration: {
      count: number;
      p50Ms: number | null;
      p95Ms: number | null;
      p99Ms: number | null;
    };
  };
  eventLoop: {
    source: string;
    p50Ms: number | null;
    p95Ms: number | null;
    p99Ms: number | null;
    maxMs: number | null;
    peakWindowP99Ms: number | null;
  };
  memory: {
    initialRssMb: number | null;
    peakRssMb: number | null;
    endRssMb: number | null;
    slopeMbPerMin: number;
    steadyStateSlopeMbPerMin: number;
    leakSuspected: boolean;
    sampleCount: number;
  };
  slowClients: {
    requested: number;
    connected: number;
    got200: number;
    upstreamBackpressureHits: number;
    gatewayAutoEvicted: number;
    evictionP50Ms: number | null;
    evictionP99Ms: number | null;
    activeRequestsBeforeForceClose: number | null;
    activeRequestsAfterCleanup: number | null;
  };
  reconciliation: {
    ledgerZeroSumOk: number | null;
    deadLetterQueueSize: number | null;
  };
  evaluation: {
    overallPass: boolean;
    verdict: 'PASS' | 'FAIL';
    exitCode: 0 | 1;
    gates: GateVerdict[];
  };
}

interface LoadTestModule {
  DEFAULT_OPTIONS: LoadTestOptions;
  parseCliArgs: (argv?: string[]) => { help: boolean; options: LoadTestOptions };
  computePercentiles: (vals: number[]) => {
    p50: number | null;
    p95: number | null;
    p99: number | null;
  };
  computeRssSlopeMbPerMin: (samples: Array<{ tSec: number; rssMb: number }>) => number;
  parsePrometheusMetrics: (text: string) => {
    channelActiveConcurrencyTotal: number;
    channelActiveCountSeen: boolean;
    activeRequestsGauge: number | null;
    eventLoopLagP99Ms: number | null;
    eventLoopLagP95Ms: number | null;
    eventLoopLagP50Ms: number | null;
    rssMb: number | null;
    ledgerZeroSumOk: number | null;
    deadLetterQueueSize: number | null;
  };
  evaluateGates: (
    summary: Omit<LoadTestReport, 'meta' | 'evaluation'>,
    thresholds: {
      maxOverheadP99Ms: number;
      maxEventLoopP99Ms: number;
      maxRssMb: number;
      maxRssSlopeMbPerMin: number;
    },
  ) => LoadTestReport['evaluation'];
  formatMarkdownReport: (report: LoadTestReport) => string;
  formatTerminalSummary: (report: LoadTestReport) => string;
  runSseLoadTest: (options?: Partial<LoadTestOptions>) => Promise<LoadTestReport>;
}

let harness: LoadTestModule;
const tempDirs: string[] = [];
const openServers: http.Server[] = [];

beforeAll(async () => {
  const modUrl = new URL('../scripts/load-test-sse.mjs', import.meta.url).href;
  harness = (await import(modUrl)) as LoadTestModule;
});

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.closeAllConnections?.();
          srv.close(() => resolve());
        }),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePassingSummary(
  overrides: Partial<Omit<LoadTestReport, 'meta' | 'evaluation'>> = {},
): Omit<LoadTestReport, 'meta' | 'evaluation'> {
  return {
    throughput: {
      measuredDurationSec: 30,
      normalTotal: 1500,
      normalSucceeded: 1500,
      normalFailed: 0,
      normalSuccessRate: 1,
      requestsPerSec: 50,
      totalChunks: 30000,
      chunksPerSec: 1000,
      errorBreakdown: {},
    },
    latency: {
      overhead: { count: 1500, minMs: 0.8, avgMs: 3.1, p50Ms: 2.8, p95Ms: 6.4, p99Ms: 9.2, maxMs: 12.1 },
      clientTtft: { count: 1500, p50Ms: 52.8, p95Ms: 56.4, p99Ms: 59.2 },
      totalDuration: { count: 1500, p50Ms: 2050, p95Ms: 2060, p99Ms: 2075 },
    },
    eventLoop: {
      source: 'gateway:/metrics',
      p50Ms: 1.5,
      p95Ms: 5.2,
      p99Ms: 11.4,
      maxMs: 18.2,
      peakWindowP99Ms: 13.8,
    },
    memory: {
      initialRssMb: 90,
      peakRssMb: 245,
      endRssMb: 220,
      slopeMbPerMin: 1.2,
      steadyStateSlopeMbPerMin: 0.4,
      leakSuspected: false,
      sampleCount: 30,
    },
    slowClients: {
      requested: 10,
      connected: 10,
      got200: 10,
      upstreamBackpressureHits: 10,
      gatewayAutoEvicted: 10,
      evictionP50Ms: 4050,
      evictionP99Ms: 4180,
      activeRequestsBeforeForceClose: 0,
      activeRequestsAfterCleanup: 0,
    },
    reconciliation: {
      ledgerZeroSumOk: 1,
      deadLetterQueueSize: 0,
    },
    ...overrides,
  };
}

describe('Phase 1 M2C: 500-Concurrency SSE Load Test Harness', () => {
  it('1. parses CLI defaults, custom overrides, and rejects invalid arguments', () => {
    const def = harness.parseCliArgs([]);
    expect(def.help).toBe(false);
    expect(def.options.concurrency).toBe(500);
    expect(def.options.durationSec).toBe(30);
    expect(def.options.slowClients).toBe(20);
    expect(def.options.maxOverheadP99Ms).toBe(15);
    expect(def.options.maxEventLoopP99Ms).toBe(25);
    expect(def.options.maxRssMb).toBe(512);

    const custom = harness.parseCliArgs([
      '--concurrency',
      '250',
      '--duration',
      '1800',
      '--slow-clients',
      '15',
      '--sse-write-timeout-ms',
      '3500',
      '--max-overhead-p99-ms',
      '12.5',
      '--max-event-loop-p99-ms',
      '20',
      '--max-rss-mb',
      '400',
      '--report-json',
      'tmp/out.json',
      '--report-md',
      'tmp/out.md',
      '--quiet',
    ]);
    expect(custom.options.concurrency).toBe(250);
    expect(custom.options.durationSec).toBe(1800);
    expect(custom.options.slowClients).toBe(15);
    expect(custom.options.sseWriteTimeoutMs).toBe(3500);
    expect(custom.options.maxOverheadP99Ms).toBe(12.5);
    expect(custom.options.maxEventLoopP99Ms).toBe(20);
    expect(custom.options.maxRssMb).toBe(400);
    expect(custom.options.quiet).toBe(true);

    expect(() =>
      harness.parseCliArgs(['--target-url', 'http://127.0.0.1:3456']),
    ).toThrow(/--api-key is required/);
    expect(() => harness.parseCliArgs(['--concurrency', '0'])).toThrow(/Invalid --concurrency/);
    expect(() => harness.parseCliArgs(['--max-rss-mb', 'abc'])).toThrow(/Invalid --max-rss-mb/);
  });

  it('2. computes accurate percentiles, OLS RSS slopes, and parses pre-2A & post-2A Prometheus /metrics', () => {
    const pct = harness.computePercentiles(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(pct.p50).toBe(50);
    expect(pct.p95).toBe(95);
    expect(pct.p99).toBe(99);

    const flatSlope = harness.computeRssSlopeMbPerMin([
      { tSec: 0, rssMb: 120 },
      { tSec: 60, rssMb: 120 },
      { tSec: 120, rssMb: 120 },
    ]);
    expect(flatSlope).toBe(0);

    const leakSlope = harness.computeRssSlopeMbPerMin([
      { tSec: 0, rssMb: 100 },
      { tSec: 60, rssMb: 130 },
      { tSec: 120, rssMb: 160 },
    ]);
    expect(leakSlope).toBe(30);

    // Pre-2A Prometheus metrics (only channel active concurrency)
    const pre2a = harness.parsePrometheusMetrics(`
# HELP flash_studio_channel_active_concurrency Active
flash_studio_channel_active_concurrency{channel_id="ch_1"} 3
flash_studio_channel_active_concurrency{channel_id="ch_2"} 2
`);
    expect(pre2a.channelActiveCountSeen).toBe(true);
    expect(pre2a.channelActiveConcurrencyTotal).toBe(5);
    expect(pre2a.eventLoopLagP99Ms).toBeNull();

    // Post-2A Prometheus metrics (with event loop lag in seconds & RSS bytes)
    const post2a = harness.parsePrometheusMetrics(`
flash_studio_channel_active_concurrency{channel_id="ch_1"} 0
flash_studio_active_requests 0
nodejs_eventloop_lag_p99_seconds 0.0142
process_resident_memory_bytes 268435456
`);
    expect(post2a.channelActiveConcurrencyTotal).toBe(0);
    expect(post2a.activeRequestsGauge).toBe(0);
    expect(post2a.eventLoopLagP99Ms).toBe(14.2);
    expect(post2a.rssMb).toBe(256);

    // Direct ms metric name variant & stat="p99" label variant + reconciliation gauges
    const post2aMs = harness.parsePrometheusMetrics(`
flash_studio_event_loop_lag_ms{stat="p50"} 1.25
flash_studio_event_loop_lag_ms{stat="p95"} 4.5
flash_studio_event_loop_lag_ms{stat="p99"} 8.75
flash_studio_process_rss_bytes 134217728
flash_studio_ledger_zero_sum_ok 1
flash_studio_dead_letter_queue_size 0
`);
    expect(post2aMs.eventLoopLagP50Ms).toBe(1.25);
    expect(post2aMs.eventLoopLagP95Ms).toBe(4.5);
    expect(post2aMs.eventLoopLagP99Ms).toBe(8.75);
    expect(post2aMs.rssMb).toBe(128);
    expect(post2aMs.ledgerZeroSumOk).toBe(1);
    expect(post2aMs.deadLetterQueueSize).toBe(0);
  });

  it('3. evaluates all 5 hard gates accurately across PASS and individual FAIL breaches', () => {
    const thresholds = {
      maxOverheadP99Ms: 15,
      maxEventLoopP99Ms: 25,
      maxRssMb: 512,
      maxRssSlopeMbPerMin: 15,
    };

    const ok = harness.evaluateGates(makePassingSummary(), thresholds);
    expect(ok.overallPass).toBe(true);
    expect(ok.verdict).toBe('PASS');
    expect(ok.exitCode).toBe(0);
    expect(ok.gates).toHaveLength(5);
    expect(ok.gates.every((g) => g.pass)).toBe(true);

    // Gate 1 breach: Overhead P99 >= 15ms
    const failG1 = harness.evaluateGates(
      makePassingSummary({
        latency: {
          ...makePassingSummary().latency,
          overhead: { ...makePassingSummary().latency.overhead, p99Ms: 16.4 },
        },
      }),
      thresholds,
    );
    expect(failG1.overallPass).toBe(false);
    expect(failG1.exitCode).toBe(1);
    expect(failG1.gates[0]?.pass).toBe(false);

    // Gate 2 breach: Event Loop Lag P99 >= 25ms
    const failG2 = harness.evaluateGates(
      makePassingSummary({
        eventLoop: { ...makePassingSummary().eventLoop, p99Ms: 27.5 },
      }),
      thresholds,
    );
    expect(failG2.overallPass).toBe(false);
    expect(failG2.gates[1]?.pass).toBe(false);

    // Gate 3 breach: Peak RSS >= 512MB
    const failG3 = harness.evaluateGates(
      makePassingSummary({
        memory: { ...makePassingSummary().memory, peakRssMb: 520 },
      }),
      thresholds,
    );
    expect(failG3.overallPass).toBe(false);
    expect(failG3.gates[2]?.pass).toBe(false);

    // Gate 4 breach: Slow clients not auto-evicted or residual active slots
    const failG4 = harness.evaluateGates(
      makePassingSummary({
        slowClients: {
          ...makePassingSummary().slowClients,
          gatewayAutoEvicted: 6,
          activeRequestsBeforeForceClose: 4,
        },
      }),
      thresholds,
    );
    expect(failG4.overallPass).toBe(false);
    expect(failG4.gates[3]?.pass).toBe(false);

    // Gate 5 breach: ledger zero-sum drift or non-empty dead-letter queue
    const failG5Drift = harness.evaluateGates(
      makePassingSummary({
        reconciliation: { ledgerZeroSumOk: 0, deadLetterQueueSize: 0 },
      }),
      thresholds,
    );
    expect(failG5Drift.overallPass).toBe(false);
    expect(failG5Drift.exitCode).toBe(1);
    expect(failG5Drift.gates[4]?.pass).toBe(false);

    const failG5Dlq = harness.evaluateGates(
      makePassingSummary({
        reconciliation: { ledgerZeroSumOk: 1, deadLetterQueueSize: 3 },
      }),
      thresholds,
    );
    expect(failG5Dlq.overallPass).toBe(false);
    expect(failG5Dlq.exitCode).toBe(1);
    expect(failG5Dlq.gates[4]?.pass).toBe(false);
  });

  it(
    '4. runs a real self-hosted high-concurrency SSE smoke test against Flash Studio and emits JSON + Markdown reports cleanly',
    async () => {
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2c-smoke-report-'));
      tempDirs.push(outDir);
      const reportJson = path.join(outDir, 'report.json');
      const reportMd = path.join(outDir, 'report.md');

      const report = await harness.runSseLoadTest({
        concurrency: 32,
        durationSec: 3,
        warmupSec: 1,
        slowClients: 0,
        upstreamTtftMs: 25,
        upstreamChunks: 8,
        upstreamChunkIntervalMs: 40,
        reportJson,
        reportMd,
        quiet: true,
      });

      expect(report.meta.mode).toBe('self-hosted');
      expect(report.throughput.normalTotal).toBeGreaterThan(20);
      expect(report.throughput.normalFailed).toBe(0);
      expect(report.throughput.normalSuccessRate).toBe(1);
      expect(report.latency.overhead.p99Ms).not.toBeNull();
      expect(report.eventLoop.p99Ms).not.toBeNull();
      expect(report.eventLoop.source).toBe('gateway:/metrics');
      expect(report.memory.peakRssMb).not.toBeNull();
      expect(report.memory.peakRssMb!).toBeLessThan(512);
      expect(report.slowClients.activeRequestsAfterCleanup).toBe(0);
      expect(report.reconciliation.ledgerZeroSumOk).toBe(1);
      expect(report.reconciliation.deadLetterQueueSize).toBe(0);

      expect(fs.existsSync(reportJson)).toBe(true);
      expect(fs.existsSync(reportMd)).toBe(true);
      const parsedJson = JSON.parse(fs.readFileSync(reportJson, 'utf8')) as LoadTestReport;
      expect(parsedJson.throughput.normalSucceeded).toBe(report.throughput.normalSucceeded);
      const mdContent = fs.readFileSync(reportMd, 'utf8');
      expect(mdContent).toContain('# Flash Studio 500-Concurrency SSE Load Test Report');
      expect(mdContent).toContain('Gateway Overhead P99');
    },
    30_000,
  );

  it(
    '5. injects raw net.Socket TCP Zero-Window slow clients against self-hosted Flash Studio without blocking normal SSE clients',
    async () => {
      const report = await harness.runSseLoadTest({
        concurrency: 16,
        durationSec: 3,
        warmupSec: 1,
        slowClients: 4,
        sseWriteTimeoutMs: 1200,
        upstreamTtftMs: 20,
        upstreamChunks: 8,
        upstreamChunkIntervalMs: 40,
        quiet: true,
      });

      expect(report.slowClients.requested).toBe(4);
      expect(report.slowClients.connected).toBe(4);
      expect(report.slowClients.got200).toBe(4);
      expect(report.slowClients.upstreamBackpressureHits).toBe(4);
      expect(report.slowClients.gatewayAutoEvicted).toBe(4);
      expect(report.slowClients.activeRequestsBeforeForceClose).toBe(0);
      // Normal clients must never be blocked by paused slow clients
      expect(report.throughput.normalTotal).toBeGreaterThan(10);
      expect(report.throughput.normalFailed).toBe(0);
      expect(report.throughput.normalSuccessRate).toBe(1);
      // After teardown cleanup, zero active concurrency slots remain
      expect(report.slowClients.activeRequestsAfterCleanup).toBe(0);
      expect(report.reconciliation.ledgerZeroSumOk).toBe(1);
      expect(report.reconciliation.deadLetterQueueSize).toBe(0);
    },
    30_000,
  );

  it(
    '6. passes all 4 gates (exit 0) in --target-url mode when gateway exposes post-2A /metrics and enforces sseWriteTimeoutMs eviction',
    async () => {
      let activeStreams = 0;

      const mockGateway = http.createServer((req, res) => {
        const url = req.url || '/';
        if (req.method === 'GET' && url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', activeRequests: activeStreams }));
          return;
        }
        if (req.method === 'GET' && url === '/api/stats/overview') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              runtime: { activeRequests: activeStreams },
              channels: [{ id: 'ch_mock', runtime: { activeConcurrency: activeStreams } }],
            }),
          );
          return;
        }
        if (req.method === 'GET' && url === '/api/keys') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ keys: [{ id: 'k1', activeConcurrency: activeStreams }] }));
          return;
        }
        if (req.method === 'GET' && url === '/metrics') {
          res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
          res.end(
            [
              `flash_studio_channel_active_concurrency{channel_id="ch_mock"} ${activeStreams}`,
              `flash_studio_active_requests ${activeStreams}`,
              'flash_studio_event_loop_lag_ms{stat="p99"} 3.45',
              'flash_studio_process_rss_bytes 134217728',
              'flash_studio_ledger_zero_sum_ok 1',
              'flash_studio_dead_letter_queue_size 0',
            ].join('\n') + '\n',
          );
          return;
        }
        if (req.method === 'POST' && url === '/v1/chat/completions') {
          const chunks: Buffer[] = [];
          req.on('data', (c: Buffer) => chunks.push(c));
          req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            activeStreams += 1;
            let released = false;
            const release = () => {
              if (!released) {
                released = true;
                activeStreams = Math.max(0, activeStreams - 1);
              }
            };
            res.on('close', release);
            res.on('finish', release);

            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
            });

            if (body.includes('[LOADTEST_SLOW_CLIENT:')) {
              // Simulate a post-2B gateway that enforces sseWriteTimeoutMs and evicts the stalled client
              res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
              const evictTimer = setTimeout(() => {
                release();
                res.destroy();
              }, 300);
              evictTimer.unref();
              return;
            }

            res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
            res.end('data: [DONE]\n\n');
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => mockGateway.listen(0, '127.0.0.1', resolve));
      openServers.push(mockGateway);
      const port = (mockGateway.address() as AddressInfo).port;
      const targetUrl = `http://127.0.0.1:${port}`;

      const scriptPath = path.resolve(process.cwd(), 'scripts/load-test-sse.mjs');
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          scriptPath,
          '--target-url',
          targetUrl,
          '--api-key',
          'sk-test-external',
          '--concurrency',
          '16',
          '--duration',
          '2',
          '--warmup',
          '0',
          '--slow-clients',
          '3',
          '--sse-write-timeout-ms',
          '800',
          '--upstream-ttft-ms',
          '0',
          '--max-overhead-p99-ms',
          '50',
          '--quiet',
        ],
        { timeout: 20_000 },
      );

      expect(stdout).toContain('Verdict: PASS  (exit=0)');
      expect(stdout).toContain('evicted=3/3');
      expect(stdout).toContain('active(pre/post)=0/0');
      expect(stdout).toContain('src=gateway:/metrics');
    },
    25_000,
  );
});
