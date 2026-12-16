import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  DEFAULT_MODERATION_CONFIG,
  ModerationPipeline,
  extractModerationInputText,
  isSafeModerationRegex,
  normalizeModerationConfig,
  previewModeration,
} from '../server/core/moderation.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

function collectServerTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectServerTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

const CHANNEL_SECRET_PROPS = new Set([
  'apiKey',
  'apiKeys',
  'apiKeyEnc',
  'apiKeysEncJson',
  'api_key_enc',
  'api_keys_enc_json',
]);

// Identifiers known to represent upstream channel / secret-bearing channel records
const CHANNEL_OBJECT_RE =
  /(?:^ch$|channel|effectiveSpec|selectedKey|existing$|updated$|created$|rec$|physical|upstream)/i;

// Sinks where raw upstream channel API keys must NEVER be passed directly
const CONSOLE_SINKS = new Set(['log', 'info', 'warn', 'error', 'debug', 'trace']);
const RESPONSE_OR_LOG_CALL_NAMES = new Set([
  'formatProtocolError',
  'recordLog',
  'insertRequestLog',
  'safeInsertRequestLog',
  'recordSecurityAudit',
  'logEarlyProxyRejection',
  'writeDeadLetterRequestLog',
]);
const RESPONSE_METHODS = new Set(['json', 'text', 'body', 'html']);
const NOTIFY_METHODS = new Set(['notify', 'send']);

// Controlled redaction/safe transforms that intentionally receive the secret to mask or strip it
const SAFE_TRANSFORM_CALLEES = new Set([
  'maskSecret',
  'maskApiKey',
  'redactChannelErrorText',
  'redactByokSseChunkIfError',
  'redactByokSseTextIfError',
  'redactUpstreamErrorPayload',
  'redactSensitiveUpstreamErrorText',
  'buildUpstreamHeaders',
  'Boolean',
]);

// Only controlled admin backup export (with explicit includeSecrets flag & audit) may serialize raw secrets
const ALLOWLISTED_FILES = new Set([
  'server/routes/settings/backup-transfer.ts',
]);

interface StaticLeakFinding {
  file: string;
  line: number;
  sink: string;
  expr: string;
}

