import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { AlertNotifier } from '../server/core/notifier.js';
import {
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import {
  computeDailyCostSurge,
  formatDailyCostSurgeText,
} from '../server/routes/stats/trends-diagnostics.js';
import {
  checkMonthlyCap,
  getMemberMonthlyCostCny,
} from '../server/core/quota-billing.js';
import {
  getBeijingDateKey,
  getBeijingDayStartMs,
} from '../server/core/time.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { buildBuyerUsageStats } from '../server/routes/me-stats.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    try { db.close(); } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type MockHandler = (req: http.IncomingMessage, res: http.ServerResponse, buf: Buffer) => void;

async function startMockServer(handler: MockHandler, counter: { calls: number }) {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { counter.calls += 1; handler(req, res, Buffer.concat(chunks)); });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

const CHAT_OK = JSON.stringify({ id: 'chatcmpl-m5', object: 'chat.completion', created: 1, model: 'm5-model', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });

function assertLedgerZeroSum(db: FlashDatabase) {
  const row = db.raw.prepare('SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries').get() as { sum_micro: number };
  expect(Object.is(row.sum_micro, -0) ? 0 : row.sum_micro).toBe(0);
}

function setupApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v018-m1-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'm1.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({ modelPricing: [...MAINSTREAM_RELAY_PRICING_PRESETS, ...DEFAULT_MODEL_PRICING] });
  const config = loadConfig({ dataDir: dir, dbPath, secret: 'test-secret-for-v018-m1-admin-keys-0123456789', envAdminPassword: 'test-admin-password-v018-m1' });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const runtime = new RuntimeState(db);
  const app = createApp({ config, db, repo, identity, runtime, merchantPortal, startedAt: Date.now() });
  const admin = identity.getUserByUsername('admin')!;
  const { rawToken: adminTok } = identity.createSession({ userId: admin.id });
  const cookie = `flash_studio_session=${adminTok}`;
  const baseHeaders = { Cookie: cookie, host: 'localhost:3456', origin: 'http://localhost:3456', 'content-type': 'application/json' };
  return { db, repo, identity, runtime, app, baseHeaders };
}

function seedHourlyCost(db: FlashDatabase, opts: { apiKeyId: string; dateKey: string; hourStartMs: number; requestModel?: string; costCny?: number; inputTokens?: number; outputTokens?: number }) {
  const model = opts.requestModel ?? 'm5-model';
  const inTok = opts.inputTokens ?? 0;
  const outTok = opts.outputTokens ?? 0;
  db.raw.prepare(`INSERT INTO hourly_stats (hour_start_ms, is_off_peak, date_key, channel_id, api_key_id, request_model, upstream_model, channel_source_type, channel_tier, requests, success_requests, input_tokens, output_tokens, cost_cny, billable_requests, billable_input_tokens, billable_output_tokens, billable_request_units) VALUES (?, 0, ?, '', ?, ?, ?, 'official_payg', 1, 1, 1, ?, ?, ?, 1, ?, ?, 1)`).run(opts.hourStartMs, opts.dateKey, opts.apiKeyId, model, model, inTok, outTok, opts.costCny ?? 0, inTok, outTok);
}

function seedChannel(repo: FlashRepository, baseUrl: string) {
  repo.createChannel({ name: 'M5 Node', providerPreset: 'custom', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-m5', upstreamModel: 'm5-model', modelPatterns: ['m5-model'], protocols: ['openai-chat'], tier: 1 });
}

async function postChat(app: ReturnType<typeof createApp>, token: string) {
  return app.request('http://localhost:3456/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm5-model', messages: [{ role: 'user', content: 'hi' }] }) });
}

function expectMonthly403(body: { error: { code?: string; type?: string } }) {
  expect(body.error.code === 'quota_exceeded_monthly' || body.error.type === 'quota_exceeded_monthly').toBe(true);
}

