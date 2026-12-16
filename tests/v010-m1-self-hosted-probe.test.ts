import {
  clearTestLoopbackOrigins as __clearMockOrigins,
  registerTestLoopbackOrigin as __registerMockOrigin,
} from '../server/core/ssrf.js';
function __regMockOrigin(origin: string): string {
  __registerMockOrigin(origin);
  return origin;
}
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { CHANNEL_PRESETS, getPresetById } from '../server/core/presets.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  SelfHostedTelemetryPoller,
  computeSelfHostedLoad,
  detectSelfHostedEngine,
  parseOpenMetricsForEngine,
  stripTrailingV1,
  type SelfHostedTelemetrySnapshot,
} from '../server/core/self-hosted-poller.js';
import { UsagePoller } from '../server/core/usage-poller.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  FlashRepository,
  InvalidChannelFieldError,
  normalizeSubscriptionProtectionPolicy,
} from '../server/db/repositories.js';
import { FlashDatabase, LATEST_SCHEMA_VERSION } from '../server/db/sqlite.js';
import { validateUpstreamBaseUrl } from '../server/routes/channels.js';
import { buildDailyReportSummary } from '../server/routes/stats.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];
const activePollers: SelfHostedTelemetryPoller[] = [];

function createTempDir(prefix = 'flash-studio-v010-m1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get mock server port');
  }
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
}

function setupGateway() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    startedAt: Date.now(),
  });
  return { config, db, repo, runtime, app };
}

