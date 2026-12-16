import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  DEFAULT_PRIVACY_REDACTION_CONFIG,
  PrivacyRedactionSession,
  SsePrivacyRestorer,
  previewPrivacyRedaction,
} from '../server/core/privacy-redaction.js';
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
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

describe('Privacy Redaction Middleware & Reversible SSE Restoration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    clearTestLoopbackOrigins();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('1. deterministically redacts secrets, skips structural metadata & base64 data URIs, and losslessly restores', () => {
    const session = new PrivacyRedactionSession({
      ...DEFAULT_PRIVACY_REDACTION_CONFIG,
      enabled: true,
      redactPhones: true,
      redactPrivateIps: true,
      customKeywords: ['ProjectApollo'],
    });

    const demoKey1 = ['sk', 'proj', '9fK2mN8pQ4rT7vX1yZ5aB3cD6eF0gH2iJ'].join('-');
    const pemKey =
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----';
    const payload = {
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: [
                `Key1: ${demoKey1}`,
                `Key1 again: ${demoKey1}`,
                'DB: postgres://admin:S3cr3tP@ssw0rd!@192.168.1.50:5432/app',
                'Email: alice@acme-corp.io, Phone: 13812345678',
                'Codename: ProjectApollo',
                pemKey,
              ].join('\n'),
            },
            {
              type: 'image_url',
              image_url: {
                url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8',
              },
            },
          ],
        },
      ],
    };

    const redacted = session.redactPayload(payload);
    const redactedText = (redacted.messages[0].content[0] as { text: string }).text;

    expect(redacted.model).toBe('gpt-4o-mini');
    expect(redacted.messages[0].role).toBe('user');
    // Image base64 data URI must remain untouched
    expect(
      (redacted.messages[0].content[1] as { image_url: { url: string } })
        .image_url.url,
    ).toContain('data:image/png;base64,');

    // None of the sensitive values should remain in the redacted text
    expect(redactedText).not.toContain(demoKey1);
    expect(redactedText).not.toContain('S3cr3tP');
    expect(redactedText).not.toContain('ssw0rd!');
    expect(redactedText).not.toContain('192.168.1.50');
    expect(redactedText).not.toContain('alice@acme-corp.io');
    expect(redactedText).not.toContain('13812345678');
    expect(redactedText).not.toContain('ProjectApollo');
    expect(redactedText).not.toContain('BEGIN PRIVATE KEY');

    // Repeated API key gets the exact same deterministic placeholder
    const apiMatches = redactedText.match(/\[\[FS_PRIV_APIKEY_\d+\]\]/g) ?? [];
    expect(apiMatches).toHaveLength(2);
    expect(apiMatches[0]).toBe(apiMatches[1]);

    // Round-trip restoration is lossless
    const restored = session.restorePayload(redacted);
    expect(restored).toEqual(payload);
  });

  it('2. SsePrivacyRestorer handles chunk-split placeholders across OpenAI Chat & Anthropic SSE streams without breaking JSON', () => {
    const session = new PrivacyRedactionSession({
      ...DEFAULT_PRIVACY_REDACTION_CONFIG,
      enabled: true,
    });
    const secretKey = ['sk', 'proj', 'splitTest1234567890abcdefghijk'].join('-');
    const pemKey =
      '-----BEGIN PRIVATE KEY-----\nLINE_ONE\nLINE_TWO\n-----END PRIVATE KEY-----';
    const r1 = session.redactText(`key=${secretKey}\n${pemKey}`);
    const keyPh = r1.match(/\[\[FS_PRIV_APIKEY_\d+\]\]/)![0];
    const pemPh = r1.match(/\[\[FS_PRIV_PRIVKEY_\d+\]\]/)![0];

    // OpenAI Chat SSE: split `keyPh` across 4 chunks + normal brackets `[0]`
    const oaiRestorer = new SsePrivacyRestorer('openai-chat', session);
    const parts = [
      'Use ',
      keyPh.slice(0, 5),
      keyPh.slice(5, 13),
      keyPh.slice(13),
      ' with arr[0] and ',
      pemPh.slice(0, 8),
      pemPh.slice(8),
      ' done.',
    ];
    let combinedSse = '';
    for (const p of parts) {
      combinedSse += oaiRestorer.push(
        `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: p }, finish_reason: null }] })}\n\n`,
      );
    }
    combinedSse += oaiRestorer.push(
      `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
    );
    combinedSse += oaiRestorer.finish();

    let reconstructed = '';
    for (const line of combinedSse.split('\n')) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      const ev = JSON.parse(line.slice(6)) as {
        choices: Array<{ delta?: { content?: string } }>;
      };
      reconstructed += ev.choices[0]?.delta?.content ?? '';
    }
    expect(reconstructed).toBe(`Use ${secretKey} with arr[0] and ${pemKey} done.`);

    // Anthropic SSE: split across content_block_delta chunks
    const antRestorer = new SsePrivacyRestorer('anthropic', session);
    let antOut = '';
    antOut += antRestorer.push(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Token: ' + keyPh.slice(0, 7) } })}\n\n`,
    );
    antOut += antRestorer.push(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: keyPh.slice(7) + '!' } })}\n\n`,
    );
    antOut += antRestorer.push(
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    );
    antOut += antRestorer.finish();

    let antText = '';
    for (const line of antOut.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const ev = JSON.parse(line.slice(6)) as {
        type?: string;
        delta?: { text?: string };
      };
      if (ev.type === 'content_block_delta' && ev.delta?.text) {
        antText += ev.delta.text;
      }
    }
    expect(antText).toBe(`Token: ${secretKey}!`);
  });

  it('3. E2E proxy redacts outgoing prompts, restores non-stream & split SSE responses, and skips self-hosted channels', async () => {
    const receivedBodies: string[] = [];
    const upstream = await startMockUpstream((_req, body, res) => {
      receivedBodies.push(body);
      const parsed = JSON.parse(body) as {
        stream?: boolean;
        messages?: Array<{ content?: string }>;
      };
      const userPrompt = String(parsed.messages?.[0]?.content ?? '');

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        // Echo back the prompt split into 6-char slices to force placeholder splitting!
        for (let i = 0; i < userPrompt.length; i += 6) {
          const slice = userPrompt.slice(i, i + 6);
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-stream-1',
              object: 'chat.completion.chunk',
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { content: slice }, finish_reason: null }],
            })}\n\n`,
          );
        }
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-stream-1',
            object: 'chat.completion.chunk',
            model: 'deepseek-v4.1-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-nonstream-1',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `Echo: ${userPrompt}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 18, completion_tokens: 18, total_tokens: 36 },
        }),
      );
    });
    registerTestLoopbackOrigin(upstream.url);
    cleanups.push(upstream.close);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-priv-test-'));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const config = loadConfig({ dataDir: tmpDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(':memory:');
    cleanups.push(async () => db.close());
    const repo = new FlashRepository(db, config.encryptionKey);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime });

    const { plaintextKey: rawKey } = repo.createApiKey({
      name: 'privacy-test-key',
    });
    const extChannel = repo.createChannel({
      name: 'External Relay',
      providerPreset: 'openai-relay',
      baseUrl: upstream.url,
      apiKey: 'upstream-key-1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'official_payg',
    });

    // Enable privacy redaction via Settings API
    const patchRes = await app.request('http://localhost:3456/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        privacyRedaction: {
          enabled: true,
          restoreInResponse: true,
          skipSelfHosted: true,
        },
      }),
    });
    expect(patchRes.status).toBe(200);

    const dryRunKey = ['sk', 'proj', 'abc12345678901234567890123'].join('-');
    // Dry-run test endpoint works
    const testRes = await app.request(
      'http://localhost:3456/api/settings/privacy-redaction/test',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: `Use ${dryRunKey} and ops@test.dev`,
        }),
      },
    );
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as ReturnType<
      typeof previewPrivacyRedaction
    >;
    expect(testJson.redactedCount).toBe(2);
    expect(testJson.redactedText).not.toContain(dryRunKey);
    expect(testJson.restoredText).toBe(
      `Use ${dryRunKey} and ops@test.dev`,
    );

    const e2eKey = ['sk', 'proj', 'secretValue9876543210abcdef'].join('-');
    const secretPrompt =
      `My key is ${e2eKey} and email is dev@company.org`;

    // 3a. Non-stream proxy request
    const nonStreamRes = await app.request(
      'http://localhost:3456/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${rawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: secretPrompt }],
        }),
      },
    );
    expect(nonStreamRes.status).toBe(200);
    expect(nonStreamRes.headers.get('x-flash-studio-redacted')).toBe('2');
    // Upstream NEVER saw raw secrets
    expect(receivedBodies[0]).not.toContain(e2eKey);
    expect(receivedBodies[0]).not.toContain('dev@company.org');
    expect(receivedBodies[0]).toContain('[[FS_PRIV_APIKEY_1]]');
    // Client received exact restored response
    const nonStreamJson = (await nonStreamRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(nonStreamJson.choices[0].message.content).toBe(`Echo: ${secretPrompt}`);

    // 3b. Streaming SSE proxy request (placeholders split across 6-char deltas!)
    const streamRes = await app.request(
      'http://localhost:3456/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${rawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: true,
          messages: [{ role: 'user', content: secretPrompt }],
        }),
      },
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('x-flash-studio-redacted')).toBe('2');
    expect(receivedBodies[1]).not.toContain(e2eKey);

    const streamText = await streamRes.text();
    let clientContent = '';
    for (const line of streamText.split('\n')) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      const ev = JSON.parse(line.slice(6)) as {
        choices?: Array<{ delta?: { content?: string } }>;
      };
      clientContent += ev.choices?.[0]?.delta?.content ?? '';
    }
    expect(clientContent).toBe(secretPrompt);

    // 3c. Self-hosted channel skips redaction when skipSelfHosted is true
    repo.updateChannel(extChannel.id, { enabled: false });
    repo.createChannel({
      name: 'Local Ollama',
      providerPreset: 'ollama-local',
      baseUrl: upstream.url,
      apiKey: 'local',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'self_hosted',
      allowPrivateTarget: true,
    });

    const localRes = await app.request(
      'http://localhost:3456/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${rawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: secretPrompt }],
        }),
      },
    );
    expect(localRes.status).toBe(200);
    expect(localRes.headers.get('x-flash-studio-redacted')).toBeNull();
    // Self-hosted upstream received original prompt untouched
    expect(receivedBodies[2]).toContain(e2eKey);
  });
});