describe('v0.18.0 M5: cost budget center', () => {
  it('key monthly cap exceeded -> 403 quota_exceeded_monthly, zero upstream cost', async () => {
    const { db, repo, app, baseHeaders } = setupApp();
    const counter = { calls: 0 };
    const upstream = await startMockServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(CHAT_OK); }, counter);
    seedChannel(repo, upstream.baseUrl);
    // CRUD passthrough: keys.ts zod accepts monthly fields
    const createRes = await app.request('http://localhost:3456/api/keys', { method: 'POST', headers: baseHeaders, body: JSON.stringify({ name: 'm5-capped-key', monthlyCostLimitCny: 5, enforceMonthlyCostLimit: true }) });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { plaintextKey: string; key: { id: string; monthlyCostLimitCny: number; enforceMonthlyCostLimit: boolean } };
    expect(created.key.monthlyCostLimitCny).toBe(5);
    expect(created.key.enforceMonthlyCostLimit).toBe(true);
    seedHourlyCost(db, { apiKeyId: created.key.id, dateKey: getBeijingDateKey(Date.now()), hourStartMs: Math.floor(Date.now() / 3_600_000) * 3_600_000, costCny: 10 });
    const res = await postChat(app, created.plaintextKey);
    expect(res.status).toBe(403);
    expectMonthly403((await res.json()) as { error: { code?: string } });
    expect(counter.calls).toBe(0);
    const logRow = db.raw.prepare('SELECT status_code FROM request_logs ORDER BY created_at DESC LIMIT 1').get() as { status_code: number };
    expect(logRow.status_code).toBe(403);
    assertLedgerZeroSum(db);
  });

  it('member monthly cap exceeded -> 403 with member message', async () => {
    const { db, repo, app, baseHeaders } = setupApp();
    const counter = { calls: 0 };
    const upstream = await startMockServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(CHAT_OK); }, counter);
    seedChannel(repo, upstream.baseUrl);
    // CRUD passthrough: members.ts zod accepts monthly fields
    const memRes = await app.request('http://localhost:3456/api/members', { method: 'POST', headers: baseHeaders, body: JSON.stringify({ name: 'm5-team', monthlyCostLimitCny: 8, enforceMonthlyCostLimit: true }) });
    expect(memRes.status).toBe(201);
    const memCreated = (await memRes.json()) as { member: { id: string; monthlyCostLimitCny: number } };
    expect(memCreated.member.monthlyCostLimitCny).toBe(8);
    const keyRes = await app.request('http://localhost:3456/api/keys', { method: 'POST', headers: baseHeaders, body: JSON.stringify({ name: 'm5-member-key', memberId: memCreated.member.id }) });
    expect(keyRes.status).toBe(201);
    const keyCreated = (await keyRes.json()) as { plaintextKey: string; key: { id: string } };
    seedHourlyCost(db, { apiKeyId: keyCreated.key.id, dateKey: getBeijingDateKey(Date.now()), hourStartMs: Math.floor(Date.now() / 3_600_000) * 3_600_000, costCny: 20 });
    const res = await postChat(app, keyCreated.plaintextKey);
    expect(res.status).toBe(403);
    expectMonthly403((await res.json()) as { error: { code?: string } });
    expect(counter.calls).toBe(0);
    assertLedgerZeroSum(db);
  });

  it('unenforced monthly cap behaves like v0.17 (passes through)', async () => {
    const { db, repo, app } = setupApp();
    const counter = { calls: 0 };
    const upstream = await startMockServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(CHAT_OK); }, counter);
    seedChannel(repo, upstream.baseUrl);
    // enforce=0 with a tiny limit must NOT block (v0.17 behaviour)
    const { plaintextKey, record } = repo.createApiKey({ name: 'm5-open-key', monthlyCostLimitCny: 0.01, enforceMonthlyCostLimit: false });
    seedHourlyCost(db, { apiKeyId: record.id, dateKey: getBeijingDateKey(Date.now()), hourStartMs: Math.floor(Date.now() / 3_600_000) * 3_600_000, costCny: 99 });
    const res = await postChat(app, plaintextKey);
    expect(res.status).toBe(200);
    expect(counter.calls).toBe(1);
    assertLedgerZeroSum(db);
  });

  it('+50% day-over-day surge triggers an alert message with percent', async () => {
    const { db, repo } = setupApp();
    db.updateSystemSettings({ modelPricing: [{ pattern: '*', label: 'test-flat', inputPerM: 1000, cacheReadPerM: 1000, outputPerM: 2000, offPeakDiscount: false }] });
    const now = Date.now();
    const todayStart = getBeijingDayStartMs(now);
    // yesterday ¥100 (100k input tokens), today ¥150 -> +50.0%
    seedHourlyCost(db, { apiKeyId: 'surge-key', dateKey: getBeijingDateKey(todayStart - 12 * 3_600_000), hourStartMs: todayStart - 12 * 3_600_000, requestModel: 'surge-model', inputTokens: 100_000 });
    seedHourlyCost(db, { apiKeyId: 'surge-key', dateKey: getBeijingDateKey(todayStart + 12 * 3_600_000), hourStartMs: todayStart + 12 * 3_600_000, requestModel: 'surge-model', inputTokens: 150_000 });
    const surge = computeDailyCostSurge(db, now);
    expect(surge.breached).toBe(true);
    expect(typeof surge.surgePct === 'number' && surge.surgePct >= 50).toBe(true);
    const text = formatDailyCostSurgeText(surge);
    expect(text).toContain('%');
    expect(text).toContain(surge.todayCostCny.toFixed(2));
    // end-to-end through the threshold checker with a live webhook receiver
    const received: Array<{ event: string; message: string }> = [];
    const hook = await startMockServer((_req, res, buf) => {
      try {
        const parsed = JSON.parse(buf.toString()) as { event?: string; message?: string; title?: string };
        received.push({ event: String(parsed.event ?? ''), message: `${String(parsed.title ?? '')}\n${String(parsed.message ?? '')}` });
      } catch { /* ignore malformed */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }, { calls: 0 });
    db.updateSystemSettings({ webhook: { enabled: true, provider: 'generic', url: `${hook.baseUrl}/hook`, telegramChatId: '', minIntervalSec: 10, events: { allUnavailable: false, fallbackTier: false, channelCooldown: false, quotaGuard: false, budgetAlert: true, channelErrorRate: false, channelQuarantined: false } } });
    const maintenance = new BackgroundMaintenance(db, repo, new RuntimeState(db), new AlertNotifier(db));
    expect(maintenance.runThresholdAlertCheck(now).dailyCostSurgeAlerts).toBe(1);
    await new Promise((r) => setTimeout(r, 150));
    const surgePosts = received.filter((p) => p.event === 'budget_alert');
    expect(surgePosts.length).toBeGreaterThanOrEqual(1);
    expect(surgePosts[0]!.message).toContain('%');
  });

  it('buyer model attribution sums to total spent (tolerance 1e-6)', async () => {
    const { db, repo, identity } = setupApp();
    const user = await identity.createUser({ username: 'm5-buyer', password: '{{SECRET_eg9prk2w}}', role: 'user' });
    const keyA = repo.createApiKey({ name: 'm5-a', ownerUserId: user.id }).record;
    const keyB = repo.createApiKey({ name: 'm5-b', ownerUserId: user.id }).record;
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const dateKey = getBeijingDateKey(Date.now());
    seedHourlyCost(db, { apiKeyId: keyA.id, dateKey, hourStartMs: hour, requestModel: 'm-x', costCny: 1.5 });
    seedHourlyCost(db, { apiKeyId: keyA.id, dateKey, hourStartMs: hour, requestModel: 'm-y', costCny: 2.25 });
    seedHourlyCost(db, { apiKeyId: keyB.id, dateKey, hourStartMs: hour, requestModel: 'm-x', costCny: 0.75 });
    const stats = buildBuyerUsageStats({ db, ownerUserId: user.id, days: 7 });
    expect(stats.totals.spentCny).toBeCloseTo(4.5, 6);
    expect(Math.abs(stats.byModel.reduce((s, m) => s + m.spentCny, 0) - stats.totals.spentCny)).toBeLessThan(1e-6);
    expect(stats.byModel.map((m) => m.model).sort()).toEqual(['m-x', 'm-y']);
    assertLedgerZeroSum(db);
  });

  it('删除已满额子 Key 后 Member 月消费不清零（ledger 兜底防绕过）', async () => {
    const { db, repo } = setupApp();
    const member = repo.createMember({
      name: 'm5-survivor',
      monthlyCostLimitCny: 15,
      enforceMonthlyCostLimit: true,
    });
    const key = repo.createApiKey({
      name: 'm5-delete-me',
      memberId: member.id,
    }).record;
    const now = Date.now();
    const hour = Math.floor(now / 3_600_000) * 3_600_000;
    const dateKey = getBeijingDateKey(now);
    seedHourlyCost(db, {
      apiKeyId: key.id,
      dateKey,
      hourStartMs: hour,
      costCny: 20,
    });
    // Real proxy usage also writes a wallet-keyed ledger charge, which is not
    // tied to the api_keys row and survives the buyer's hard delete.
    db.raw
      .prepare(
        `INSERT INTO ledger_entries
           (id, created_at, request_id, account_type, account_id, kind,
            amount_cny, merchant_id, hop, note)
         VALUES (?, ?, NULL, 'wallet', ?, 'usage_charge', ?, NULL, 0, '')`,
      )
      .run('led_m5_survive_charge', now, member.id, -20);
    db.raw
      .prepare(
        `INSERT INTO ledger_entries
           (id, created_at, request_id, account_type, account_id, kind,
            amount_cny, merchant_id, hop, note)
         VALUES (?, ?, NULL, 'platform', 'platform', 'platform_commission',
                 20, NULL, 0, '')`,
      )
      .run('led_m5_survive_commission', now);

    expect(getMemberMonthlyCostCny(db, member.id, now)).toBeCloseTo(20, 6);
    const deleted = db.raw
      .prepare('DELETE FROM api_keys WHERE id = ?')
      .run(key.id);
    expect(Number(deleted.changes)).toBe(1);

    // The hourly INNER JOIN lost the key, but the ledger still blocks the cap.
    expect(getMemberMonthlyCostCny(db, member.id, now)).toBeCloseTo(20, 6);
    const decision = checkMonthlyCap({
      db,
      apiKey: {
        id: key.id,
        monthlyCostLimitCny: null,
        enforceMonthlyCostLimit: false,
      },
      member,
      now,
    });
    expect(decision.breach?.scope).toBe('member');
    assertLedgerZeroSum(db);
  });
});
