import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  matchReferenceModel,
  readCatalogFromCacheFile,
} from '../server/core/model-detector.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { modelDetectorBank } from './fixtures/model-detector-bank.js';

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  clearTestLoopbackOrigins();
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startMockServer(
  handler: http.RequestListener,
  registerLoopback = true,
): Promise<{ baseUrl: string }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  servers.push(srv);
  const addr = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  if (registerLoopback) {
    registerTestLoopbackOrigin(baseUrl);
  }
  return { baseUrl };
}

function makeTempDataDirWithCachedBank(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-detector-'));
  tempDirs.push(dir);
  const cache = path.join(dir, 'lmfpd-data.bin');
  const realCache = process.env.FLASH_TEST_LMFPD_CACHE;
  if (realCache) {
    fs.copyFileSync(realCache, cache);
  } else {
    fs.writeFileSync(cache, modelDetectorBank());
  }
  return dir;
}

describe('Model Fingerprint Anti-Adulteration Detector', () => {
  it('loads cached reference catalog and fuzzy-matches target model names cleanly', () => {
    const dataDir = makeTempDataDirWithCachedBank();
    const catalog = readCatalogFromCacheFile(dataDir);
    expect(catalog.ready).toBe(true);
    expect(catalog.totalModels).toBeGreaterThan(50);
    expect(catalog.families.length).toBeGreaterThan(10);

    const claudeMatch = matchReferenceModel('anthropic/claude-sonnet-4-6-20260101', catalog);
    expect(claudeMatch.model?.id).toBe('claude-sonnet-4.6');
    expect(claudeMatch.family).toBe('claude');

    const unknownGpt = matchReferenceModel('gpt-99-ultra-preview', catalog);
    expect(unknownGpt.family).toBe('gpt');
  });

  it('serves catalog, challenges, short_vs_long drift detection, manual analysis, and SSRF protection', async () => {
    const download = vi.fn().mockRejectedValue(new Error('Unexpected SDK download'));
    vi.stubGlobal('fetch', download);
    const seenPrompts: Array<{ len: number; isLong: boolean; hasMaxTokens: boolean; openCodeSession: string }> = [];
    const sampleNumbers = Array.from(
      { length: 310 },
      (_, i) => ((i * 37 + 19) % 355) + 1,
    ).join(', ');

    const upstream = await startMockServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            model: string;
            max_tokens?: number;
            messages: Array<{ content: string }>;
          };
          const prompt = body.messages?.[0]?.content ?? '';
          const isLong = prompt.includes('Background reference notes');
          seenPrompts.push({
            len: prompt.length,
            isLong,
            hasMaxTokens: body.max_tokens !== undefined,
            openCodeSession: String(req.headers['x-opencode-session'] ?? ''),
          });

          // Simulate a shady relay that echoes a different cheap model on long prompts!
          const echoedModel = isLong
            ? 'cheap-swapped-mini-model'
            : body.model;

          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const mid = Math.floor(sampleNumbers.length / 2);
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_1',
              model: echoedModel,
              choices: [{ index: 0, delta: { content: sampleNumbers.slice(0, mid) } }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_1',
              model: echoedModel,
              choices: [{ index: 0, delta: { content: sampleNumbers.slice(mid) } }],
              usage: { prompt_tokens: 100, completion_tokens: 420 },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dataDir = makeTempDataDirWithCachedBank();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    try {
      const repo = new FlashRepository(db, config.secret);
      const runtime = new RuntimeState();
      const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

      // 1. Catalog endpoint
      const catRes = await app.request('/api/verification/detector/catalog');
      expect(catRes.status).toBe(200);
      const catJson = (await catRes.json()) as {
        ready: boolean;
        totalModels: number;
      };
      expect(catJson.ready).toBe(true);
      expect(catJson.totalModels).toBeGreaterThan(50);

      // 2. Challenges endpoint
      const chRes = await app.request(
        '/api/verification/detector/challenges?count=3',
      );
      expect(chRes.status).toBe(200);
      const chJson = (await chRes.json()) as {
        challenges: Array<{ id: string; expected_count: number; prompt: string }>;
      };
      expect(chJson.challenges).toHaveLength(3);
      expect(chJson.challenges[0]!.expected_count).toBeGreaterThanOrEqual(290);

      // 3. Create relay channel and run short_vs_long detector
      const ch = repo.createChannel({
        name: '疑似掺水中转站',
        providerPreset: 'new-api-relay',
        baseUrl: `${upstream.baseUrl}/v1`,
        apiKey: 'sk-test-detector-key',
        protocols: ['openai-chat'],
        sourceType: 'subscription_relay',
      });

      const runRes = await app.request('/api/verification/detector/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channelId: ch.id,
          targetModel: 'claude-sonnet-4.6',
          mode: 'short_vs_long',
        }),
      });
      expect(runRes.status).toBe(200);
      const runJson = (await runRes.json()) as {
        ok: boolean;
        report: {
          mode: string;
          batches: Array<{ variant: string; echoedModels: string[]; validSamples: number }>;
          samples: Array<{ variant: string; parsedCount: number; state: string }>;
          findings: string[];
        };
      };
      expect(runJson.ok).toBe(true);
      expect(runJson.report.mode).toBe('short_vs_long');
      expect(runJson.report.batches).toHaveLength(2);
      expect(runJson.report.batches[0]!.variant).toBe('short');
      expect(runJson.report.batches[1]!.variant).toBe('long');
      expect(runJson.report.batches[0]!.echoedModels).toEqual(['claude-sonnet-4.6']);
      expect(runJson.report.batches[1]!.echoedModels).toEqual(['cheap-swapped-mini-model']);
      expect(runJson.report.samples).toHaveLength(4);
      expect(runJson.report.samples.every((s) => s.parsedCount >= 300)).toBe(true);
      expect(
        runJson.report.findings.some((f) => f.includes('多个不同 model 字段')),
      ).toBe(true);
      expect(seenPrompts.filter((p) => !p.isLong)).toHaveLength(2);
      expect(seenPrompts.filter((p) => p.isLong)).toHaveLength(2);
      expect(seenPrompts.every((p) => !p.hasMaxTokens)).toBe(true);

      // 3b. OpenCode Go channel must automatically include x-opencode-session header
      const ocCh = repo.createChannel({
        name: 'Mock OpenCode Go',
        providerPreset: 'opencode-go',
        baseUrl: `${upstream.baseUrl}/v1`,
        apiKey: 'sk-test-oc',
        protocols: ['openai-chat'],
        sourceType: 'subscription_relay',
      });
      const ocRes = await app.request('/api/verification/detector/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channelId: ocCh.id,
          targetModel: 'deepseek-v4.1-flash',
          mode: 'standard',
        }),
      });
      expect(ocRes.status).toBe(200);
      expect(
        seenPrompts.slice(-2).every((p) => p.openCodeSession.startsWith('ses_')),
      ).toBe(true);

      // 4. Manual paste analysis endpoint
      const manualRes = await app.request('/api/verification/detector/analyze', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetModel: 'claude-sonnet-4.6',
          outputs: [{ text: sampleNumbers, expectedCount: 310 }],
        }),
      });
      expect(manualRes.status).toBe(200);
      const manualJson = (await manualRes.json()) as {
        ok: boolean;
        report: { samples: Array<{ parsedCount: number }> };
      };
      expect(manualJson.ok).toBe(true);
      expect(manualJson.report.samples[0]!.parsedCount).toBe(310);

      // 5. Ad-hoc SSRF check blocks unregistered loopback target
      const blockedSrv = await startMockServer((_req, res) => {
        res.writeHead(200);
        res.end('{}');
      }, false);
      const ssrfRes = await app.request('/api/verification/detector/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          adHoc: {
            baseUrl: `${blockedSrv.baseUrl}/v1`,
            apiKey: 'sk-blocked',
            protocol: 'openai-chat',
          },
          targetModel: 'gpt-5',
          mode: 'standard',
        }),
      });
      expect(ssrfRes.status).toBe(400);
      expect(download).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
