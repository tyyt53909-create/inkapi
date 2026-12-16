import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { ScopedPromoRepository } from '../server/db/scoped-promo-repo.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const dirs: string[] = [];
const connections: FlashDatabase[] = [];
function open(filename: string, singleMerchant = true) {
  const db = new FlashDatabase(filename, { singleMerchant });
  connections.push(db);
  return db;
}

function studio() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v019-m1-'));
  dirs.push(dataDir);
  const config = loadConfig({ dataDir, allowInProcessLoopback: true, secret: 'v019-test-only-secret-00000000000' });
  function start() {
    const db = open(config.dbPath);
    const repo = new FlashRepository(db, config.secret);
    const app = createApp({ config, db, repo, startedAt: Date.now() });
    return { db, repo, app };
  }
  return { config, start };
}

afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const json = (method: string, body: unknown) => ({
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

it('serves operator and user tools but blocks marketplace writes and settings on a blank install', async () => {
  const { app, db } = studio().start();
  for (const url of ['/api/settings', '/api/channels', '/api/payments/admin/config',
    '/api/verification/probes', '/api/me', '/api/me/keys', '/api/public/pricing']) {
    expect((await app.request(url)).status, url).toBe(200);
  }
  for (const url of ['/api/merchants', '/api/merchant-applications/x/approve', '/api/me/merchant-application',
    '/api/me/complaints', '/api/merchant/channels/batch-import', '/api/withdrawals/admin/x/approve',
    '/api/complaints/x/arbitrate', '/api/market/reputation', '/api/merchants/settle-due']) {
    const response = await app.request(url, json('POST', {}));
    expect(response.status, url).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'single_merchant_only' });
  }
  for (const change of [{ merchantOnboarding: 'open' }, { featureFlags: { publicMarket: true } }]) {
    expect((await app.request('/api/settings', json('PATCH', change))).status).toBe(403);
  }
  for (const bundle of [
    { settings: { featureFlags: { multiHopResale: true } } },
    { channels: [{ name: 'wrapper', protocols: ['openai-chat'], upstreamChannelName: 'root', enabled: false }] },
    { channels: [{ name: 'external', protocols: ['openai-chat'], ownerMerchantId: 'another' }] },
  ]) {
    const response = await app.request('/api/settings/import', json('POST', { bundle, dryRun: true }));
    expect(response.status).toBe(403);
  }
  const payout = { withdrawal: { mode: 'manual_review' } };
  expect((await app.request('/api/payments/admin/config', json('PATCH', payout))).status).toBe(403);
  expect((await app.request('/api/settings', json('PATCH', { rechargeNotice: 'test' }))).status).toBe(200);
  expect(db.getSystemSettings().rechargeNotice).toBe('test');
  const report = await app.request('/api/ledger/legacy-holds');
  expect(await report.json()).toEqual({ settlements: [], wallets: [], deposits: [], withdrawals: [] });
});

it('keeps historical liabilities private from signed-in buyers', async () => {
  const { db, repo, app } = studio().start();
  const identity = new IdentityRepository(db);
  await identity.createUser({ username: 'op_m1', password: 'TestPassword123!', role: 'operator' });
  const wallet = repo.createMember({ name: 'buyer', totalCostLimitCny: 10 });
  const buyer = { username: 'buyer_m1', password: 'TestPassword123!' };
  await identity.createUser({ ...buyer, role: 'user', walletMemberId: wallet.id });
  const login = await app.request('/api/auth/login', json('POST', buyer));
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const headers = { cookie };
  const me = await app.request('/api/me', { headers });
  expect(await me.json()).toMatchObject({ user: { role: 'user' }, merchants: [], merchantApplication: null });
  expect((await app.request('/api/ledger/legacy-holds', { headers })).status).toBe(403);
});

function snapshot(db: FlashDatabase) {
  const tables = ['members', 'scoped_promo_grants', 'user_subscriptions', 'payment_orders',
    'settlement_holds', 'withdrawal_requests', 'inflight_reservations', 'ledger_entries', 'channels', 'merchants'];
  return Object.fromEntries(tables.map(table => {
    const rows = db.raw.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
    expect(rows.length, table).toBeGreaterThan(0);
    return [table, rows];
  }));
}

function runScript(name: string, ...args: string[]) {
  return JSON.parse(execFileSync(process.execPath, [`scripts/${name}-db.mjs`, ...args, '--json'], {
    encoding: 'utf8',
  }));
}