function isSafeTransformAncestor(node: ts.Node, stopAt: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== stopAt) {
    if (ts.isCallExpression(cur)) {
      const callee = cur.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : '';
      if (SAFE_TRANSFORM_CALLEES.has(name)) {
        return true;
      }
    }
    if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken) {
      return true;
    }
    // Reading `.length` or `.trim().length` or `=== ''` only exposes metadata, never the secret value
    if (
      ts.isPropertyAccessExpression(cur) &&
      (cur.name.text === 'length' || cur.name.text === 'size')
    ) {
      return true;
    }
    if (ts.isBinaryExpression(cur)) {
      const op = cur.operatorToken.kind;
      if (
        op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.EqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken ||
        op === ts.SyntaxKind.GreaterThanToken ||
        op === ts.SyntaxKind.LessThanToken
      ) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function getSinkName(node: ts.Node): string | null {
  if (ts.isNewExpression(node)) {
    if (ts.isIdentifier(node.expression) && node.expression.text === 'Response') {
      return 'new Response(...)';
    }
    return null;
  }
  if (!ts.isCallExpression(node)) return null;
  const expr = node.expression;
  if (ts.isIdentifier(expr) && RESPONSE_OR_LOG_CALL_NAMES.has(expr.text)) {
    return `${expr.text}(...)`;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    const objText = expr.expression.getText();
    if (objText === 'console' && CONSOLE_SINKS.has(prop)) {
      return `console.${prop}(...)`;
    }
    if ((objText === 'c' || objText === 'ctx') && RESPONSE_METHODS.has(prop)) {
      return `${objText}.${prop}(...)`;
    }
    if (
      RESPONSE_OR_LOG_CALL_NAMES.has(prop) ||
      (NOTIFY_METHODS.has(prop) && /notifier/i.test(objText))
    ) {
      return `${objText}.${prop}(...)`;
    }
  }
  return null;
}

function scanSourceForChannelApiKeyLeaks(
  fileName: string,
  sourceText: string,
): StaticLeakFinding[] {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const findings: StaticLeakFinding[] = [];

  const checkSubtreeForSecretAccess = (
    argNode: ts.Node,
    sinkNode: ts.Node,
    sinkLabel: string,
  ) => {
    const walkArg = (n: ts.Node) => {
      if (ts.isPropertyAccessExpression(n)) {
        const propName = n.name.text;
        if (CHANNEL_SECRET_PROPS.has(propName)) {
          const objExpr = n.expression;
          const objTail = ts.isIdentifier(objExpr)
            ? objExpr.text
            : ts.isPropertyAccessExpression(objExpr)
              ? objExpr.name.text
              : '';
          // Ignore client API key objects (`caller.apiKey`, `apiKeyRecord`, `parsed.data.apiKey`)
          const isClientKeyOrInput =
            objTail === 'caller' ||
            objTail === 'data' ||
            objTail === 'input' ||
            objTail === 'patch' ||
            objTail === 'parsed' ||
            objTail === 'preflight';
          if (
            !isClientKeyOrInput &&
            CHANNEL_OBJECT_RE.test(objTail) &&
            !isSafeTransformAncestor(n, sinkNode)
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
            findings.push({
              file: fileName,
              line: line + 1,
              sink: sinkLabel,
              expr: n.getText(sf),
            });
          }
        }
      }
      ts.forEachChild(n, walkArg);
    };
    walkArg(argNode);
  };

  const visit = (node: ts.Node) => {
    const sinkLabel = getSinkName(node);
    if (sinkLabel && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
      for (const arg of node.arguments ?? []) {
        checkSubtreeForSecretAccess(arg, node, sinkLabel);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return findings;
}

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

describe('Security Hardening: Upstream Key Static Leak Gate & Pluggable Moderation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    clearTestLoopbackOrigins();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('1. static AST gate: forbids writing channel.apiKey / channel.apiKeys into logs or HTTP responses across server/', () => {
    const serverRoot = path.resolve(process.cwd(), 'server');
    const tsFiles = collectServerTsFiles(serverRoot);
    expect(tsFiles.length).toBeGreaterThan(20);

    const allFindings: StaticLeakFinding[] = [];
    for (const filePath of tsFiles) {
      const rel = path.relative(process.cwd(), filePath).replace(/\\/g, '/');
      if (ALLOWLISTED_FILES.has(rel)) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      allFindings.push(...scanSourceForChannelApiKeyLeaks(rel, content));
    }

    expect(
      allFindings,
      `Found direct channel API key leak(s) into log/response sinks:\n${allFindings
        .map((f) => `  - ${f.file}:${f.line} -> ${f.sink} (${f.expr})`)
        .join('\n')}`,
    ).toEqual([]);
  });

  it('2. static AST gate self-test: catches synthetic channel.apiKey leaks while allowing safe masked/boolean checks', () => {
    const badSample = `
      function leak(c: any, channel: any, physicalChannel: any, recordLog: any) {
        console.error('upstream failed:', channel.apiKey);
        recordLog({ errorSummary: physicalChannel.apiKeys[0] });
        return c.json({ key: channel.apiKey, ok: Boolean(channel.apiKey) });
      }
    `;
    const badFindings = scanSourceForChannelApiKeyLeaks('synthetic-bad.ts', badSample);
    expect(badFindings.length).toBe(3);
    expect(badFindings.map((f) => f.sink)).toEqual([
      'console.error(...)',
      'recordLog(...)',
      'c.json(...)',
    ]);

    const safeSample = `
      function safe(c: any, channel: any) {
        console.info('key count:', channel.apiKeys.length);
        return c.json({
          hasKey: Boolean(channel.apiKey),
          masked: maskSecret(channel.apiKey),
          empty: channel.apiKey === '',
        });
      }
    `;
    expect(scanSourceForChannelApiKeyLeaks('synthetic-safe.ts', safeSample)).toEqual([]);
  });

  it('3. moderation unit checks: regex safety guard, multi-protocol text extraction & preview', () => {
    expect(isSafeModerationRegex('forbidden-\\d+')).toBe(true);
    expect(isSafeModerationRegex('(a+)+$')).toBe(false); // ReDoS nested quantifier rejected
    expect(isSafeModerationRegex('[unclosed')).toBe(false);

    const cfg = normalizeModerationConfig({
      enabled: true,
      mode: 'block',
      blockedKeywords: ['SECRET_TRIGGER', 'secret_trigger'],
      blockedPatterns: ['(a+)+', 'ban-code-[0-9]{4}'],
    });
    expect(cfg.blockedKeywords).toEqual(['SECRET_TRIGGER']);
    expect(cfg.blockedPatterns).toEqual(['ban-code-[0-9]{4}']);

    expect(previewModeration('hello ban-code-9012 world', cfg).action).toBe('block');
    expect(previewModeration('completely benign prompt', cfg).action).toBe('allow');

    const extracted = extractModerationInputText({
      messages: [
        { role: 'user', content: 'first line' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'second line' },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${'A'.repeat(3000)}` },
            },
          ],
        },
      ],
    });
    expect(extracted).toContain('first line');
    expect(extracted).toContain('second line');
    expect(extracted).not.toContain('AAAA');
  });

  it('4. end-to-end: built-in moderation block/audit modes, custom pre/post hooks, failOpen/failClosed, settings API, and zero upstream key leakage', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-mod-guard-'));
    const upstreamSecret = 'sk-upstream-super-secret-99887766';
    const upstreamSecret2 = 'sk-upstream-secondary-55443322';
    let upstreamHits = 0;
    let upstreamMode: 'ok' | 'bad_output' | 'leak_error' = 'ok';

    const upstream = await startMockUpstream((req, _body, res) => {
      upstreamHits += 1;
      if (upstreamMode === 'leak_error') {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            error: {
              message: `Upstream failure for Authorization: Bearer ${upstreamSecret} and backup ${upstreamSecret2}`,
            },
          }),
        );
        return;
      }
      const content =
        upstreamMode === 'bad_output'
          ? 'Here is prohibited_output_payload for testing'
          : 'Clean safe answer';
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      if (req.url?.includes('/messages')) {
        res.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'deepseek-v4.1-flash',
            content: [{ type: 'text', text: content }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 8 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: 'chatcmpl_1',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
      );
    });
    registerTestLoopbackOrigin(upstream.url);

    const config = loadConfig({
      dataDir: dir,
      dbPath: path.join(dir, 'test.db'),
      secret: 'test-secret-key-for-moderation-suite-32chars',
      host: '127.0.0.1',
      envAdminPassword: null,
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState(db);
    const moderation = new ModerationPipeline();
    const app = createApp({
      config,
      db,
      repo,
      runtime,
      moderation,
      startedAt: Date.now(),
    });

    cleanups.push(async () => {
      runtime.close();
      db.close();
      await upstream.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    repo.createChannel({
      name: 'mock-upstream-ch',
      providerPreset: 'custom',
      baseUrl: upstream.url,
      apiKey: upstreamSecret,
      apiKeys: [upstreamSecret, upstreamSecret2],
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'anthropic'],
      tier: 1,
      weight: 100,
    });
    const member = repo.createMember({
      name: 'mod-wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const issued = repo.createApiKey({
      name: 'mod-test-key',
      memberId: member.id,
    });
    const userKey = issued.plaintextKey;

    // 4.1 Verify GET /api/channels never leaks raw upstream keys
    const chListResp = await app.request('http://127.0.0.1/api/channels');
    expect(chListResp.status).toBe(200);
    const chListText = await chListResp.text();
    expect(chListText).not.toContain(upstreamSecret);
    expect(chListText).not.toContain(upstreamSecret2);

    // 4.2 Default disabled moderation: passes through with 0 extra headers
    const baselineResp = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'FORBIDDEN_WORD_TEST' }],
      }),
    });
    expect(baselineResp.status).toBe(200);
    expect(baselineResp.headers.get('x-flash-studio-moderation')).toBeNull();
    expect(upstreamHits).toBe(1);

    // 4.3 Enable built-in moderation via PATCH /api/settings + test sandbox endpoint
    const patchResp = await app.request('http://127.0.0.1/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        moderation: {
          enabled: true,
          mode: 'block',
          blockedKeywords: ['FORBIDDEN_WORD_TEST'],
          blockedPatterns: ['danger-\\d{3}'],
          blockMessage: 'Blocked by gateway compliance policy.',
        },
      }),
    });
    expect(patchResp.status).toBe(200);
    const patchJson = (await patchResp.json()) as {
      settings: { moderation: typeof DEFAULT_MODERATION_CONFIG };
    };
    expect(patchJson.settings.moderation.enabled).toBe(true);
    expect(patchJson.settings.moderation.blockedKeywords).toEqual([
      'FORBIDDEN_WORD_TEST',
    ]);

    const sandboxResp = await app.request(
      'http://127.0.0.1/api/settings/moderation/test',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'test danger-404 payload' }),
      },
    );
    expect(sandboxResp.status).toBe(200);
    const sandboxJson = (await sandboxResp.json()) as {
      action: string;
      category: string;
    };
    expect(sandboxJson.action).toBe('block');
    expect(sandboxJson.category).toBe('pattern_match');

    // 4.4 Block mode: blocks before upstream call (0 upstream hits, 0 wallet cost, 0 raw prompt in audit)
    const usedBeforeBlock = repo.getMemberById(member.id)!.usedCostCny;
    const blockedOpenAi = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'please process FORBIDDEN_WORD_TEST now' }],
      }),
    });
    expect(blockedOpenAi.status).toBe(400);
    expect(blockedOpenAi.headers.get('x-flash-studio-moderation')).toBe('blocked');
    const blockedBody = (await blockedOpenAi.json()) as {
      error: { type: string; message: string };
    };
    expect(blockedBody.error.type).toBe('content_policy_violation');
    expect(blockedBody.error.message).toBe('Blocked by gateway compliance policy.');
    expect(upstreamHits).toBe(1); // zero new upstream call
    expect(repo.getMemberById(member.id)!.usedCostCny).toBe(usedBeforeBlock);

    // Anthropic protocol also returns Anthropic-shaped error envelope
    const blockedAnthropic = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': userKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'trigger danger-777' }],
      }),
    });
    expect(blockedAnthropic.status).toBe(400);
    expect(blockedAnthropic.headers.get('x-flash-studio-moderation')).toBe('blocked');
    const anthBody = (await blockedAnthropic.json()) as {
      type: string;
      error: { type: string };
    };
    expect(anthBody.type).toBe('error');
    expect(anthBody.error.type).toBe('content_policy_violation');
    expect(upstreamHits).toBe(1);

    // Audit log records metadata ONLY (never stores user prompt text)
    const audits = db.listSecurityAuditLogs(20);
    const modAudits = audits.filter((a) => a.action === 'moderation_blocked');
    expect(modAudits.length).toBeGreaterThanOrEqual(2);
    const serializedAudits = JSON.stringify(modAudits);
    expect(serializedAudits).not.toContain('FORBIDDEN_WORD_TEST');
    expect(serializedAudits).not.toContain('danger-777');

    // 4.5 Audit mode: allows request to reach upstream and attaches flagged header
    db.updateSystemSettings({ moderation: { mode: 'audit' } });
    const auditResp = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'contains FORBIDDEN_WORD_TEST in audit mode' }],
      }),
    });
    expect(auditResp.status).toBe(200);
    expect(auditResp.headers.get('x-flash-studio-moderation')).toBe('flagged');
    expect(upstreamHits).toBe(2);

    // 4.6 Pluggable custom async post_response guardrail hook blocks unsafe model output
    db.updateSystemSettings({ moderation: { enabled: false } });
    moderation.registerHook({
      name: 'custom_output_guardrail',
      stages: ['post_response'],
      async evaluate(ctx) {
        if (ctx.text.includes('prohibited_output_payload')) {
          return {
            action: 'block',
            hookName: 'custom_output_guardrail',
            category: 'unsafe_output',
            reason: 'Output blocked by custom guardrail hook.',
            statusCode: 400,
          };
        }
        return null;
      },
    });
    upstreamMode = 'bad_output';
    const postBlockedResp = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'normal question' }],
      }),
    });
    expect(postBlockedResp.status).toBe(400);
    expect(postBlockedResp.headers.get('x-flash-studio-moderation')).toBe('blocked');
    const postBlockedText = await postBlockedResp.text();
    expect(postBlockedText).toContain('Output blocked by custom guardrail hook.');
    expect(postBlockedText).not.toContain('prohibited_output_payload');
    moderation.unregisterHook('custom_output_guardrail');

    // 4.7 Hook failure behavior: failOpen=true allows, failOpen=false returns 503
    upstreamMode = 'ok';
    moderation.registerHook({
      name: 'failing_external_moderator',
      stages: ['pre_request'],
      async evaluate() {
        throw new Error('external moderation service down');
      },
    });
    db.updateSystemSettings({ moderation: { failOpen: true } });
    const failOpenResp = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(failOpenResp.status).toBe(200);

    db.updateSystemSettings({ moderation: { failOpen: false } });
    const failClosedResp = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(failClosedResp.status).toBe(503);
    expect(failClosedResp.headers.get('x-flash-studio-moderation')).toBe('blocked');
    moderation.unregisterHook('failing_external_moderator');

    // 4.8 Runtime upstream key leak check: upstream error containing raw channel keys is redacted in response & DB logs
    db.updateSystemSettings({ moderation: { failOpen: true } });
    upstreamMode = 'leak_error';
    const errResp = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'trigger upstream error' }],
      }),
    });
    expect(errResp.status).toBeGreaterThanOrEqual(500);
    const errText = await errResp.text();
    expect(errText).not.toContain(upstreamSecret);
    expect(errText).not.toContain(upstreamSecret2);

    const logsResp = await app.request('http://127.0.0.1/api/logs?limit=20');
    expect(logsResp.status).toBe(200);
    const logsText = await logsResp.text();
    expect(logsText).not.toContain(upstreamSecret);
    expect(logsText).not.toContain(upstreamSecret2);
  });
});