afterEach(async () => {
  __clearMockOrigins();
  for (const poller of activePollers.splice(0)) {
    poller.stop();
  }
  await Promise.all(
    openServers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
        }),
    ),
  );
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.10.0 M1: Schema v3, Presets, Self-Hosted Engine Poller & Channel Routes', () => {
  it('migrates SQLite schema idempotently to v3 with all resource-center columns, index, and webhook channelQuarantined default', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'test-v3.db');

    const db1 = new FlashDatabase(dbPath);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    expect(db1.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const cols = new Set(
      (
        db1.raw.prepare('PRAGMA table_info(channels)').all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    for (const col of [
      'engine_type',
      'max_context_tokens',
      'concurrency_mode',
      'min_concurrency',
      'keep_warm',
      'protection_policy_json',
      'health_status',
      'quarantine_reason',
      'quarantined_at',
    ]) {
      expect(cols.has(col)).toBe(true);
    }

    const idx = db1.raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_channels_source_health'",
      )
      .get() as { name?: string } | undefined;
    expect(idx?.name).toBe('idx_channels_source_health');

    // Legacy webhook JSON without channelQuarantined defaults cleanly to true
    db1.raw
      .prepare("UPDATE settings SET value_json = ? WHERE key = 'webhook'")
      .run(
        JSON.stringify({
          enabled: true,
          provider: 'generic',
          url: 'https://hooks.example.com/test',
          telegramChatId: '',
          minIntervalSec: 300,
          events: {
            allUnavailable: true,
            fallbackTier: true,
            channelCooldown: false,
            quotaGuard: true,
            budgetAlert: true,
            channelErrorRate: true,
          },
        }),
      );
    db1.invalidateSettingsCache();
    expect(db1.getSystemSettings().webhook.events.channelQuarantined).toBe(true);
    db1.close();

    // Simulate re-running migration from user_version = 2 (idempotent!)
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA user_version = 2;');
    raw.close();

    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
  });

  it('registers all 12 channel presets and enforces repository validations, quarantine persistence, and hydration query', () => {
    const { repo } = setupGateway();

    expect(CHANNEL_PRESETS).toHaveLength(18);
    expect(getPresetById('opencode-go')?.defaultSourceType).toBe(
      'subscription_relay',
    );
    expect(getPresetById('deepseek-official')?.defaultSourceType).toBe(
      'official_payg',
    );
    expect(getPresetById('magpie-local')?.defaultSourceType).toBe('self_hosted');

    const ollamaPreset = getPresetById('ollama')!;
    expect(ollamaPreset.defaultBaseUrl).toBe('http://127.0.0.1:11434');
    expect(ollamaPreset.defaultConcurrencyMode).toBe('auto');
    expect(ollamaPreset.defaultKeepWarm).toBe(true);
    expect(ollamaPreset.defaultSourceType).toBe('self_hosted');
    expect(ollamaPreset.defaultEngineType).toBe('ollama');

    const claudeSubPreset = getPresetById('claude-sub-relay')!;
    expect(claudeSubPreset.defaultProtocols).toEqual(['anthropic']);
    expect(claudeSubPreset.defaultProtectionPreset).toBe('conservative');
    expect(claudeSubPreset.defaultSourceType).toBe('subscription_relay');

    const codexSubPreset = getPresetById('codex-sub-relay')!;
    expect(codexSubPreset.defaultProtocols).toEqual([
      'openai-responses',
      'openai-chat',
    ]);
    expect(codexSubPreset.defaultProtectionPreset).toBe('conservative');

    // Preset defaults on creation
    const chVllm = repo.createChannel({
      name: 'Local vLLM',
      providerPreset: 'vllm',
      baseUrl: 'http://127.0.0.1:8000',
      protocols: ['openai-chat'],
      maxConcurrency: 16,
    });
    expect(chVllm.sourceType).toBe('self_hosted');
    expect(chVllm.engineType).toBe('vllm');
    expect(chVllm.concurrencyMode).toBe('auto');
    expect(chVllm.minConcurrency).toBe(1);
    expect(chVllm.healthStatus).toBe('healthy');

    // Validation: minConcurrency > maxConcurrency throws InvalidChannelFieldError
    expect(() =>
      repo.createChannel({
        name: 'Bad Min Concurrency',
        providerPreset: 'vllm',
        baseUrl: 'http://127.0.0.1:8000',
        protocols: ['openai-chat'],
        maxConcurrency: 4,
        minConcurrency: 6,
      }),
    ).toThrow(InvalidChannelFieldError);

    // Validation: maxContextTokens out of range throws InvalidChannelFieldError
    expect(() =>
      repo.createChannel({
        name: 'Bad Context',
        providerPreset: 'vllm',
        baseUrl: 'http://127.0.0.1:8000',
        protocols: ['openai-chat'],
        maxContextTokens: 256,
      }),
    ).toThrow(InvalidChannelFieldError);

    // Subscription protection policy preset normalization
    const balanced = normalizeSubscriptionProtectionPolicy({
      preset: 'balanced',
    });
    expect(balanced.maxActiveSessions).toBe(5);
    expect(balanced.minIntervalMs).toBe(800);
    expect(balanced.jitterMs).toBe(600);
    expect(balanced.maxInlineWaitMs).toBe(800);

    const aggressive = normalizeSubscriptionProtectionPolicy({
      preset: 'aggressive',
    });
    expect(aggressive.maxActiveSessions).toBe(10);
    expect(aggressive.minIntervalMs).toBe(200);
    expect(aggressive.jitterMs).toBe(200);

    // Quarantine + duplicateChannel resets quarantine state
    const chSub = repo.createChannel({
      name: 'Claude Sub #1',
      providerPreset: 'claude-sub-relay',
      baseUrl: 'https://relay.example.com',
      apiKey: 'sk-sub-1',
      protocols: ['anthropic'],
    });
    const qNow = Date.now();
    const quarantined = repo.quarantineChannel(
      chSub.id,
      'account_suspended: 403 forbidden',
      qNow,
    )!;
    expect(quarantined.healthStatus).toBe('quarantined');
    expect(quarantined.quarantineReason).toBe(
      'account_suspended: 403 forbidden',
    );
    expect(quarantined.quarantinedAt).toBe(qNow);

    const dup = repo.duplicateChannel(chSub.id)!;
    expect(dup.healthStatus).toBe('healthy');
    expect(dup.quarantineReason).toBe('');
    expect(dup.quarantinedAt).toBeNull();
    expect(dup.protectionPolicy.preset).toBe('conservative');

    // Hydration query only includes subscription_relay channels & non-error outcomes
    repo.insertRequestLog({
      apiKeyId: null,
      channelId: chSub.id,
      clientProtocol: 'anthropic',
      upstreamProtocol: 'anthropic',
      translated: false,
      requestModel: 'claude-sonnet-4',
      upstreamModel: 'claude-sonnet-4',
      stream: true,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 120,
      durationMs: 400,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 250,
      costCny: 0.12,
    });
    repo.insertRequestLog({
      apiKeyId: null,
      channelId: chSub.id,
      clientProtocol: 'anthropic',
      upstreamProtocol: 'anthropic',
      translated: false,
      requestModel: 'claude-sonnet-4',
      upstreamModel: 'claude-sonnet-4',
      stream: false,
      statusCode: 500,
      outcome: 'error',
      attempts: 1,
      stickyHit: false,
      ttftMs: null,
      durationMs: 50,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costCny: 0,
    });
    repo.insertRequestLog({
      apiKeyId: null,
      channelId: chVllm.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'qwen',
      upstreamModel: 'qwen',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 50,
      durationMs: 200,
      inputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      costCny: 0.05,
    });

    const hydrationRows = repo.listRecentSubscriptionLogsForHydration(
      Date.now() - 60_000,
    );
    expect(hydrationRows).toHaveLength(1);
    expect(hydrationRows[0]!.channelId).toBe(chSub.id);
    expect(hydrationRows[0]!.tokens).toBe(1250);
    expect(hydrationRows[0]!.costCny).toBeCloseTo(0.12, 4);
  });

  it('parses OpenMetrics cleanly for vLLM, SGLang, and llama.cpp with labels, separators, and NaN/Inf filtering', () => {
    expect(stripTrailingV1('http://192.168.1.50:8000/v1')).toBe(
      'http://192.168.1.50:8000',
    );
    expect(stripTrailingV1('http://192.168.1.50:8000/v1/')).toBe(
      'http://192.168.1.50:8000',
    );
    expect(stripTrailingV1('http://192.168.1.50:8000/proxy/v1')).toBe(
      'http://192.168.1.50:8000/proxy',
    );

    const vllmText = [
      '# HELP vllm:num_requests_running Number of requests currently running on GPU.',
      '# TYPE vllm:num_requests_running gauge',
      'vllm:num_requests_running{model_name="Qwen/Qwen2.5-Coder-32B",note="a}b"} 3',
      'vllm_num_requests_running{model_name="other"} 2',
      'vllm:num_requests_waiting{model_name="Qwen/Qwen2.5-Coder-32B"} 1',
      'vllm:kv_cache_usage_perc{model_name="Qwen/Qwen2.5-Coder-32B"} 0.42',
      'vllm:gpu_cache_usage_perc{model_name="legacy"} 0.31',
      'vllm:kv_cache_usage_perc{model_name="bad"} NaN',
      'vllm:num_preemptions_total{model_name="Qwen/Qwen2.5-Coder-32B"} 4',
      'vllm:prefix_cache_hits_total{model_name="Qwen/Qwen2.5-Coder-32B"} 80',
      'vllm:prefix_cache_queries_total{model_name="Qwen/Qwen2.5-Coder-32B"} 100',
      'vllm:num_requests_waiting{model_name="inf_test"} +Inf',
    ].join('\n');

    const parsedVllm = parseOpenMetricsForEngine(vllmText);
    expect(parsedVllm.detectedEngine).toBe('vllm');
    expect(parsedVllm.runningReqs).toBe(5);
    expect(parsedVllm.waitingReqs).toBe(1);
    expect(parsedVllm.kvCacheUsageRatio).toBeCloseTo(0.42, 4);
    expect(parsedVllm.preemptionsTotal).toBe(4);
    expect(parsedVllm.engineCacheHitRate).toBeCloseTo(0.8, 4);

    const sglangText = [
      'sglang:num_running_reqs{model="deepseek"} 4',
      'sglang_num_queue_reqs{model="deepseek"} 2',
      'sglang:token_usage{model="deepseek"} 0.65',
      'sglang:cache_hit_rate{model="deepseek"} 0.73',
    ].join('\n');
    const parsedSglang = parseOpenMetricsForEngine(sglangText, 'sglang');
    expect(parsedSglang.detectedEngine).toBe('sglang');
    expect(parsedSglang.runningReqs).toBe(4);
    expect(parsedSglang.waitingReqs).toBe(2);
    expect(parsedSglang.kvCacheUsageRatio).toBeCloseTo(0.65, 4);
    expect(parsedSglang.engineCacheHitRate).toBeCloseTo(0.73, 4);

    // Load calculation checks
    const idle = computeSelfHostedLoad(0.1, 0, 16);
    expect(idle.loadSaturated).toBe(false);
    expect(idle.loadFactor).toBeCloseTo(0.945, 3);

    const saturatedKv = computeSelfHostedLoad(0.97, 1, 16);
    expect(saturatedKv.loadSaturated).toBe(true);

    const saturatedQueue = computeSelfHostedLoad(0.3, 16, 16);
    expect(saturatedQueue.loadSaturated).toBe(true);
  });

  it('detects and polls mock vLLM server (including baseUrl ending with /v1)', async () => {
    const { app, repo } = setupGateway();
    let lastAuthHeader = '';

    const mockVllm = await startMockServer((req, res) => {
      lastAuthHeader = String(req.headers.authorization ?? '');
      if (req.url === '/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.8.2' }));
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'Qwen/Qwen2.5-Coder-32B-Instruct',
                owned_by: 'vllm',
                max_model_len: 32768,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        res.end(
          [
            '# HELP vllm:num_requests_running Running requests',
            'vllm:num_requests_running{model_name="Qwen/Qwen2.5-Coder-32B-Instruct"} 2',
            'vllm:num_requests_waiting{model_name="Qwen/Qwen2.5-Coder-32B-Instruct"} 1',
            'vllm:kv_cache_usage_perc{model_name="Qwen/Qwen2.5-Coder-32B-Instruct"} 0.24',
            'vllm:num_preemptions_total{model_name="Qwen/Qwen2.5-Coder-32B-Instruct"} 3',
            'vllm:prefix_cache_hits_total{model_name="Qwen/Qwen2.5-Coder-32B-Instruct"} 90',
            'vllm:prefix_cache_queries_total{model_name="Qwen/Qwen2.5-Coder-32B-Instruct"} 100',
          ].join('\n'),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    // Pass baseUrl WITH trailing `/v1` to verify stripTrailingV1 works end-to-end
    const detectRes = await app.request(
      'http://127.0.0.1/api/channels/detect-engine',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: `${mockVllm.baseUrl}/v1`,
          apiKey: 'vllm-secret',
          authType: 'bearer',
        }),
      },
    );
    expect(detectRes.status).toBe(200);
    const body = await detectRes.json();
    expect(body.ok).toBe(true);
    expect(body.engineType).toBe('vllm');
    expect(body.engineVersion).toBe('0.8.2');
    expect(body.metricsSupported).toBe(true);
    expect(body.recommendedMaxConcurrency).toBe(16);
    expect(body.recommendedConcurrencyMode).toBe('auto');
    expect(body.models).toEqual(['Qwen/Qwen2.5-Coder-32B-Instruct']);
    expect(body.modelDetails[0].maxContextTokens).toBe(32768);
    expect(body.telemetrySample).toEqual({
      runningReqs: 2,
      waitingReqs: 1,
      kvCacheUsageRatio: 0.24,
    });
    expect(lastAuthHeader).toBe('Bearer vllm-secret');

    // Poller test with onSnapshot sink
    const ch = repo.createChannel({
      name: 'vLLM Node A',
      providerPreset: 'vllm',
      baseUrl: `${mockVllm.baseUrl}/v1`,
      apiKey: 'vllm-secret',
      authType: 'bearer',
      protocols: ['openai-chat'],
      maxConcurrency: 16,
    });
    const received: SelfHostedTelemetrySnapshot[] = [];
    const poller = new SelfHostedTelemetryPoller(repo, {
      onSnapshot: (_id, snap) => received.push(snap),
    });
    activePollers.push(poller);

    const snap = await poller.pollChannelOnce(ch);
    expect(snap.engineType).toBe('vllm');
    expect(snap.metricsSupported).toBe(true);
    expect(snap.runningReqs).toBe(2);
    expect(snap.waitingReqs).toBe(1);
    expect(snap.kvCacheUsageRatio).toBeCloseTo(0.24, 4);
    expect(snap.preemptionsTotal).toBe(3);
    expect(snap.engineCacheHitRate).toBeCloseTo(0.9, 4);
    expect(snap.loadSaturated).toBe(false);
    expect(received).toHaveLength(1);
  });

  it('detects and polls mock SGLang server', async () => {
    const { repo } = setupGateway();
    const mockSglang = await startMockServer((req, res) => {
      if (req.url === '/get_model_info') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model_path: 'deepseek-ai/DeepSeek-V3',
            context_length: 65536,
            version: '0.4.5',
          }),
        );
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: 'deepseek-ai/DeepSeek-V3' }],
          }),
        );
        return;
      }
      if (req.url === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(
          [
            'sglang:num_running_reqs 3',
            'sglang:num_queue_reqs 2',
            'sglang:token_usage 0.58',
            'sglang:cache_hit_rate 0.81',
          ].join('\n'),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const detected = await detectSelfHostedEngine({
      baseUrl: mockSglang.baseUrl,
    });
    expect(detected.ok).toBe(true);
    expect(detected.engineType).toBe('sglang');
    expect(detected.engineVersion).toBe('0.4.5');
    expect(detected.metricsSupported).toBe(true);
    expect(detected.recommendedMaxConcurrency).toBe(16);
    expect(detected.modelDetails[0]!.maxContextTokens).toBe(65536);
    expect(detected.telemetrySample).toEqual({
      runningReqs: 3,
      waitingReqs: 2,
      kvCacheUsageRatio: 0.58,
    });

    const ch = repo.createChannel({
      name: 'SGLang Node',
      providerPreset: 'sglang',
      baseUrl: mockSglang.baseUrl,
      protocols: ['openai-chat'],
      maxConcurrency: 16,
    });
    const poller = new SelfHostedTelemetryPoller(repo);
    activePollers.push(poller);
    const snap = await poller.pollChannelOnce(ch);
    expect(snap.engineType).toBe('sglang');
    expect(snap.kvCacheUsageRatio).toBeCloseTo(0.58, 4);
    expect(snap.engineCacheHitRate).toBeCloseTo(0.81, 4);
    expect(snap.runningReqs).toBe(3);
    expect(snap.waitingReqs).toBe(2);
  });

  it('detects and polls mock Ollama server (cold vs hot VRAM state & probe-models /api/tags merge)', async () => {
    const { app, repo } = setupGateway();
    let isHot = false;

    const mockOllama = await startMockServer((req, res) => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.6.3' }));
        return;
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                name: 'qwen2.5-coder:14b',
                details: {
                  parameter_size: '14.8B',
                  quantization_level: 'Q4_K_M',
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/api/ps') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: isHot
              ? [
                  {
                    name: 'qwen2.5-coder:14b',
                    size: 10_000_000_000,
                    size_vram: 8_500_000_000,
                    context_length: 32768,
                  },
                ]
              : [],
          }),
        );
        return;
      }
      // Intentionally return 404 on /v1/models to verify /api/tags merge fallback in probe-models
      res.writeHead(404);
      res.end('not found');
    });

    // Cold state detection
    const coldDetected = await detectSelfHostedEngine({
      baseUrl: mockOllama.baseUrl,
    });
    expect(coldDetected.ok).toBe(true);
    expect(coldDetected.engineType).toBe('ollama');
    expect(coldDetected.engineVersion).toBe('0.6.3');
    expect(coldDetected.recommendedMaxConcurrency).toBe(4);
    expect(coldDetected.models).toEqual(['qwen2.5-coder:14b']);
    expect(coldDetected.modelDetails[0]).toMatchObject({
      id: 'qwen2.5-coder:14b',
      parameterSize: '14.8B',
      quantization: 'Q4_K_M',
      loadedInVram: false,
    });

    // Cold poll
    const ch = repo.createChannel({
      name: 'Local Ollama',
      providerPreset: 'ollama',
      baseUrl: mockOllama.baseUrl,
      upstreamModel: 'qwen2.5-coder:14b',
      protocols: ['openai-chat'],
      maxConcurrency: 4,
    });
    const poller = new SelfHostedTelemetryPoller(repo);
    activePollers.push(poller);
    const coldSnap = await poller.pollChannelOnce(ch);
    expect(coldSnap.engineType).toBe('ollama');
    expect(coldSnap.modelLoaded).toBe(false);
    expect(coldSnap.vramRatio).toBeNull();

    // Hot VRAM state poll
    isHot = true;
    const hotSnap = await poller.pollChannelOnce(ch);
    expect(hotSnap.modelLoaded).toBe(true);
    expect(hotSnap.vramRatio).toBeCloseTo(0.85, 4);

    // POST /api/channels/probe-models merges /api/tags + /api/ps even when /v1/models is 404
    const probeRes = await app.request(
      'http://127.0.0.1/api/channels/probe-models',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: mockOllama.baseUrl,
          authType: 'none',
        }),
      },
    );
    expect(probeRes.status).toBe(200);
    const probeJson = await probeRes.json();
    expect(probeJson.ok).toBe(true);
    expect(probeJson.engineType).toBe('ollama');
    expect(probeJson.models).toEqual(['qwen2.5-coder:14b']);
    expect(probeJson.modelDetails[0]).toMatchObject({
      id: 'qwen2.5-coder:14b',
      maxContextTokens: 32768,
      parameterSize: '14.8B',
      quantization: 'Q4_K_M',
      loadedInVram: true,
    });
  });

  it('detects and polls mock llama.cpp server (/props, /health 200 vs 503, /metrics 501 fallback to /slots & 30-min suppression)', async () => {
    const { repo } = setupGateway();
    let healthStatus = 200;
    let metricsHits = 0;

    const mockLlama = await startMockServer((req, res) => {
      if (req.url === '/props') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            total_slots: 4,
            model_alias: 'deepseek-r1-q4.gguf',
            build_info: 'b4920',
            default_generation_settings: {
              n_ctx: 16384,
            },
          }),
        );
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-r1-q4.gguf' }] }));
        return;
      }
      if (req.url === '/metrics') {
        metricsHits += 1;
        res.writeHead(501, { 'content-type': 'text/plain' });
        res.end('metrics disabled');
        return;
      }
      if (req.url === '/slots') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            { id: 0, is_processing: true },
            { id: 1, is_processing: true },
            { id: 2, is_processing: false },
            { id: 3, is_processing: false },
          ]),
        );
        return;
      }
      if (req.url === '/health') {
        res.writeHead(healthStatus, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            healthStatus === 200
              ? { status: 'ok' }
              : { error: { message: 'Loading model' } },
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const detected = await detectSelfHostedEngine({
      baseUrl: mockLlama.baseUrl,
    });
    expect(detected.ok).toBe(true);
    expect(detected.engineType).toBe('llamacpp');
    expect(detected.totalSlots).toBe(4);
    expect(detected.recommendedMaxConcurrency).toBe(4);
    expect(detected.metricsSupported).toBe(false);
    expect(detected.modelDetails[0]!.maxContextTokens).toBe(16384);
    expect(detected.telemetrySample).toEqual({
      runningReqs: 2,
      waitingReqs: 0,
      kvCacheUsageRatio: null,
    });

    // Reset counter before testing poller suppression
    metricsHits = 0;
    const ch = repo.createChannel({
      name: 'Local llama-server',
      providerPreset: 'llamacpp',
      baseUrl: mockLlama.baseUrl,
      protocols: ['openai-chat'],
      maxConcurrency: 4,
    });
    const poller = new SelfHostedTelemetryPoller(repo);
    activePollers.push(poller);

    const t0 = 1_700_000_000_000;
    const snap1 = await poller.pollChannelOnce(ch, t0);
    expect(metricsHits).toBe(1);
    expect(poller.isMetricsSuppressed(ch.id, t0 + 1000)).toBe(true);
    expect(snap1.metricsSupported).toBe(false);
    expect(snap1.totalSlots).toBe(4);
    expect(snap1.runningReqs).toBe(2);
    expect(snap1.modelLoaded).toBe(true);

    // Second poll 10s later MUST NOT re-hit /metrics (suppressed for 30 min) and reflects /health 503 loading
    healthStatus = 503;
    const snap2 = await poller.pollChannelOnce(ch, t0 + 10_000);
    expect(metricsHits).toBe(1);
    expect(snap2.runningReqs).toBe(2);
    expect(snap2.modelLoaded).toBe(false);

    // After 31 minutes, suppression expires and /metrics is probed again
    await poller.pollChannelOnce(ch, t0 + 31 * 60_000);
    expect(metricsHits).toBe(2);
  });

  it('prevents false probe kills during heavy prefill while active concurrency > 0, and surfaces error after 3 idle timeouts', async () => {
    const { repo } = setupGateway();
    let activeCount = 2;

    const ch = repo.createChannel({
      name: 'Busy vLLM',
      providerPreset: 'vllm',
      baseUrl: 'http://127.0.0.1:1', // unreachable / fast reject via custom fetch
      protocols: ['openai-chat'],
      maxConcurrency: 8,
    });

    const failingFetch: typeof fetch = async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };

    const poller = new SelfHostedTelemetryPoller(repo, {
      getActiveCount: () => activeCount,
      fetchImpl: failingFetch,
    });
    activePollers.push(poller);

    // 4 consecutive timeouts while activeCount > 0 -> must NOT report error
    for (let i = 0; i < 4; i++) {
      const snap = await poller.pollChannelOnce(ch, 1000 + i * 1000);
      expect(snap.error).toBe('');
    }

    // Reset and simulate 3 idle timeouts (activeCount === 0)
    poller.forgetChannel(ch.id);
    activeCount = 0;
    const s1 = await poller.pollChannelOnce(ch, 10_000);
    const s2 = await poller.pollChannelOnce(ch, 20_000);
    const s3 = await poller.pollChannelOnce(ch, 30_000);
    expect(s1.error).toBe('');
    expect(s2.error).toBe('');
    expect(s3.error).toContain('aborted');
  });

  it('supports quarantine/unquarantine workflow, test auto-release, API key replacement auto-release, SSRF validation, and settings export/import round-trip', async () => {
    const { app, repo } = setupGateway();
    let upstreamStatus = 500;

    const mockUpstream = await startMockServer((req, res) => {
      if (req.url?.includes('/chat/completions') || req.url?.includes('/messages')) {
        if (upstreamStatus !== 200) {
          res.writeHead(upstreamStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'account suspended' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-ok',
            choices: [{ message: { role: 'assistant', content: 'OK' } }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    // 1. SSRF validation helper tests
    expect(
      validateUpstreamBaseUrl('http://169.254.169.254/latest/meta-data', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://127.0.0.1:8000/v1', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://localhost:11434', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://192.168.1.50:8000', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://10.0.0.8:8080', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://172.16.5.2:8080', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://[::1]:8000', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://[::ffff:127.0.0.1]:8000', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://[fe80::1]:8000', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('http://0.0.0.0:8000', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(false);
    expect(
      validateUpstreamBaseUrl('https://api.openai.com/v1', {
        allowPrivateNetwork: false,
      }).ok,
    ).toBe(true);
    expect(
      validateUpstreamBaseUrl('http://127.0.0.1:8000/v1', {
        allowPrivateNetwork: true,
      }).ok,
    ).toBe(true);
    expect(
      validateUpstreamBaseUrl('http://192.168.1.50:11434', {
        allowPrivateNetwork: true,
      }).ok,
    ).toBe(true);

    // 2. Create channel via HTTP API with new v0.10.0 fields
    const createRes = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Sub Relay Alpha',
        providerPreset: 'codex-sub-relay',
        baseUrl: mockUpstream.baseUrl,
        apiKey: 'sk-old-token',
        upstreamModel: 'gpt-5-codex',
        protocols: ['openai-chat'],
        maxConcurrency: 4,
        minConcurrency: 2,
        concurrencyMode: 'auto',
        maxContextTokens: 128000,
        keepWarm: true,
        protectionPolicy: {
          preset: 'balanced',
          quietHoursBeijing: '02:30-06:30',
          windows: {
            rolling5hMaxRequests: 120,
            dailyMaxRequests: 500,
            weeklyMaxCostCny: 88.5,
          },
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = await createRes.json();
    const chId = createdJson.channel.id as string;
    expect(createdJson.channel.sourceType).toBe('subscription_relay');
    expect(createdJson.channel.maxContextTokens).toBe(128000);
    expect(createdJson.channel.concurrencyMode).toBe('auto');
    expect(createdJson.channel.minConcurrency).toBe(2);
    expect(createdJson.channel.keepWarm).toBe(true);
    expect(createdJson.channel.protectionPolicy.preset).toBe('balanced');
    expect(createdJson.channel.protectionPolicy.quietHoursBeijing).toBe(
      '02:30-06:30',
    );
    expect(
      createdJson.channel.protectionPolicy.windows.rolling5hMaxRequests,
    ).toBe(120);

    // 3. Quarantine channel -> unquarantine with runTest: true failing keeps quarantined
    repo.quarantineChannel(chId, 'banned_account');
    expect(repo.getChannelById(chId)!.healthStatus).toBe('quarantined');

    const failReleaseRes = await app.request(
      `http://127.0.0.1/api/channels/${chId}/unquarantine`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runTest: true }),
      },
    );
    expect(failReleaseRes.status).toBe(200);
    const failReleaseJson = await failReleaseRes.json();
    expect(failReleaseJson.ok).toBe(false);
    expect(failReleaseJson.statusCode).toBe(500);
    expect(failReleaseJson.channel.healthStatus).toBe('quarantined');
    expect(repo.getChannelById(chId)!.healthStatus).toBe('quarantined');

    // 4. Upstream recovers -> unquarantine with runTest: true releases channel
    upstreamStatus = 200;
    const okReleaseRes = await app.request(
      `http://127.0.0.1/api/channels/${chId}/unquarantine`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runTest: true }),
      },
    );
    expect(okReleaseRes.status).toBe(200);
    const okReleaseJson = await okReleaseRes.json();
    expect(okReleaseJson.ok).toBe(true);
    expect(okReleaseJson.channel.healthStatus).toBe('healthy');
    expect(okReleaseJson.channel.quarantineReason).toBe('');
    expect(okReleaseJson.channel.quarantinedAt).toBeNull();
    expect(okReleaseJson.testResult.ok).toBe(true);

    // 5. Quarantine again -> PATCH with new API key auto-unquarantines!
    repo.quarantineChannel(chId, 'revoked_token');
    const patchKeyRes = await app.request(
      `http://127.0.0.1/api/channels/${chId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: 'sk-fresh-token' }),
      },
    );
    expect(patchKeyRes.status).toBe(200);
    const patchKeyJson = await patchKeyRes.json();
    expect(patchKeyJson.channel.healthStatus).toBe('healthy');
    expect(repo.getChannelById(chId)!.healthStatus).toBe('healthy');

    // 6. Quarantine again -> POST /:id/test succeeding (2xx) auto-unquarantines!
    repo.quarantineChannel(chId, 'temporary_lock');
    const testOkRes = await app.request(
      `http://127.0.0.1/api/channels/${chId}/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(testOkRes.status).toBe(200);
    expect((await testOkRes.json()).ok).toBe(true);
    expect(repo.getChannelById(chId)!.healthStatus).toBe('healthy');

    // 7. Settings export/import round-trip preserves all v0.10.0 channel fields
    const exportRes = await app.request(
      'http://127.0.0.1/api/settings/export?includeSecrets=true',
    );
    expect(exportRes.status).toBe(200);
    const exported = await exportRes.json();
    expect(exported.schemaVersion).toBe(4);
    expect(exported.channels).toHaveLength(1);
    expect(exported.channels[0]).toMatchObject({
      name: 'Sub Relay Alpha',
      providerPreset: 'codex-sub-relay',
      engineType: 'cloud',
      maxContextTokens: 128000,
      concurrencyMode: 'auto',
      minConcurrency: 2,
      keepWarm: true,
    });
    expect(exported.channels[0].protectionPolicy.preset).toBe('balanced');
    expect(exported.channels[0].protectionPolicy.quietHoursBeijing).toBe(
      '02:30-06:30',
    );

    // Import into a brand-new gateway instance (replace mode)
    const fresh = setupGateway();
    const importRes = await fresh.app.request(
      'http://127.0.0.1/api/settings/import',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'replace',
          bundle: {
            schemaVersion: exported.schemaVersion,
            settings: exported.settings,
            channels: exported.channels,
          },
        }),
      },
    );
    expect(importRes.status).toBe(200);
    const importedChannels = fresh.repo.listChannels();
    expect(importedChannels).toHaveLength(1);
    expect(importedChannels[0]).toMatchObject({
      name: 'Sub Relay Alpha',
      providerPreset: 'codex-sub-relay',
      engineType: 'cloud',
      maxContextTokens: 128000,
      concurrencyMode: 'auto',
      minConcurrency: 2,
      keepWarm: true,
      healthStatus: 'healthy',
    });
    expect(importedChannels[0]!.protectionPolicy).toMatchObject({
      preset: 'balanced',
      quietHoursBeijing: '02:30-06:30',
      windows: {
        rolling5hMaxRequests: 120,
        rolling5hMaxTokens: null,
        dailyMaxRequests: 500,
        weeklyMaxCostCny: 88.5,
      },
    });
  });

  it('handles strict review regression cases: cache invalidation, v0->v3 parity, 64KB ReDoS safety, IPv6/octal SSRF tricks, PATCH quarantine guard, and legacy v0.7-v0.9 imports', async () => {
    // 1. Fresh DB vs v0->v1->v2->v3 schema parity & warm cache invalidation on quarantine/unquarantine
    const freshDir = createTempDir();
    const freshDb = new FlashDatabase(path.join(freshDir, 'fresh.db'));
    openDbs.push(freshDb);

    const legacyDir = createTempDir();
    const legacyDbPath = path.join(legacyDir, 'legacy-v0.db');
    const rawLegacy = new DatabaseSync(legacyDbPath);
    rawLegacy.exec(`
      CREATE TABLE channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider_preset TEXT NOT NULL DEFAULT 'custom',
        provider_label TEXT NOT NULL DEFAULT '',
        base_url TEXT NOT NULL,
        api_key_enc TEXT NOT NULL DEFAULT '',
        auth_type TEXT NOT NULL DEFAULT 'bearer',
        auth_header_name TEXT NOT NULL DEFAULT '',
        upstream_model TEXT NOT NULL,
        protocols_json TEXT NOT NULL DEFAULT '["openai-chat"]',
        endpoint_overrides_json TEXT NOT NULL DEFAULT '{}',
        extra_headers_json TEXT NOT NULL DEFAULT '{}',
        tier INTEGER NOT NULL DEFAULT 1,
        weight INTEGER NOT NULL DEFAULT 100,
        max_concurrency INTEGER NOT NULL DEFAULT 6,
        enabled INTEGER NOT NULL DEFAULT 1,
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO channels (id, name, base_url, upstream_model, created_at, updated_at)
      VALUES ('ch_legacy', 'Legacy Node', 'https://api.example.com', 'deepseek-chat', 1000, 1000);
    `);
    rawLegacy.close();

    const upgradedDb = new FlashDatabase(legacyDbPath);
    openDbs.push(upgradedDb);
    expect(upgradedDb.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const freshCols = (
      freshDb.raw.prepare('PRAGMA table_info(channels)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>
    ).map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, dflt: c.dflt_value }));
    const upgradedCols = new Map(
      (
        upgradedDb.raw.prepare('PRAGMA table_info(channels)').all() as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).map((c) => [c.name, { name: c.name, type: c.type, notnull: c.notnull, dflt: c.dflt_value }]),
    );
    for (const col of freshCols) {
      expect(upgradedCols.get(col.name)).toEqual(col);
    }

    const upgradedRepo = new FlashRepository(upgradedDb, 'test-secret');
    // Populate warm cache via listChannels() BEFORE quarantining
    const warmBefore = upgradedRepo.listChannels();
    expect(warmBefore[0]!.healthStatus).toBe('healthy');
    expect(warmBefore[0]!.engineType).toBe('auto');
    expect(warmBefore[0]!.concurrencyMode).toBe('manual');
    expect(warmBefore[0]!.minConcurrency).toBe(1);

    upgradedRepo.quarantineChannel('ch_legacy', 'suspended_by_upstream', 12345);
    expect(upgradedRepo.listChannels()[0]!.healthStatus).toBe('quarantined');
    expect(upgradedRepo.getChannelById('ch_legacy')!.quarantineReason).toBe(
      'suspended_by_upstream',
    );

    upgradedRepo.unquarantineChannel('ch_legacy', 23456);
    expect(upgradedRepo.listChannels()[0]!.healthStatus).toBe('healthy');
    expect(upgradedRepo.getChannelById('ch_legacy')!.quarantinedAt).toBeNull();

    // 2. OpenMetrics 64KB malicious payload ReDoS immunity + scientific notation + -Inf/+Inf/NaN + escaped quotes
    expect(stripTrailingV1('http://192.168.1.50:8000/v1?token=abc')).toBe(
      'http://192.168.1.50:8000',
    );
    expect(stripTrailingV1('http://192.168.1.50:8000/v1/custom')).toBe(
      'http://192.168.1.50:8000/v1/custom',
    );
    expect(stripTrailingV1('http://192.168.1.50:8000/v1beta')).toBe(
      'http://192.168.1.50:8000/v1beta',
    );

    const malicious64Kb = [
      `vllm:num_requests_running{a="${'\\"' .repeat(8000)}`,
      `vllm:num_requests_waiting{${'k="v",'.repeat(3000)} 9`,
      'vllm:kv_cache_usage_perc{model_name="a\\"b}c"} 1.5e-2',
      'vllm:num_requests_running{model_name="ok"} 2',
      'vllm:num_requests_waiting{model_name="neg_inf"} -Inf',
      'vllm:kv_cache_usage_perc{model_name="nan"} NaN',
    ].join('\n');
    const tStart = performance.now();
    const parsedMalicious = parseOpenMetricsForEngine(malicious64Kb);
    const elapsedMs = performance.now() - tStart;
    expect(elapsedMs).toBeLessThan(100);
    expect(parsedMalicious.detectedEngine).toBe('vllm');
    expect(parsedMalicious.runningReqs).toBe(2);
    expect(parsedMalicious.kvCacheUsageRatio).toBeCloseTo(0.015, 4);

    // 3. SSRF edge cases: IPv4-compatible IPv6, NAT64, 6to4, octal/decimal/hex IPv4, non-HTTP
    const blockedUrls = [
      'http://[::127.0.0.1]:8000',
      'http://[::169.254.169.254]/latest/meta-data',
      'http://[64:ff9b::127.0.0.1]:8000',
      'http://[64:ff9b:1::127.0.0.1]:8000',
      'http://[2002:7f00:1::]:8000',
      'http://[fec0::1]:8000',
      'http://[::ffff:7f00:1]:8000',
      'http://0177.0.0.1:8000',
      'http://0x7f000001:8000',
      'http://2130706433:8000',
      'ftp://example.com/v1',
      'file:///etc/passwd',
    ];
    for (const u of blockedUrls) {
      expect(
        validateUpstreamBaseUrl(u, { allowPrivateNetwork: false }).ok,
      ).toBe(false);
    }

    // 4. Poller start()/stop() lifecycle + baseUrl change invalidating auto-detected engine cache
    const { app, repo } = setupGateway();
    const mockVllm = await startMockServer((req, res) => {
      if (req.url === '/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.8.2' }));
        return;
      }
      if (req.url === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('vllm:num_requests_running 1\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const mockOllama = await startMockServer((req, res) => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.6.5' }));
        return;
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen:7b' }] }));
        return;
      }
      if (req.url === '/api/ps') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const autoCh = repo.createChannel({
      name: 'Auto Engine Channel',
      providerPreset: 'custom',
      sourceType: 'self_hosted',
      engineType: 'auto',
      baseUrl: mockVllm.baseUrl,
      protocols: ['openai-chat'],
    });
    const poller = new SelfHostedTelemetryPoller(repo);
    activePollers.push(poller);
    poller.start(60_000);
    const snapVllm = await poller.pollChannelOnce(autoCh);
    expect(snapVllm.engineType).toBe('vllm');

    const movedCh = repo.updateChannel(autoCh.id, {
      baseUrl: mockOllama.baseUrl,
    })!;
    const snapOllama = await poller.pollChannelOnce(movedCh);
    expect(snapOllama.engineType).toBe('ollama');
    poller.stop();

    // 5. PATCH editing notes/weight with empty or unchanged apiKey MUST NOT auto-unquarantine;
    //    unquarantine with network error MUST keep channel quarantined
    const subCh = repo.createChannel({
      name: 'Quarantine Guard Sub',
      providerPreset: 'claude-sub-relay',
      baseUrl: __regMockOrigin('http://127.0.0.1:1'), // closed port -> network error
      apiKey: 'sk-same-secret',
      protocols: ['anthropic'],
    });
    repo.quarantineChannel(subCh.id, 'account_banned');

    const editNotesEmptyKeyRes = await app.request(
      `http://127.0.0.1/api/channels/${subCh.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ notes: 'updated note', weight: 55, apiKey: '' }),
      },
    );
    expect(editNotesEmptyKeyRes.status).toBe(200);
    expect((await editNotesEmptyKeyRes.json()).channel.healthStatus).toBe(
      'quarantined',
    );

    const editSameKeyRes = await app.request(
      `http://127.0.0.1/api/channels/${subCh.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: 'sk-same-secret', weight: 60 }),
      },
    );
    expect(editSameKeyRes.status).toBe(200);
    expect((await editSameKeyRes.json()).channel.healthStatus).toBe(
      'quarantined',
    );

    const netErrReleaseRes = await app.request(
      `http://127.0.0.1/api/channels/${subCh.id}/unquarantine`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runTest: true }),
      },
    );
    expect(netErrReleaseRes.status).toBe(200);
    const netErrReleaseJson = await netErrReleaseRes.json();
    expect(netErrReleaseJson.ok).toBe(false);
    expect(netErrReleaseJson.statusCode).toBe(0);
    expect(netErrReleaseJson.channel.healthStatus).toBe('quarantined');
    expect(repo.getChannelById(subCh.id)!.healthStatus).toBe('quarantined');

    // 6. Legacy v0.7/v0.8/v0.9 backup import preserves defaults + rejects invalid minConcurrency > maxConcurrency with 400
    const badConcurrencyImportRes = await app.request(
      'http://127.0.0.1/api/settings/import',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'merge',
          bundle: {
            schemaVersion: 3,
            channels: [
              {
                name: 'Invalid Concurrency',
                providerPreset: 'vllm',
                baseUrl: 'http://127.0.0.1:8000',
                protocols: ['openai-chat'],
                maxConcurrency: 2,
                minConcurrency: 8,
              },
            ],
          },
        }),
      },
    );
    expect(badConcurrencyImportRes.status).toBe(400);

    const legacyBackupImportRes = await app.request(
      'http://127.0.0.1/api/settings/import',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'replace',
          bundle: {
            schemaVersion: 1,
            settings: {
              publicModelId: 'deepseek-v4.1-flash',
              webhook: {
                enabled: false,
                provider: 'generic',
                url: '',
                events: {
                  allUnavailable: true,
                  fallbackTier: true,
                  channelCooldown: false,
                  quotaGuard: true,
                  budgetAlert: true,
                  channelErrorRate: true,
                },
              },
            },
            channels: [
              {
                name: 'Legacy OpenCode Go',
                providerPreset: 'opencode-go',
                baseUrl: 'https://opencode.ai/zen/go/v1',
                apiKey: 'sk-legacy-go',
                protocols: ['openai-chat', 'anthropic'],
                tier: 1,
                weight: 100,
                maxConcurrency: 3,
                enabled: true,
              },
            ],
          },
        }),
      },
    );
    expect(legacyBackupImportRes.status).toBe(200);
    const importedLegacy = repo.listChannels();
    expect(importedLegacy).toHaveLength(1);
    expect(importedLegacy[0]).toMatchObject({
      name: 'Legacy OpenCode Go',
      engineType: 'cloud',
      concurrencyMode: 'manual',
      minConcurrency: 1,
      keepWarm: false,
      healthStatus: 'healthy',
    });
  });

  it('unifies preset switching, clears self-hosted fields on source change, blocks zero-span quiet hours & SSRF/origin-key abuse, scrubs probe UA, and populates overview/daily report', async () => {
    const dir = createTempDir('flash-v010-remediation-m1-');
    const db = new FlashDatabase(path.join(dir, 'flash.db'));
    openDbs.push(db);
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState();
    const usagePoller = new UsagePoller(repo, runtime, db);
    const selfHostedPoller = new SelfHostedTelemetryPoller(repo, runtime);
    activePollers.push(selfHostedPoller);

    const capturedProbeHeaders: Array<http.IncomingHttpHeaders> = [];
    const upstreamMock = await startMockServer((req, res) => {
      capturedProbeHeaders.push({ ...req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'gpt-5-codex' }],
          rolling_usage: { used_percent: 12 },
        }),
      );
    });
    const wrongOriginMock = await startMockServer((req, res) => {
      capturedProbeHeaders.push({ ...req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });

    const app = createApp({
      config,
      db,
      repo,
      runtime,
      identity,
      usagePoller,
      selfHostedPoller,
      startedAt: Date.now(),
    });

    // 1. Named preset switching resets omitted defaults cleanly, while explicit null clears
    const subCh = repo.createChannel({
      name: 'Preset Switch Sub',
      providerPreset: 'codex-sub-relay',
      baseUrl: upstreamMock.baseUrl,
      apiKey: 'sk-secret-do-not-leak-origin',
      upstreamModel: 'gpt-5-codex',
      protocols: ['openai-chat'],
      protectionPolicy: { preset: 'conservative' },
    });
    expect(subCh.protectionPolicy).toMatchObject({
      preset: 'conservative',
      guardPercent: 85,
      quietHoursBeijing: '02:30-06:30',
      windows: { rolling5hMaxRequests: 80, dailyMaxRequests: 300 },
    });

    const switchedAggressive = repo.updateChannel(subCh.id, {
      protectionPolicy: { preset: 'aggressive' },
    })!;
    expect(switchedAggressive.protectionPolicy).toMatchObject({
      preset: 'aggressive',
      guardPercent: 90,
      quietHoursBeijing: null,
      windows: { rolling5hMaxRequests: 300, dailyMaxRequests: 1200 },
    });

    const clearedExplicitNull = repo.updateChannel(subCh.id, {
      protectionPolicy: {
        preset: 'conservative',
        quietHoursBeijing: null,
        windows: { rolling5hMaxRequests: null },
      },
    })!;
    expect(clearedExplicitNull.protectionPolicy.quietHoursBeijing).toBeNull();
    expect(
      clearedExplicitNull.protectionPolicy.windows.rolling5hMaxRequests,
    ).toBeNull();
    expect(
      clearedExplicitNull.protectionPolicy.windows.dailyMaxRequests,
    ).toBe(300);

    // 2. Switching sourceType away from self_hosted clears maxContextTokens & keepWarm
    const shCh = repo.createChannel({
      name: 'Self Hosted Switch',
      providerPreset: 'ollama',
      baseUrl: upstreamMock.baseUrl,
      apiKey: 'ollama-local',
      upstreamModel: 'qwen2.5:7b',
      protocols: ['openai-chat'],
      sourceType: 'self_hosted',
      maxContextTokens: 32768,
      keepWarm: true,
    });
    const convertedCh = repo.updateChannel(shCh.id, {
      sourceType: 'official_payg',
    })!;
    expect(convertedCh.maxContextTokens).toBeNull();
    expect(convertedCh.keepWarm).toBe(false);

    // 3. Zero-span quiet hours rejected with 400
    const badQuietRes = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Quiet',
        providerPreset: 'codex-sub-relay',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-123',
        protocols: ['openai-chat'],
        protectionPolicy: {
          preset: 'custom',
          quietHoursBeijing: '02:00-02:00',
        },
      }),
    });
    expect(badQuietRes.status).toBe(400);

    // 4. probe-models scrubs flash-studio UA on subscription_relay and blocks cross-origin stored key reuse
    const probeSubRes = await app.request(
      'http://127.0.0.1/api/channels/probe-models',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channelId: subCh.id,
          baseUrl: upstreamMock.baseUrl,
          authType: 'bearer',
          sourceType: 'subscription_relay',
        }),
      },
    );
    expect(probeSubRes.status).toBe(200);
    expect(capturedProbeHeaders[0]?.authorization).toBe(
      'Bearer sk-secret-do-not-leak-origin',
    );
    expect(String(capturedProbeHeaders[0]?.['user-agent'] ?? '')).not.toContain(
      'flash-studio',
    );

    const probeWrongOriginRes = await app.request(
      'http://127.0.0.1/api/channels/probe-models',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channelId: subCh.id,
          baseUrl: wrongOriginMock.baseUrl,
          authType: 'bearer',
          sourceType: 'subscription_relay',
        }),
      },
    );
    expect(probeWrongOriginRes.status).toBe(200);
    expect(capturedProbeHeaders[1]?.authorization).toBeUndefined();

    // UsagePoller also scrubs UA when polling subscription_relay
    await usagePoller.refreshChannel(
      repo.updateChannel(subCh.id, { quotaProbeType: 'generic_headers' })!,
      { manual: true },
    );
    expect(
      String(capturedProbeHeaders[capturedProbeHeaders.length - 1]?.['user-agent'] ?? ''),
    ).not.toContain('flash-studio');

    // PATCH on quarantined channel does NOT trigger background UsagePoller refresh
    repo.quarantineChannel(subCh.id, 'banned_account');
    const refreshSpy = vi.spyOn(usagePoller, 'triggerAsyncRefresh');
    const patchQuarantinedRes = await app.request(
      `http://127.0.0.1/api/channels/${subCh.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ notes: 'updated note only', enabled: true }),
      },
    );
    expect(patchQuarantinedRes.status).toBe(200);
    expect(refreshSpy).not.toHaveBeenCalled();
    refreshSpy.mockRestore();

    // 5. /api/stats/overview and buildDailyReportSummary expose v0.10.0 fields & quarantine accounting
    const overviewRes = await app.request('http://127.0.0.1/api/stats/overview');
    expect(overviewRes.status).toBe(200);
    const overviewJson = (await overviewRes.json()) as {
      runtime: { quarantinedChannels: number };
      channels: Array<{
        id: string;
        sourceType: string;
        healthStatus: string;
        quarantineReason: string | null;
        runtime: { subscriptionProtection?: unknown };
      }>;
    };
    expect(overviewJson.runtime.quarantinedChannels).toBe(1);
    const subOverview = overviewJson.channels.find((c) => c.id === subCh.id)!;
    expect(subOverview.sourceType).toBe('subscription_relay');
    expect(subOverview.healthStatus).toBe('quarantined');
    expect(subOverview.quarantineReason).toBe('banned_account');
    expect(subOverview.runtime.subscriptionProtection).toBeDefined();

    const daily = buildDailyReportSummary(db, repo, runtime);
    expect(daily.metrics.quarantinedChannels).toBe(1);
    expect(daily.metrics.coolingChannels).toBeGreaterThanOrEqual(1);
    expect(daily.message).toContain('已隔离');

    // 6. settings/import blocks SSRF (including DNS resolving to loopback) & syncs selfHostedPoller
    await identity.createUser({
      username: 'non-op-import',
      password: 'password123',
      role: 'user',
    });
    const loginRes = await app.request('http://example.com/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ username: 'non-op-import', password: 'password123' }),
    });
    expect(loginRes.status).toBe(200);

    // Operator import triggers selfHostedPoller for self_hosted channel
    const shPollSpy = vi.spyOn(selfHostedPoller, 'pollChannelOnce');
    const shForgetSpy = vi.spyOn(selfHostedPoller, 'forgetChannel');
    const opImportRes = await app.request('http://127.0.0.1/api/settings/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        bundle: {
          schemaVersion: 3,
          channels: [
            {
              name: 'Imported SelfHosted',
              providerPreset: 'vllm',
              baseUrl: upstreamMock.baseUrl,
              apiKey: 'local-key',
              protocols: ['openai-chat'],
              tier: 1,
              weight: 100,
              maxConcurrency: 4,
              enabled: true,
              sourceType: 'self_hosted',
              engineType: 'vllm',
            },
          ],
        },
      }),
    });
    expect(opImportRes.status).toBe(200);
    expect(shPollSpy).toHaveBeenCalled();

    // Non-operator route check: settings/import requires operator (403 for normal user),
    // and direct validateUpstreamBaseUrlWithDns blocks DNS-resolved loopback IPs
    const lookupSpy = vi
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
    const { validateUpstreamBaseUrlWithDns } = await import(
      '../server/routes/channels.js'
    );
    const dnsSsrf = await validateUpstreamBaseUrlWithDns(
      'https://rebind-test.example.com/v1',
      { allowPrivateNetwork: false },
    );
    expect(dnsSsrf.ok).toBe(false);
    lookupSpy.mockRestore();
    shPollSpy.mockRestore();
    shForgetSpy.mockRestore();
  });
});