it('isolates a populated 0021 database, preserves liabilities and restores a verified backup to a separate file', async () => {
  const { config, start } = studio();
  const old = open(config.dbPath, false);
  expect(old.listAppliedMigrations().some(m => m.id.startsWith('0021_'))).toBe(true);
  getSubscriptionRepository(old); // Initialize the same lazy columns as a running 0021 server.
  const payments = old.getSystemSettings().payments;
  old.updateSystemSettings({
    merchantOnboarding: 'open', featureFlags: { multiHopResale: true, publicMarket: true, merchantSelfService: true },
    payments: { ...payments, withdrawal: { ...payments.withdrawal, mode: 'manual_review' } },
  });
  const identity = new IdentityRepository(old);
  const source = new FlashRepository(old, config.secret);
  const wallet = source.createMember({ name: 'owner', totalCostLimitCny: 100 });
  const user = await identity.createUser({ username: 'legacy', role: 'user', walletMemberId: wallet.id });
  const merchant = identity.createMerchant({ name: 'legacy', ownerUserId: user.id, commissionRate: 0.05 });
  const channel: Parameters<FlashRepository['createChannel']>[0] = { protocols: ['openai-chat'], tier: 1, weight: 100, name: 'direct', providerPreset: 'custom', baseUrl: 'https://example.com/v1',
    apiKey: 'synthetic', upstreamModel: 'sample', enabled: true };
  const direct = source.createChannel(channel);
  const thirdParty = source.createChannel({ ...channel, name: 'external', ownerMerchantId: merchant.id });
  const wrapped = source.createChannel({ ...channel, name: 'wrapped', upstreamChannelId: thirdParty.id });
  new ScopedPromoRepository(old).createGrant({
    label: 'sample', userId: user.id, walletMemberId: wallet.id, totalMicroCny: 2_000_000, allowedModels: ['sample'],
  });
  const now = Date.now();
  old.raw.prepare('UPDATE members SET locked_cny = 1.25, withdrawal_locked_cny = 3 WHERE id = ?').run(wallet.id);
  old.raw.prepare(`INSERT INTO user_subscriptions
    (id,user_id,wallet_member_id,plan_code,started_at,expires_at,created_at,updated_at)
    VALUES ('sub',?,?,'plan_coding_lite',?,?,?,?)`).run(user.id, wallet.id, now, now + 86400000, now, now);
  old.raw.prepare(`INSERT INTO payment_orders
    (id,user_id,wallet_member_id,provider,channel_method,amount_micro_cny,created_at,updated_at)
    VALUES ('order',?,?,'epay','alipay',10000000,?,?)`).run(user.id, wallet.id, now, now);
  old.raw.prepare(`INSERT INTO inflight_reservations (id,kind,member_id,cost_micro,created_at,expires_at)
    VALUES ('req','proxy_cost',?,1000,?,?)`).run(wallet.id, now, now + 3600000);
  new LedgerRepository(old).insertEntries([
    { requestId: 'paid', accountType: 'wallet', accountId: wallet.id, kind: 'usage_charge', amountCny: -1.25 },
    { requestId: 'paid', accountType: 'merchant', accountId: merchant.id, kind: 'merchant_earning',
      merchantId: merchant.id, amountCny: 1.25 },
  ]);
  old.raw.prepare(`INSERT INTO settlement_holds
    (id,ledger_entry_id,request_id,merchant_id,amount_cny,created_at,matures_at)
    SELECT 'hold',id,'paid',?,1.25,?,? FROM ledger_entries WHERE kind='merchant_earning'`).run(merchant.id, now - 10, now - 1);
  old.raw.prepare(`INSERT INTO withdrawal_requests
    (id,merchant_id,user_id,wallet_member_id,amount_micro_cny,net_payout_micro_cny,payout_method,
     payout_account_enc,created_at,updated_at)
    VALUES ('wd',?,?,?,3000000,3000000,'alipay','fake-private-value',?,?)`)
    .run(merchant.id, user.id, wallet.id, now, now);
  const original = snapshot(old);
  old.close();

  const { db, repo, app } = start();
  expect(db.getSystemSettings()).toMatchObject({ merchantOnboarding: 'closed', payments: { withdrawal: { mode: 'disabled' } } });
  expect(Object.values(db.getSystemSettings().featureFlags).some(Boolean)).toBe(false);
  expect(repo.listChannels().map(c => c.id)).toEqual([direct.id]);
  expect(repo.getChannelById(wrapped.id)).toBeUndefined();
  expect(repo.deleteChannel(thirdParty.id)).toBe(false);
  expect(() => repo.updateChannel(direct.id, { ownerMerchantId: merchant.id })).toThrow();
  expect(() => repo.createChannel({ ...channel, upstreamChannelId: thirdParty.id })).toThrow();
  expect(new SettlementService(db, repo).settleDueHolds().settledHolds).toBe(0);
  const report = await app.request('/api/ledger/legacy-holds');
  const balances = await report.json();
  expect(balances).toEqual({
    deposits: [],
    withdrawals: [{ id: 'wd', merchantId: merchant.id, status: 'pending_review', amountMicroCny: 3000000 }],
    settlements: [{ merchantId: merchant.id, status: 'pending', entries: 1, amountMicroCny: 1250000 }],
    wallets: [{ memberId: wallet.id, lockedCny: 1.25, withdrawalLockedCny: 3 }],
  });
  expect(snapshot(db)).toEqual(original);
  const backup = runScript('backup', '--db', config.dbPath, '--out-dir', path.join(config.dataDir, 'backup'));
  expect(backup.ledgerZeroSumOk).toBe(true);
  const target = path.join(config.dataDir, 'restored.db');
  const restored = runScript('restore', '--from', backup.backupPath, '--db', target);
  expect(restored.sha256Verified).toBe(true);
  const copy = open(target);
  expect(snapshot(copy)).toEqual(original);
  expect(copy.getSettingRaw('merchantOnboarding')).toBe('open');
});
