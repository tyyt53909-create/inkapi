import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { classifyUpstreamError } from '../server/core/error-classifier.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

function startMockUpstream(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        handler(req, Buffer.concat(chunks).toString('utf8'), res);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const url = `http://127.0.0.1:${port}`;
      registerTestLoopbackOrigin(url);
      resolve({
        url,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

describe('Magpie Relay Upgrades: Smart Error Classifier, Virtual Routing Groups, Explicit Channel Pinning & Surgical Rollback', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    clearTestLoopbackOrigins();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('1. classifies non-standard vendor error bodies (400/200 quota, context overflow, missing channel, client error)', () => {
    const depleted400 = classifyUpstreamError(
      400,
      JSON.stringify({ error: { message: "You're out of extra usage for this cycle" } }),
    );
    expect(depleted400.kind).toBe('key_depleted');
    expect(depleted400.shouldRetryKey).toBe(true);
    expect(depleted400.shouldFailoverChannel).toBe(true);

    const depleted200 = classifyUpstreamError(
      200,
      JSON.stringify({ error: { code: 'insufficient_quota', message: '余额不足' } }),
    );
    expect(depleted200.kind).toBe('key_depleted');
    expect(depleted200.shouldFailoverChannel).toBe(true);

    const ctxOverflow = classifyUpstreamError(
      400,
      JSON.stringify({ error: { code: 'context_length_exceeded', message: 'prompt is too long' } }),
    );
    expect(ctxOverflow.kind).toBe('context_overflow');
    expect(ctxOverflow.shouldFailoverChannel).toBe(true);
    expect(ctxOverflow.shouldCoolChannel).toBe(false);

    const noChannel = classifyUpstreamError(
      503,
      JSON.stringify({ error: { message: '当前分组 default 下对于模型 claude 没有可用渠道' } }),
    );
    expect(noChannel.kind).toBe('model_unavailable');
    expect(noChannel.shouldFailoverChannel).toBe(true);

    const badParam = classifyUpstreamError(
      400,
      JSON.stringify({ error: { message: 'Invalid temperature value: must be <= 2' } }),
    );
    expect(badParam.kind).toBe('client_error');
    expect(badParam.shouldFailoverChannel).toBe(false);
  });

  it('2. E2E smart failover recovers from HTTP 400 quota exhaustion & HTTP 200 error payloads', async () => {
    let mode: '400-quota' | '200-quota' = '400-quota';
    const badUpstream = await startMockUpstream((_req, _body, res) => {
      if (mode === '400-quota') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: "You're out of extra usage", type: 'billing_error' },
          }),
        );
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'insufficient_quota', message: '余额不足，请充值' },
          }),
        );
      }
    });
    const goodUpstream = await startMockUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-good',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Recovered by Relay B!' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
    cleanups.push(badUpstream.close, goodUpstream.close);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-smart-err-'));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const config = loadConfig({ dataDir: tmpDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(':memory:');
    cleanups.push(async () => db.close());
    const repo = new FlashRepository(db, config.encryptionKey);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime });

    const { plaintextKey } = repo.createApiKey({ name: 'k1' });
    const chA = repo.createChannel({
      name: 'Flaky Relay A',
      providerPreset: 'new-api-relay',
      baseUrl: badUpstream.url,
      apiKey: 'k-bad',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'official_payg',
    });
    repo.createChannel({
      name: 'Healthy Relay B',
      providerPreset: 'new-api-relay',
      baseUrl: goodUpstream.url,
      apiKey: 'k-good',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'official_payg',
    });

    // 2a. HTTP 400 "out of extra usage" -> auto failover to Relay B
    const r1 = await app.request('http://localhost:3456/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-flash-studio-attempts')).toBe('2');
    const j1 = (await r1.json()) as { choices: Array<{ message: { content: string } }> };
    expect(j1.choices[0].message.content).toBe('Recovered by Relay B!');

    // Reset cooldown on chA and test HTTP 200 error payload failover
    runtime.clearCooldown(chA.id);
    mode = '200-quota';
    const r2 = await app.request('http://localhost:3456/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi again' }],
      }),
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-flash-studio-attempts')).toBe('2');
  });

  it('3. E2E Virtual Routing Groups (cross-model fallback & length_split) + Explicit @Channel/Model pinning', async () => {
    const claudeCalls: string[] = [];
    const deepseekCalls: string[] = [];

    const claudeUpstream = await startMockUpstream((_req, body, res) => {
      const parsed = JSON.parse(body) as { model: string; messages?: Array<{ content?: string }> };
      claudeCalls.push(parsed.model);
      const txt = String(parsed.messages?.[0]?.content ?? '');
      if (txt.includes('TRIGGER_OVERFLOW')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'context_length_exceeded', message: 'prompt is too long' },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c-claude',
          object: 'chat.completion',
          model: parsed.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'from-claude' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });

    const deepseekUpstream = await startMockUpstream((_req, body, res) => {
      const parsed = JSON.parse(body) as { model: string };
      deepseekCalls.push(parsed.model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c-ds',
          object: 'chat.completion',
          model: parsed.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'from-deepseek' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
    cleanups.push(claudeUpstream.close, deepseekUpstream.close);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-rg-'));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const config = loadConfig({ dataDir: tmpDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(':memory:');
    cleanups.push(async () => db.close());
    const repo = new FlashRepository(db, config.encryptionKey);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime });

    const { plaintextKey } = repo.createApiKey({ name: 'rg-key' });
    repo.createChannel({
      name: 'Claude Relay',
      providerPreset: 'openai-relay',
      baseUrl: claudeUpstream.url,
      apiKey: 'k-claude',
      upstreamModel: 'claude-sonnet-4.6',
      modelPatterns: ['claude-sonnet-4.6'],
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'official_payg',
    });
    repo.createChannel({
      name: 'DeepSeek Backup',
      providerPreset: 'openai-relay',
      baseUrl: deepseekUpstream.url,
      apiKey: 'k-ds',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: ['deepseek-v4.1-flash'],
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'official_payg',
    });

    // Save two routing groups via Settings API
    const patchRes = await app.request('http://localhost:3456/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        routingGroups: [
          {
            id: 'rg_coding',
            name: 'auto/coding',
            enabled: true,
            strategy: 'ordered_fallback',
            models: ['claude-sonnet-4.6', 'deepseek-v4.1-flash'],
          },
          {
            id: 'rg_split',
            name: 'auto/smart',
            enabled: true,
            strategy: 'length_split',
            models: ['claude-sonnet-4.6', 'deepseek-v4.1-flash'],
            shortPromptMaxChars: 500,
            shortModel: 'deepseek-v4.1-flash',
          },
        ],
      }),
    });
    expect(patchRes.status).toBe(200);

    // /v1/models exposes virtual routing groups
    const modelsRes = await app.request('http://localhost:3456/v1/models', {
      headers: { authorization: `Bearer ${plaintextKey}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    const modelIds = modelsJson.data.map((m) => m.id);
    expect(modelIds).toContain('auto/coding');
    expect(modelIds).toContain('auto/smart');

    // 3a. Cross-model fallback when claude hits context_length_exceeded
    const fbRes = await app.request('http://localhost:3456/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'auto/coding',
        messages: [{ role: 'user', content: 'TRIGGER_OVERFLOW please fallback' }],
      }),
    });
    if (fbRes.status !== 200) {
      throw new Error(`fbRes ${fbRes.status}: ${await fbRes.text()}`);
    }
    expect(fbRes.status).toBe(200);
    expect(fbRes.headers.get('x-flash-studio-route-group')).toBe('auto/coding');
    expect(fbRes.headers.get('x-flash-studio-resolved-model')).toBe('deepseek-v4.1-flash');
    const fbJson = (await fbRes.json()) as { choices: Array<{ message: { content: string } }> };
    expect(fbJson.choices[0].message.content).toBe('from-deepseek');
    expect(claudeCalls).toHaveLength(1);
    expect(deepseekCalls).toHaveLength(1);

    // 3b. Length-split routes short prompt directly to fast/cheap model
    const shortRes = await app.request('http://localhost:3456/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'auto/smart',
        messages: [{ role: 'user', content: 'say hi' }],
      }),
    });
    expect(shortRes.status).toBe(200);
    expect(shortRes.headers.get('x-flash-studio-resolved-model')).toBe('deepseek-v4.1-flash');

    // 3c. Explicit @ChannelName/model pinning
    const pinRes = await app.request('http://localhost:3456/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: '@Claude Relay/claude-sonnet-4.6',
        messages: [{ role: 'user', content: 'pinned request' }],
      }),
    });
    expect(pinRes.status).toBe(200);
    expect(pinRes.headers.get('x-flash-studio-resolved-model')).toBe('claude-sonnet-4.6');
    expect(decodeURIComponent(pinRes.headers.get('x-flash-studio-pinned-channel') ?? '')).toBe(
      'Claude Relay',
    );
  });

  it('4. surgical setup script (aider / goose) preserves existing comments and rollback restores original .bak byte-for-byte', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-setup-test-'));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const config = loadConfig({ dataDir: tmpDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(':memory:');
    cleanups.push(async () => db.close());
    const repo = new FlashRepository(db, config.encryptionKey);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime });

    const aiderSetupRes = await app.request('http://localhost:3456/setup/aider');
    expect(aiderSetupRes.status).toBe(200);
    const aiderSetupScript = await aiderSetupRes.text();

    const gooseSetupRes = await app.request('http://localhost:3456/setup/goose');
    expect(gooseSetupRes.status).toBe(200);

    const rollbackRes = await app.request('http://localhost:3456/setup/aider/rollback');
    expect(rollbackRes.status).toBe(200);
    const rollbackScript = await rollbackRes.text();

    // Execute real shell scripts inside an isolated fake HOME
    const fakeHome = path.join(tmpDir, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const aiderFile = path.join(fakeHome, '.aider.conf.yml');
    const originalContent = '# My custom Aider comments\nauto-commits: false\ndark-mode: true\n';
    fs.writeFileSync(aiderFile, originalContent, 'utf8');

    execFileSync('sh', ['-c', aiderSetupScript], {
      env: {
        ...process.env,
        HOME: fakeHome,
        FLASH_KEY: 'fs-sk-test-aider-key',
        FLASH_MODEL: 'auto/coding',
      },
      stdio: 'pipe',
    });

    const afterInstall = fs.readFileSync(aiderFile, 'utf8');
    expect(afterInstall).toContain('# My custom Aider comments');
    expect(afterInstall).toContain('auto-commits: false');
    expect(afterInstall).toContain('openai/auto/coding');
    expect(afterInstall).toContain('# >>> flash-studio >>>');

    // Run 1-command rollback script -> restores exact original content!
    execFileSync('sh', ['-c', rollbackScript], {
      env: { ...process.env, HOME: fakeHome },
      stdio: 'pipe',
    });

    const afterRollback = fs.readFileSync(aiderFile, 'utf8');
    expect(afterRollback).toBe(originalContent);
  });
});
