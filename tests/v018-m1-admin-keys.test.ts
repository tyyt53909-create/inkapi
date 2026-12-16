import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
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
import { AdminKeysRepo } from '../server/db/repositories/admin-keys-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, LATEST_SCHEMA_VERSION } from '../server/db/sqlite.js';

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

function setupApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v018-m1-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'm1.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    modelPricing: [
      ...MAINSTREAM_RELAY_PRICING_PRESETS,
      ...DEFAULT_MODEL_PRICING,
    ],
  });

  const config = loadConfig({
    dataDir: dir,
    dbPath,
    secret: 'test-secret-for-v018-m1-admin-keys-0123456789',
    envAdminPassword: 'test-admin-password-v018-m1',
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

  const admin = identity.getUserByUsername('admin')!;
  const { rawToken: adminTok } = identity.createSession({ userId: admin.id });
  const cookie = `flash_studio_session=${adminTok}`;
  const baseHeaders = {
    Cookie: cookie,
    host: 'localhost:3456',
    origin: 'http://localhost:3456',
    'content-type': 'application/json',
  };
  return { db, repo, identity, app, cookie, baseHeaders };
}

function auditCount(db: FlashDatabase, action: string): number {
  const row = db.raw
    .prepare('SELECT COUNT(*) AS cnt FROM security_audit_logs WHERE action = ?')
    .get(action) as { cnt: number };
  return Number(row?.cnt ?? 0);
}

describe('v0.18.0 M1: Admin API Key + sub-key scopes', () => {
  it('migrates to user_version 11 (v10 reserved for email verification) and creates admin_api_keys with new columns', async () => {
    const { db } = setupApp();
    expect(db.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const tables = db.raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin_api_keys'",
      )
      .all() as Array<{ name: string }>;
    expect(tables.length).toBe(1);

    const keyCols = new Set(
      (
        db.raw.prepare('PRAGMA table_info(api_keys)').all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    expect(keyCols.has('scopes_json')).toBe(true);
    expect(keyCols.has('monthly_cost_limit_cny')).toBe(true);
    expect(keyCols.has('enforce_monthly_cost_limit')).toBe(true);

    const userCols = new Set(
      (
        db.raw.prepare('PRAGMA table_info(users)').all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    expect(userCols.has('totp_secret_enc')).toBe(true);
    expect(userCols.has('totp_enabled')).toBe(true);
    expect(userCols.has('totp_backup_codes_json')).toBe(true);
    expect(userCols.has('totp_last_used_counter')).toBe(true);

    const memberCols = new Set(
      (
        db.raw.prepare('PRAGMA table_info(members)').all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    expect(memberCols.has('monthly_cost_limit_cny')).toBe(true);
    expect(memberCols.has('enforce_monthly_cost_limit')).toBe(true);
    assertLedgerZeroSum(db);
  });

  it('admin key plaintext is returned once and is irreversible', async () => {
    const { db, app, baseHeaders } = setupApp();

    const createRes = await app.request('http://localhost:3456/api/admin-keys', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ name: 'nightly-bot', scopes: ['stats:read'] }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      key: Record<string, unknown>;
      plaintextKey: string;
    };
    expect(created.plaintextKey.startsWith('fs-admin-')).toBe(true);
    expect(String(created.key.keyPrefix).length).toBeGreaterThan(0);

    // 明文不可逆：库内仅存 key_hash，且 hash != 明文
    const stored = db.raw
      .prepare('SELECT key_hash, key_prefix FROM admin_api_keys WHERE id = ?')
      .get(String(created.key.id)) as {
      key_hash: string;
      key_prefix: string;
    };
    expect(stored.key_hash).not.toBe(created.plaintextKey);
    expect(stored.key_hash).toHaveLength(64);
    expect(stored.key_prefix).toBe(String(created.key.keyPrefix));

    // 列表不再返回明文与 hash
    const listRes = await app.request('http://localhost:3456/api/admin-keys', {
      headers: { Cookie: baseHeaders.Cookie },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { keys: Array<Record<string, unknown>> };
    expect(listed.keys.length).toBe(1);
    expect(listed.keys[0]!.plaintextKey).toBeUndefined();
    expect(listed.keys[0]!.keyHash).toBeUndefined();
    expect(listed.keys[0]!.key_hash).toBeUndefined();
    expect(listed.keys[0]!.scopes).toEqual(['stats:read']);

    // 明文可用：stats 白名单 + scope 吻合放行
    const okRes = await app.request(
      'http://localhost:3456/api/stats/overview',
      {
        headers: { authorization: `Bearer ${created.plaintextKey}` },
      },
    );
    expect(okRes.status).toBe(200);
    expect(auditCount(db, 'admin_key_used')).toBeGreaterThanOrEqual(1);

    // 吊销后立即 401
    const revokeRes = await app.request(
      `http://localhost:3456/api/admin-keys/${String(created.key.id)}/revoke`,
      { method: 'POST', headers: baseHeaders, body: '{}' },
    );
    expect(revokeRes.status).toBe(200);
    const deniedRes = await app.request(
      'http://localhost:3456/api/stats/overview',
      {
        headers: { authorization: `Bearer ${created.plaintextKey}` },
      },
    );
    expect(deniedRes.status).toBe(401);

    // 轮换返回新明文，旧明文失效
    const create2 = await app.request('http://localhost:3456/api/admin-keys', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ name: 'rotate-me', scopes: ['super'] }),
    });
    const c2 = (await create2.json()) as {
      key: Record<string, unknown>;
      plaintextKey: string;
    };
    const rotateRes = await app.request(
      `http://localhost:3456/api/admin-keys/${String(c2.key.id)}/rotate`,
      { method: 'POST', headers: baseHeaders, body: '{}' },
    );
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as {
      key: Record<string, unknown>;
      plaintextKey: string;
    };
    expect(rotated.plaintextKey).not.toBe(c2.plaintextKey);
    const oldGone = await app.request(
      'http://localhost:3456/api/stats/overview',
      {
        headers: { authorization: `Bearer ${c2.plaintextKey}` },
      },
    );
    expect(oldGone.status).toBe(401);
    const freshOk = await app.request(
      'http://localhost:3456/api/stats/overview',
      {
        headers: { authorization: `Bearer ${rotated.plaintextKey}` },
      },
    );
    expect(freshOk.status).toBe(200);
    assertLedgerZeroSum(db);
  });

  it('越 scope 的 Admin Key 得 403 且审计落盘；/v1 永不接受 Admin Key', async () => {
    const { db, app, baseHeaders } = setupApp();

    const createRes = await app.request('http://localhost:3456/api/admin-keys', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ name: 'stats-only', scopes: ['stats:read'] }),
    });
    const { plaintextKey } = (await createRes.json()) as {
      plaintextKey: string;
    };
    const bearer = { authorization: `Bearer ${plaintextKey}` };

    // 白名单内但 scope 不吻合：stats:read 的钥匙读 /api/logs/* 得 403
    const logsDenied = await app.request('http://localhost:3456/api/logs/', {
      headers: bearer,
    });
    expect(logsDenied.status).toBe(403);

    // 白名单内但 scope 不足：GET /api/admin-keys 需 keys:write
    const deniedBefore = auditCount(db, 'admin_key_denied');
    const listDenied = await app.request(
      'http://localhost:3456/api/admin-keys',
      { headers: bearer },
    );
    expect(listDenied.status).toBe(403);
    expect(auditCount(db, 'admin_key_denied')).toBeGreaterThan(deniedBefore);

    // scope 不足：stats:read 的钥匙 POST /api/keys（需 keys:write）得 403 + 审计落盘
    const keysDenied = await app.request('http://localhost:3456/api/keys', {
      method: 'POST',
      headers: {
        ...bearer,
        host: 'localhost:3456',
        origin: 'http://localhost:3456',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'should-not-create' }),
    });
    expect(keysDenied.status).toBe(403);
    const deniedRow = db.raw
      .prepare(
        "SELECT details_json FROM security_audit_logs WHERE action = 'admin_key_denied' AND details_json LIKE '%/api/keys%' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { details_json: string } | undefined;
    expect(deniedRow?.details_json).toContain('/api/keys');

    // /v1/* 永不接受 Admin Key：退化为普通子 Key 鉴权（401）
    const v1Denied = await app.request(
      'http://localhost:3456/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          ...bearer,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'gpt-4o-mini', messages: [] }),
      },
    );
    expect(v1Denied.status).toBe(401);
    assertLedgerZeroSum(db);
  });

  it('keys:write 的 Admin Key 可自动化签发子 Key（POST /api/keys 得 201）', async () => {
    const { db, app, baseHeaders } = setupApp();

    const createRes = await app.request('http://localhost:3456/api/admin-keys', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ name: 'automation-bot', scopes: ['keys:write'] }),
    });
    expect(createRes.status).toBe(201);
    const { plaintextKey } = (await createRes.json()) as {
      plaintextKey: string;
    };

    const issueRes = await app.request('http://localhost:3456/api/keys', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        host: 'localhost:3456',
        origin: 'http://localhost:3456',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'auto-issued-key' }),
    });
    expect(issueRes.status).toBe(201);
    const usedRow = db.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM security_audit_logs WHERE action = 'admin_key_used' AND details_json LIKE '%/api/keys%'",
      )
      .get() as { cnt: number };
    expect(usedRow.cnt).toBeGreaterThan(0);
    assertLedgerZeroSum(db);
  });

  it("scopes=['openai-chat'] 的子 Key 调 embeddings 得 403 scope_not_allowed", async () => {
    const { db, app, baseHeaders } = setupApp();

    // scope 门禁在路由/上游之前拦截，无需建渠道与 mock 上游
    // 通过运营接口签发带 scope 的子 Key（顺带覆盖 keys.ts zod）
    const createKeyRes = await app.request('http://localhost:3456/api/keys', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        name: 'chat-only-key',
        scopes: ['openai-chat'],
        bogus_scope_value: 'not-allowed',
      }),
    });
    expect(createKeyRes.status).toBe(201);
    const { plaintextKey, key } = (await createKeyRes.json()) as {
      plaintextKey: string;
      key: Record<string, unknown>;
    };
    expect(key.scopes).toEqual(['openai-chat']);

    const embRes = await app.request('http://localhost:3456/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'hello scope',
      }),
    });
    expect(embRes.status).toBe(403);
    const embBody = (await embRes.json()) as {
      error: { code?: string; type?: string };
    };
    expect(
      embBody.error.code === 'scope_not_allowed' ||
        embBody.error.type === 'scope_not_allowed',
    ).toBe(true);

    // scope 门禁落盘 request_logs（outcome=error），不产生费用
    const logRow = db.raw
      .prepare(
        'SELECT status_code, error_summary FROM request_logs ORDER BY created_at DESC LIMIT 1',
      )
      .get() as { status_code: number; error_summary: string };
    expect(logRow.status_code).toBe(403);
    expect(logRow.error_summary).toContain('openai-embeddings');
    assertLedgerZeroSum(db);
  });

  it('keys:write Admin Key 不能签发 super/无限制 Key，也不能轮换或吊销 super Key', async () => {
    const { db, app, baseHeaders } = setupApp();

    const botRes = await app.request('http://localhost:3456/api/admin-keys', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ name: 'limited-bot', scopes: ['keys:write'] }),
    });
    expect(botRes.status).toBe(201);
    const bot = (await botRes.json()) as { plaintextKey: string };
    const botHeaders = {
      authorization: `Bearer ${bot.plaintextKey}`,
      host: 'localhost:3456',
      origin: 'http://localhost:3456',
      'content-type': 'application/json',
    };

    const superAttempt = await app.request(
      'http://localhost:3456/api/admin-keys',
      {
        method: 'POST',
        headers: botHeaders,
        body: JSON.stringify({ name: 'escalated-super', scopes: ['super'] }),
      },
    );
    expect(superAttempt.status).toBe(403);
    expect(
      ((await superAttempt.json()) as { error: string }).error,
    ).toBe('admin_key_scope_escalation');

    const unlimitedAttempt = await app.request(
      'http://localhost:3456/api/admin-keys',
      {
        method: 'POST',
        headers: botHeaders,
        body: JSON.stringify({ name: 'escalated-unlimited', scopes: [] }),
      },
    );
    expect(unlimitedAttempt.status).toBe(403);

    // Minting an equal-or-lower privilege key remains allowed.
    const subsetAttempt = await app.request(
      'http://localhost:3456/api/admin-keys',
      {
        method: 'POST',
        headers: botHeaders,
        body: JSON.stringify({ name: 'subset-bot', scopes: ['keys:write'] }),
      },
    );
    expect(subsetAttempt.status).toBe(201);

    // Operator-owned `super` credential cannot be hijacked by the bot.
    const superRes = await app.request('http://localhost:3456/api/admin-keys', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ name: 'operator-super', scopes: ['super'] }),
    });
    const superKey = (await superRes.json()) as {
      key: { id: string };
    };
    const rotateDenied = await app.request(
      `http://localhost:3456/api/admin-keys/${superKey.key.id}/rotate`,
      { method: 'POST', headers: botHeaders, body: '{}' },
    );
    expect(rotateDenied.status).toBe(403);
    const revokeDenied = await app.request(
      `http://localhost:3456/api/admin-keys/${superKey.key.id}/revoke`,
      { method: 'POST', headers: botHeaders, body: '{}' },
    );
    expect(revokeDenied.status).toBe(403);
    expect(auditCount(db, 'admin_key_scope_escalation_denied')).toBe(4);
    assertLedgerZeroSum(db);
  });

  it('logs:read Admin Key 可读取 GET /api/logs 列表（无尾斜杠）', async () => {
    const { db, app, baseHeaders } = setupApp();
    const createRes = await app.request('http://localhost:3456/api/admin-keys', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ name: 'log-reader', scopes: ['logs:read'] }),
    });
    const { plaintextKey } = (await createRes.json()) as {
      plaintextKey: string;
    };
    const res = await app.request('http://localhost:3456/api/logs?limit=5', {
      headers: { authorization: `Bearer ${plaintextKey}` },
    });
    expect(res.status).toBe(200);
    assertLedgerZeroSum(db);
  });

  it('v9 直接升到 v11 时补齐 v10 邮箱 schema（后合并的 v10 不会被跳过）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v018-m1-v9-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'v9-to-v11.sqlite');

    // Build a current DB, then strip the v0.18 + email artifacts and pretend
    // it is a pure v9 database (the state before either parallel track ships).
    const db1 = new FlashDatabase(dbPath);
    db1.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS admin_api_keys;
      DROP INDEX IF EXISTS idx_users_email_lower;
      DROP TABLE IF EXISTS email_verification_codes;
      ALTER TABLE users DROP COLUMN email;
      ALTER TABLE users DROP COLUMN email_verified_at;
      PRAGMA user_version = 9;
    `);
    raw.close();

    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const userCols = new Set(
      (
        db2.raw.prepare('PRAGMA table_info(users)').all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    expect(userCols.has('email')).toBe(true);
    expect(userCols.has('email_verified_at')).toBe(true);
    expect(
      db2.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'email_verification_codes'",
        )
        .get(),
    ).toBeTruthy();
    expect(
      db2.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_users_email_lower'",
        )
        .get(),
    ).toBeTruthy();
    expect(
      db2.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin_api_keys'",
        )
        .get(),
    ).toBeTruthy();
  });

  it('v10 数据库升级 v11 保留邮箱数据并完成 v0.18 迁移', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v018-m1-v10-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'v10-to-v11.sqlite');

    const db1 = new FlashDatabase(dbPath);
    const updated = db1.raw
      .prepare(
        "UPDATE users SET email = 'ops@example.com', email_verified_at = 123 WHERE username = 'admin'",
      )
      .run();
    expect(Number(updated.changes)).toBe(1);
    db1.close();

    // Pretend the DB is at v10 and the v0.18 table does not exist yet.
    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP TABLE IF EXISTS admin_api_keys; PRAGMA user_version = 10;');
    raw.close();

    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const row = db2.raw
      .prepare(
        "SELECT email, email_verified_at FROM users WHERE username = 'admin'",
      )
      .get() as { email: string; email_verified_at: number };
    expect(row.email).toBe('ops@example.com');
    expect(Number(row.email_verified_at)).toBe(123);
    expect(
      db2.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin_api_keys'",
        )
        .get(),
    ).toBeTruthy();
  });

  it('P1-3: 非 super 的 keys:write Admin Key 禁止设置非 1x priceMultiplier 且禁止轮换子 Key（403 + 安全审计）', async () => {
    const { app, db, repo } = setupApp();
    const adminKeys = new AdminKeysRepo(db);

    const limited = adminKeys.createAdminKey({
      name: 'keys-write-only',
      scopes: ['keys:write'],
      createdByUserId: 'usr_admin',
    });
    const superKey = adminKeys.createAdminKey({
      name: 'super-admin-key',
      scopes: ['super'],
      createdByUserId: 'usr_admin',
    });
    const limitedHeaders = {
      authorization: `Bearer ${limited.plaintextKey}`,
      'content-type': 'application/json',
    };
    const superHeaders = {
      authorization: `Bearer ${superKey.plaintextKey}`,
      'content-type': 'application/json',
    };

    const member = repo.createMember({ name: 'alice-wallet' });

    // 1. keys:write Admin Key 设置 priceMultiplier !== 1 -> 403
    const discountDenied = await app.request('http://localhost:3456/api/keys', {
      method: 'POST',
      headers: limitedHeaders,
      body: JSON.stringify({
        name: 'cheap-key',
        memberId: member.id,
        priceMultiplier: 0.01,
      }),
    });
    expect(discountDenied.status).toBe(403);
    expect(((await discountDenied.json()) as { error: string }).error).toBe(
      'admin_key_scope_insufficient',
    );

    // 2. keys:write Admin Key 默认倍率（省略或 1.0）-> 允许 201
    const defaultOk = await app.request('http://localhost:3456/api/keys', {
      method: 'POST',
      headers: limitedHeaders,
      body: JSON.stringify({
        name: 'normal-key',
        memberId: member.id,
        priceMultiplier: 1,
      }),
    });
    expect(defaultOk.status).toBe(201);
    const created = (await defaultOk.json()) as { key: { id: string } };

    // 3. keys:write Admin Key 轮换子 Key -> 403（必须 super）
    const rotateDenied = await app.request(
      `http://localhost:3456/api/keys/${created.key.id}/rotate`,
      {
        method: 'POST',
        headers: limitedHeaders,
        body: '{}',
      },
    );
    expect(rotateDenied.status).toBe(403);
    expect(((await rotateDenied.json()) as { error: string }).error).toBe(
      'admin_key_scope_insufficient',
    );

    // 4. super Admin Key 允许设置倍率与轮换子 Key
    const superCreateOk = await app.request('http://localhost:3456/api/keys', {
      method: 'POST',
      headers: superHeaders,
      body: JSON.stringify({
        name: 'vip-key',
        memberId: member.id,
        priceMultiplier: 2.5,
      }),
    });
    expect(superCreateOk.status).toBe(201);

    const superRotateOk = await app.request(
      `http://localhost:3456/api/keys/${created.key.id}/rotate`,
      {
        method: 'POST',
        headers: superHeaders,
        body: '{}',
      },
    );
    expect(superRotateOk.status).toBe(200);

    // 5. 安全审计日志完整记录两次越权拦截
    const deniedAudits = db.raw
      .prepare(
        `SELECT action, details_json FROM security_audit_logs
         WHERE action = 'admin_key_denied'
         ORDER BY created_at ASC`,
      )
      .all() as Array<{ action: string; details_json: string }>;
    const reasons = deniedAudits.map((row) => {
      const parsed = JSON.parse(row.details_json) as { reason?: string };
      return parsed.reason ?? '';
    });
    expect(reasons).toContain('admin_key_price_multiplier_forbidden');
    expect(reasons).toContain('admin_key_scope_insufficient');
  });
});
