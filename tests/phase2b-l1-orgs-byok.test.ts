import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  getOrgCascadeLeaseManager,
} from '../server/core/orgs/budget-cascade.js';
import { sanitizeOrgCsvCell } from '../server/core/orgs/export.js';
import { getBeijingMonthKey } from '../server/core/orgs/types.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { AdminKeysRepo } from '../server/db/repositories/admin-keys-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { P2B_ORGS_MIGRATION_ID } from '../server/db/sqlite/migrations-p2b-orgs.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];
const openRuntimes: RuntimeState[] = [];

function createTempDir(prefix = 'flash-p2b-orgs-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

async function startMockUpstream(
  handler?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: string,
  ) => void,
): Promise<{
  baseUrl: string;
  hits: () => number;
  lastAuthHeader: () => string;
  setMode: (mode: 'ok' | 'fail500' | 'slow' | 'sse_long') => void;
}> {
  let hitCount = 0;
  let lastAuth = '';
  let mode: 'ok' | 'fail500' | 'slow' | 'sse_long' = 'ok';

  const server = http.createServer(async (req, res) => {
    hitCount += 1;
    lastAuth = String(req.headers.authorization ?? req.headers['x-api-key'] ?? '');
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    if (handler) {
      handler(req, res, rawBody);
      return;
    }
    if (mode === 'fail500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'simulated upstream failure' } }));
      return;
    }
    if (mode === 'slow') {
      await new Promise((r) => setTimeout(r, 120));
    }
    if (mode === 'sse_long') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      const chunkText = 'token '.repeat(400);
      for (let i = 0; i < 6; i++) {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl_sse_${hitCount}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: chunkText }, finish_reason: null }],
          })}\n\n`,
        );
        await new Promise((r) => setTimeout(r, 15));
      }
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl_sse_${hitCount}`,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 4000, total_tokens: 5000 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `chatcmpl_${hitCount}`,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok from mock' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 100_000,
          completion_tokens: 100_000,
          total_tokens: 200_000,
        },
      }),
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock upstream');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return {
    baseUrl,
    hits: () => hitCount,
    lastAuthHeader: () => lastAuth,
    setMode: (m) => {
      mode = m;
    },
  };
}

function setupEnv() {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash.db');
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'p2b-orgs-test-secret-0123456789abcdef',
    adminPassword: 'AdminPassword123!',
  });
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    publicModelId: 'deepseek-chat',
    verification: {
      ...db.getSystemSettings().verification,
      enabled: false,
      tokenAuditEnabled: false,
      companionSampleRate: 0,
    },
    modelPricing: [
      {
        pattern: 'deepseek-*',
        label: 'Test DeepSeek',
        inputPerM: 10, // ¥10 / 1M input (0.1M = ¥1.00)
        cacheReadPerM: 1,
        cacheWritePerM: 10,
        outputPerM: 10, // ¥10 / 1M output (0.1M = ¥1.00)
        offPeakDiscount: false,
      },
      {
        pattern: '*',
        label: 'Test Catch-All',
        inputPerM: 10,
        cacheReadPerM: 1,
        cacheWritePerM: 10,
        outputPerM: 10,
        offPeakDiscount: false,
      },
    ],
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  openRuntimes.push(runtime);
  const app = createApp({
    config,
    db,
    startedAt: Date.now(),
    repo,
    identity,
    runtime,
  });
  return { dataDir, dbPath, config, db, repo, identity, runtime, app };
}

async function createUserWithFundedWallet(
  env: ReturnType<typeof setupEnv>,
  username: string,
  displayName: string,
  walletCny: number,
  role: 'user' | 'operator' = 'user',
): Promise<{ userId: string; walletId: string; cookie: string }> {
  const member = env.repo.createMember({
    name: `wallet_${username}`,
    totalCostLimitCny: walletCny,
    enforceTotalCostLimit: true,
  });
  const user = await env.identity.createUser({
    username,
    displayName,
    password: 'Password123!',
    role,
    walletMemberId: member.id,
    mustChangePassword: false,
  });
  const loginRes = await env.app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'Password123!' }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = extractSessionCookie(loginRes);
  expect(cookie).toContain('flash_studio_session=');
  return { userId: user.id, walletId: member.id, cookie };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openRuntimes.length > 0) {
    try {
      openRuntimes.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 2B-1: Organizations, 3-Layer Budget Cascade, BYOK & Audit R3 Memo #2', () => {
  it('1. migration 0018 cold start + v17 upgrade idempotency + INTEGER micro-CNY schema', () => {
    const dir = createTempDir('flash-p2b-mig-');
    const coldPath = path.join(dir, 'cold.sqlite');

    const db1 = new FlashDatabase(coldPath);
    const migs1 = db1.listAppliedMigrations();
    expect(migs1.map((m) => m.id)).toContain(P2B_ORGS_MIGRATION_ID);

    // Verify all 6 new tables exist & money columns are INTEGER
    const orgCols = db1.raw
      .prepare('PRAGMA table_info(organizations)')
      .all() as Array<{ name: string; type: string }>;
    const colTypes = new Map(orgCols.map((c) => [c.name, c.type.toUpperCase()]));
    expect(colTypes.get('wallet_balance_micro_cny')).toBe('INTEGER');
    expect(colTypes.get('used_micro_cny')).toBe('INTEGER');
    expect(colTypes.get('monthly_budget_micro_cny')).toBe('INTEGER');

    const keyCols = new Set(
      (
        db1.raw.prepare('PRAGMA table_info(api_keys)').all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    expect(keyCols.has('org_id')).toBe(true);
    expect(keyCols.has('org_project_id')).toBe(true);

    const logCols = new Set(
      (
        db1.raw.prepare('PRAGMA table_info(request_logs)').all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    expect(logCols.has('org_id')).toBe(true);
    expect(logCols.has('org_project_id')).toBe(true);
    expect(logCols.has('byok_channel_id')).toBe(true);
    db1.close();

    // Idempotent reopen preserves exact migration timestamps
    const db2 = new FlashDatabase(coldPath);
    openDbs.push(db2);
    expect(db2.listAppliedMigrations()).toEqual(migs1);

    // Simulate legacy v17 (pre-0018) database upgrading cleanly
    const v17Path = path.join(dir, 'v17.sqlite');
    const seed = new FlashDatabase(v17Path);
    seed.close();
    const raw = new DatabaseSync(v17Path);
    raw.exec(`
      DELETE FROM schema_migrations WHERE id = '${P2B_ORGS_MIGRATION_ID}';
      DROP TABLE IF EXISTS organizations;
      DROP TABLE IF EXISTS org_memberships;
      DROP TABLE IF EXISTS org_projects;
      DROP TABLE IF EXISTS org_byok_channels;
      DROP TABLE IF EXISTS org_usage_buckets;
      DROP TABLE IF EXISTS org_budget_alerts;
    `);
    raw.close();

    const upgraded = new FlashDatabase(v17Path);
    openDbs.push(upgraded);
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      P2B_ORGS_MIGRATION_ID,
    );
    const hasOrgTable = Boolean(
      upgraded.raw
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'organizations'",
        )
        .get(),
    );
    expect(hasOrgTable).toBe(true);
  });

  it('2. cross-tenant IDOR zero-tolerance matrix + RBAC (owner/member/viewer) + non-super Admin Key block + last-owner guard', async () => {
    const env = setupEnv();
    const ownerA = await createUserWithFundedWallet(env, 'owner_a', 'Owner A', 100);
    const memberA = await createUserWithFundedWallet(env, 'member_a', 'Member A', 20);
    const viewerA = await createUserWithFundedWallet(env, 'viewer_a', 'Viewer A', 10);
    const ownerB = await createUserWithFundedWallet(env, 'owner_b', 'Owner B', 100);
    const opUser = await createUserWithFundedWallet(env, 'op_user', 'Op User', 50, 'operator');

    // Create Org A and Org B
    const createARes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Studio Alpha',
        slug: 'studio-alpha',
        monthlyBudgetMicroCny: 50_000_000,
      }),
    });
    expect(createARes.status).toBe(201);
    const orgAId = ((await createARes.json()) as { org: { id: string } }).org.id;

    const createBRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: ownerB.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Studio Beta', slug: 'studio-beta' }),
    });
    expect(createBRes.status).toBe(201);
    const orgBId = ((await createBRes.json()) as { org: { id: string } }).org.id;

    // Owner A invites memberA and viewerA
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}/members`, {
          method: 'POST',
          headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'member_a',
            role: 'member',
            monthlyBudgetMicroCny: 10_000_000,
          }),
        })
      ).status,
    ).toBe(201);

    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}/members`, {
          method: 'POST',
          headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'viewer_a', role: 'viewer' }),
        })
      ).status,
    ).toBe(201);

    // Owner A creates a BYOK channel (using mock registered loopback origin)
    const mockByok = await startMockUpstream();
    const byokCreateRes = await env.app.request(`/api/orgs/${orgAId}/byok-channels`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Alpha BYOK',
        baseUrl: mockByok.baseUrl,
        apiKey: 'sk-alpha-super-secret-123456',
        protocols: ['openai-chat'],
        models: ['deepseek-chat'],
      }),
    });
    expect(byokCreateRes.status).toBe(201);
    const byokId = (
      (await byokCreateRes.json()) as { channel: { id: string } }
    ).channel.id;

    // --- Cross-tenant IDOR matrix: Owner B cannot touch ANYTHING in Org A ---
    const idorCalls: Array<Promise<Response>> = [
      env.app.request(`/api/orgs/${orgAId}`, { headers: { cookie: ownerB.cookie } }),
      env.app.request(`/api/orgs/${orgAId}`, {
        method: 'PATCH',
        headers: { cookie: ownerB.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Hacked' }),
      }),
      env.app.request(`/api/orgs/${orgAId}/fund`, {
        method: 'POST',
        headers: { cookie: ownerB.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ amountMicroCny: 1_000_000 }),
      }),
      env.app.request(`/api/orgs/${orgAId}/members`, {
        headers: { cookie: ownerB.cookie },
      }),
      env.app.request(`/api/orgs/${orgAId}/members/${memberA.userId}`, {
        method: 'DELETE',
        headers: { cookie: ownerB.cookie },
      }),
      env.app.request(`/api/orgs/${orgAId}/byok-channels`, {
        headers: { cookie: ownerB.cookie },
      }),
      env.app.request(`/api/orgs/${orgAId}/byok-channels/${byokId}`, {
        method: 'DELETE',
        headers: { cookie: ownerB.cookie },
      }),
      env.app.request(`/api/orgs/${orgAId}/billing`, {
        headers: { cookie: ownerB.cookie },
      }),
      env.app.request(`/api/orgs/${orgAId}/billing/export?format=csv`, {
        headers: { cookie: ownerB.cookie },
      }),
    ];
    for (const resp of await Promise.all(idorCalls)) {
      expect([403, 404]).toContain(resp.status);
    }

    // --- Admin Key guard: non-super Admin Key AND non-member super Admin Key blocked ---
    const adminKeysRepo = new AdminKeysRepo(env.db);
    const nonSuperAdmin = adminKeysRepo.createAdminKey({
      name: 'readonly-admin',
      scopes: ['stats:read', 'logs:read', 'keys:write'],
      createdByUserId: ownerA.userId,
    });
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}`, {
          headers: { authorization: `Bearer ${nonSuperAdmin.plaintextKey}` },
        })
      ).status,
    ).toBe(403);

    const outsiderSuperAdmin = adminKeysRepo.createAdminKey({
      name: 'outsider-super',
      scopes: ['super'],
      createdByUserId: opUser.userId,
    });
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}`, {
          headers: { authorization: `Bearer ${outsiderSuperAdmin.plaintextKey}` },
        })
      ).status,
    ).toBe(403);

    // --- Role matrix inside Org A ---
    // Member: cannot update org, cannot write BYOK, cannot export billing, sees only self in billing/members
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}`, {
          method: 'PATCH',
          headers: { cookie: memberA.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Nope' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}/byok-channels`, {
          method: 'POST',
          headers: { cookie: memberA.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Hack',
            baseUrl: mockByok.baseUrl,
            apiKey: 'sk-123456',
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}/billing/export?format=csv`, {
          headers: { cookie: memberA.cookie },
        })
      ).status,
    ).toBe(403);

    const memberBillingRes = await env.app.request(`/api/orgs/${orgAId}/billing`, {
      headers: { cookie: memberA.cookie },
    });
    expect(memberBillingRes.status).toBe(200);
    const memberBilling = (await memberBillingRes.json()) as {
      scopedToSelf: boolean;
      byMember: Array<{ userId: string }>;
    };
    expect(memberBilling.scopedToSelf).toBe(true);
    expect(memberBilling.byMember.map((m) => m.userId)).toEqual([memberA.userId]);

    // Viewer: can read full billing & export CSV, CANNOT view BYOK, CANNOT issue keys, CANNOT modify org
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}/billing`, {
          headers: { cookie: viewerA.cookie },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}/billing/export?format=csv`, {
          headers: { cookie: viewerA.cookie },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}/byok-channels`, {
          headers: { cookie: viewerA.cookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await env.app.request(`/api/orgs/${orgAId}/keys`, {
          method: 'POST',
          headers: { cookie: viewerA.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Viewer key' }),
        })
      ).status,
    ).toBe(403);

    // Last-owner guard: Owner A cannot self-demote or self-remove
    const selfDemote = await env.app.request(
      `/api/orgs/${orgAId}/members/${ownerA.userId}`,
      {
        method: 'PATCH',
        headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'member' }),
      },
    );
    expect(selfDemote.status).toBe(409);

    const selfDelete = await env.app.request(
      `/api/orgs/${orgAId}/members/${ownerA.userId}`,
      {
        method: 'DELETE',
        headers: { cookie: ownerA.cookie },
      },
    );
    expect(selfDelete.status).toBe(409);

    // Org B listing only returns Org B
    const listB = await env.app.request('/api/orgs', {
      headers: { cookie: ownerB.cookie },
    });
    const listBJson = (await listB.json()) as { items: Array<{ org: { id: string } }> };
    expect(listBJson.items.map((x) => x.org.id)).toEqual([orgBId]);
  });

  it('3. Org -> Project -> Member -> Virtual Key 3-layer cascade + concurrency guard + streaming lease + zero-sum sentinel', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();
    env.repo.createChannel({
      name: 'Platform DeepSeek',
      providerPreset: 'deepseek-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-platform-upstream-key',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      enabled: true,
    });

    const owner = await createUserWithFundedWallet(env, 'cascade_owner', 'Owner', 100);
    const dev = await createUserWithFundedWallet(env, 'cascade_dev', 'Dev', 50);

    // Create Org with ¥10 monthly hard budget (10_000_000 micro) & fund ¥20 from owner personal wallet
    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Cascade Lab',
        monthlyBudgetMicroCny: 10_000_000, // ¥10
        alertThresholds: [80, 90],
      }),
    });
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    const fundRes = await env.app.request(`/api/orgs/${orgId}/fund`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 20_000_000 }), // ¥20
    });
    expect(fundRes.status).toBe(200);

    // Check reconciliation sentinel right after funding
    expect(runLedgerReconciliationCheck({ db: env.db }).allOk).toBe(true);

    // Create Project with ¥5 monthly cap and invite Dev with ¥3.50 monthly cap
    const projRes = await env.app.request(`/api/orgs/${orgId}/projects`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'CoreAgent', monthlyBudgetMicroCny: 5_000_000 }),
    });
    const projId = ((await projRes.json()) as { project: { id: string } }).project.id;

    await env.app.request(`/api/orgs/${orgId}/members`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'cascade_dev',
        role: 'member',
        monthlyBudgetMicroCny: 3_500_000, // ¥3.50 (each mock call costs ¥2.00 = 100k in + 100k out)
      }),
    });

    // Issue Dev a team key bound to CoreAgent with Virtual Key total limit ¥10 (higher than member cap)
    const devKeyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: dev.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Dev Team Key',
        orgProjectId: projId,
        totalCostLimitCny: 10,
        enforceTotalCostLimit: true,
      }),
    });
    expect(devKeyRes.status).toBe(201);
    const devPlaintext = (
      (await devKeyRes.json()) as { plaintextKey: string }
    ).plaintextKey;

    const devPersonalBefore = env.repo.getMemberById(dev.walletId)!.usedCostCny;

    // Concurrency test: send 2 simultaneous slow requests against Dev's ¥3.50 member cap
    // Each reserves ~¥1.00+ and settles ¥2.00; with explicit max_tokens=200000 (¥2.00 reserve),
    // only 1 fits inside ¥3.50 simultaneously -> 2nd MUST be rejected with 429!
    upstream.setMode('slow');
    const [r1, r2] = await Promise.all([
      env.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${devPlaintext}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          max_tokens: 200_000,
          messages: [{ role: 'user', content: 'hello concurrency 1' }],
        }),
      }),
      env.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${devPlaintext}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          max_tokens: 200_000,
          messages: [{ role: 'user', content: 'hello concurrency 2' }],
        }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 429]);

    // Lease count MUST return strictly to 0 after requests finish
    expect(getOrgCascadeLeaseManager(env.runtime).getActiveLeaseCount()).toBe(0);

    // Personal wallet of Dev MUST remain completely untouched!
    expect(env.repo.getMemberById(dev.walletId)!.usedCostCny).toBe(devPersonalBefore);

    // Next request with max_tokens=200000 exceeds Dev's remaining ¥1.50 -> blocked by Member layer!
    upstream.setMode('ok');
    const r3 = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${devPlaintext}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        max_tokens: 200_000,
        messages: [{ role: 'user', content: 'should hit member cap' }],
      }),
    });
    expect(r3.status).toBe(429);
    const r3Body = (await r3.json()) as { error?: { code?: string } };
    expect(r3Body.error?.code).toBe('org_member_budget_exceeded');

    // Test Virtual Key layer: issue Owner a key with tight ¥0.50 total cap -> blocked by key layer
    const tightKeyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Tight Key',
        totalCostLimitCny: 0.5,
        enforceTotalCostLimit: true,
      }),
    });
    const tightPlain = (
      (await tightKeyRes.json()) as { plaintextKey: string }
    ).plaintextKey;
    const rTight = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tightPlain}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        max_tokens: 100_000,
        messages: [{ role: 'user', content: 'tight key test' }],
      }),
    });
    expect(rTight.status).toBe(429);

    // Test Streaming SSE lease extension & clean release
    const ownerKeyRes = await env.app.request(`/api/orgs/${orgId}/keys`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Owner Stream Key' }),
    });
    const ownerPlain = (
      (await ownerKeyRes.json()) as { plaintextKey: string }
    ).plaintextKey;

    upstream.setMode('sse_long');
    const sseRes = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ownerPlain}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        messages: [{ role: 'user', content: 'stream test' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain('[DONE]');
    expect(getOrgCascadeLeaseManager(env.runtime).getActiveLeaseCount()).toBe(0);

    // Verify 80%/90% alert generation when member crosses 80% threshold
    // Raise Dev's cap to ¥2.20 so ¥2.00 already spent = 90.9% -> triggers 80% & 90% on next small call
    await env.app.request(`/api/orgs/${orgId}/members/${dev.userId}`, {
      method: 'PATCH',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ monthlyBudgetMicroCny: 2_400_000 }),
    });
    upstream.setMode('sse_long'); // settles 5k tokens = ¥0.05 -> total ¥2.05 / ¥2.40 = 85.4% (>= 80% alert!)
    const alertCall = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${devPlaintext}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        messages: [{ role: 'user', content: 'trigger 80% alert' }],
      }),
    });
    expect(alertCall.status).toBe(200);
    await alertCall.text();

    const billingRes = await env.app.request(
      `/api/orgs/${orgId}/billing?month=${getBeijingMonthKey()}`,
      { headers: { cookie: owner.cookie } },
    );
    const billingJson = (await billingRes.json()) as {
      alerts: Array<{ scopeType: string; thresholdPct: number }>;
    };
    expect(
      billingJson.alerts.some(
        (a) => a.scopeType === 'member' && a.thresholdPct === 80,
      ),
    ).toBe(true);

    // Hard Financial Invariant: Global ledger SUM === 0 AND wallet + org_wallet parity === 0
    const sentinel = runLedgerReconciliationCheck({ db: env.db });
    expect(sentinel.allOk).toBe(true);
    expect(sentinel.ledgerSumMicro).toBe(0);
    expect(sentinel.walletMismatches).toEqual([]);
  });

  it('4. BYOK full chain: AES-256-GCM encryption, SSRF block, 3 routing strategies & strict org_id isolation', async () => {
    const env = setupEnv();
    const platformMock = await startMockUpstream();
    const byokMockA = await startMockUpstream();

    env.repo.createChannel({
      name: 'Platform Pool',
      providerPreset: 'deepseek-official',
      baseUrl: platformMock.baseUrl,
      apiKey: 'sk-platform-pool-key',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      enabled: true,
    });

    const ownerA = await createUserWithFundedWallet(env, 'byok_a', 'BYOK A', 100);
    const ownerB = await createUserWithFundedWallet(env, 'byok_b', 'BYOK B', 100);

    const orgARes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Org BYOK A', byokStrategy: 'byok_only' }),
    });
    const orgAId = ((await orgARes.json()) as { org: { id: string } }).org.id;

    const orgBRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: ownerB.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Org BYOK B', byokStrategy: 'byok_only' }),
    });
    const orgBId = ((await orgBRes.json()) as { org: { id: string } }).org.id;

    // SSRF blocking: private/loopback/metadata URLs rejected with 400
    for (const badUrl of [
      'http://127.0.0.1:1',
      'http://localhost:8080',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.5/v1',
    ]) {
      const ssrfRes = await env.app.request(`/api/orgs/${orgAId}/byok-channels`, {
        method: 'POST',
        headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Bad SSRF',
          baseUrl: badUrl,
          apiKey: 'sk-secret-value',
        }),
      });
      expect(ssrfRes.status).toBe(400);
    }

    // Create valid BYOK channel on Org A
    const rawSecret = 'sk-org-a-private-byok-secret-987654321';
    const byokCreate = await env.app.request(`/api/orgs/${orgAId}/byok-channels`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Org A Direct Key',
        baseUrl: byokMockA.baseUrl,
        apiKey: rawSecret,
        protocols: ['openai-chat'],
        models: ['deepseek-chat'],
      }),
    });
    expect(byokCreate.status).toBe(201);
    const byokCreatedObj = (await byokCreate.json()) as { channel: { id: string } };
    const byokChannelIdA = byokCreatedObj.channel.id;
    const byokCreatedBody = JSON.stringify(byokCreatedObj);
    expect(byokCreatedBody).not.toContain(rawSecret);
    expect(byokCreatedBody).not.toContain('api_key_enc');

    // Verify DB stores AES-256-GCM ciphertext (`enc:v1:...`), NEVER plaintext!
    const dbRow = env.db.raw
      .prepare('SELECT api_key_enc, key_prefix FROM org_byok_channels WHERE org_id = ?')
      .get(orgAId) as { api_key_enc: string; key_prefix: string };
    expect(dbRow.api_key_enc.startsWith('enc:v1:')).toBe(true);
    expect(dbRow.api_key_enc).not.toContain(rawSecret);
    expect(dbRow.key_prefix).not.toContain(rawSecret);

    // Issue keys for Org A and Org B
    const keyARes = await env.app.request(`/api/orgs/${orgAId}/keys`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Org A Key' }),
    });
    const keyA = ((await keyARes.json()) as { plaintextKey: string }).plaintextKey;

    const keyBRes = await env.app.request(`/api/orgs/${orgBId}/keys`, {
      method: 'POST',
      headers: { cookie: ownerB.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Org B Key' }),
    });
    const keyB = ((await keyBRes.json()) as { plaintextKey: string }).plaintextKey;

    // 1) `byok_only` on Org A (even with 0 platform wallet balance!) hits ONLY Org A's BYOK server!
    const rByokOnly = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'byok only' }],
      }),
    });
    expect(rByokOnly.status).toBe(200);
    expect(byokMockA.hits()).toBe(1);
    expect(byokMockA.lastAuthHeader()).toBe(`Bearer ${rawSecret}`);
    expect(platformMock.hits()).toBe(0);

    // Strict org_id isolation: Org B (also `byok_only`, with 0 BYOK channels) CANNOT use Org A's BYOK!
    const rOrgBIsolation = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyB}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'should not leak org A byok' }],
      }),
    });
    expect([400, 503]).toContain(rOrgBIsolation.status);
    expect(byokMockA.hits()).toBe(1);
    expect(platformMock.hits()).toBe(0);

    // Fund Org A wallet for fallback tests
    await env.app.request(`/api/orgs/${orgAId}/fund`, {
      method: 'POST',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ amountMicroCny: 20_000_000 }),
    });

    // 2) `byok_first`: when BYOK fails (500), seamlessly falls back to Platform Pool
    await env.app.request(`/api/orgs/${orgAId}`, {
      method: 'PATCH',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ byokStrategy: 'byok_first' }),
    });
    byokMockA.setMode('fail500');
    const rByokFirstFallback = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'byok_first failover' }],
      }),
    });
    expect(rByokFirstFallback.status).toBe(200);
    expect(byokMockA.hits()).toBe(2);
    expect(platformMock.hits()).toBe(1);

    // 3) `platform_fallback`: tries Platform first; when Platform fails (500), falls back to Org BYOK!
    // Clear cooldown on BYOK channel from step 2's simulated 500 failure
    env.runtime.removeChannel(byokChannelIdA);
    await env.app.request(`/api/orgs/${orgAId}`, {
      method: 'PATCH',
      headers: { cookie: ownerA.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ byokStrategy: 'platform_fallback' }),
    });
    byokMockA.setMode('ok');
    platformMock.setMode('fail500');
    const rPlatFallback = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'platform_fallback to byok' }],
      }),
    });
    expect(rPlatFallback.status).toBe(200);
    expect(platformMock.hits()).toBe(2);
    expect(byokMockA.hits()).toBe(3);

    // Verify reconciliation sentinel stays 100% balanced across mixed BYOK + platform traffic
    expect(runLedgerReconciliationCheck({ db: env.db }).allOk).toBe(true);
  });

  it('5. CSV export includes UTF-8 BOM and neutralizes Excel formula injection (=, +, -, @, tab, leading space)', async () => {
    expect(sanitizeOrgCsvCell('=CMD|"/C calc"!A0')).toBe(`"'=CMD|""/C calc""!A0"`);
    expect(sanitizeOrgCsvCell('+1+1')).toBe("'+1+1");
    expect(sanitizeOrgCsvCell('-2+3')).toBe("'-2+3");
    expect(sanitizeOrgCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(sanitizeOrgCsvCell('   =HYPERLINK("http://evil")')).toBe(
      `"'   =HYPERLINK(""http://evil"")"`,
    );

    const env = setupEnv();
    const owner = await createUserWithFundedWallet(
      env,
      'csv_owner',
      '=CMD|calc',
      50,
    );
    const evilMember = await createUserWithFundedWallet(
      env,
      'csv_evil',
      '  +1+1',
      10,
    );

    const orgRes = await env.app.request('/api/orgs', {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Finance Org' }),
    });
    const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

    await env.app.request(`/api/orgs/${orgId}/members`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: evilMember.userId, role: 'member' }),
    });

    for (const projName of ['-2+3', '@SUM(A1)', '=IMPORTXML("x")']) {
      await env.app.request(`/api/orgs/${orgId}/projects`, {
        method: 'POST',
        headers: { cookie: owner.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: projName }),
      });
    }
    // Also inject a leading-space formula directly in DB to verify export defends even untrimmed DB cells
    env.db.raw
      .prepare('UPDATE users SET display_name = ? WHERE id = ?')
      .run('  +1+1', evilMember.userId);

    const csvRes = await env.app.request(
      `/api/orgs/${orgId}/billing/export?format=csv`,
      { headers: { cookie: owner.cookie } },
    );
    expect(csvRes.status).toBe(200);
    const csvBytes = new Uint8Array(await csvRes.arrayBuffer());
    // Verify raw UTF-8 BOM (EF BB BF) on the wire (Response.text() strips BOM per Fetch spec)
    expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
    expect(csvText.startsWith('\uFEFF')).toBe(true);
    expect(csvText).toContain("'=CMD|calc");
    expect(csvText).toContain("'  +1+1");
    expect(csvText).toContain("'-2+3");
    expect(csvText).toContain("'@SUM(A1)");
    expect(csvText).toContain(`"'=IMPORTXML(""x"")"`);

    const jsonRes = await env.app.request(
      `/api/orgs/${orgId}/billing/export?format=json`,
      { headers: { cookie: owner.cookie } },
    );
    expect(jsonRes.status).toBe(200);
    const exportedJson = (await jsonRes.json()) as { overview: { orgId: string } };
    expect(exportedJson.overview.orgId).toBe(orgId);
  });

  it('6. Audit R3 Memo #2: standalone key with memberId=null & ownerUserId settles to wallet:<boundWalletId> with sentinel allOk=true', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();
    env.repo.createChannel({
      name: 'Platform Channel',
      providerPreset: 'deepseek-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-plat-r3',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      enabled: true,
    });

    const user = await createUserWithFundedWallet(env, 'r3_user', 'R3 User', 50);

    // Create standalone key with memberId: null BUT ownerUserId bound to user
    const createdKey = env.repo.createApiKey({
      name: 'Standalone Bound Key',
      memberId: null,
      ownerUserId: user.userId,
    });
    expect(createdKey.record.memberId).toBeNull();
    expect(createdKey.record.ownerUserId).toBe(user.userId);

    const resp = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'audit r3 memo 2 test' }],
      }),
    });
    expect(resp.status).toBe(200);

    // Ledger debit MUST land on `wallet:<user.walletId>`, NEVER orphan `api_key:<id>`!
    const debitEntries = env.db.raw
      .prepare(
        `SELECT account_type, account_id, amount_cny
         FROM ledger_entries
         WHERE kind = 'usage_charge'`,
      )
      .all() as Array<{
      account_type: string;
      account_id: string;
      amount_cny: number;
    }>;
    expect(debitEntries.length).toBe(1);
    expect(debitEntries[0]!.account_type).toBe('wallet');
    expect(debitEntries[0]!.account_id).toBe(user.walletId);
    expect(debitEntries[0]!.amount_cny).toBeLessThan(0);

    const orphanKeyEntries = env.db.raw
      .prepare("SELECT COUNT(*) AS cnt FROM ledger_entries WHERE account_type = 'api_key'")
      .get() as { cnt: number };
    expect(orphanKeyEntries.cnt).toBe(0);

    // Reconciliation sentinel MUST confirm 100% parity
    const check = runLedgerReconciliationCheck({ db: env.db });
    expect(check.allOk).toBe(true);
    expect(check.ledgerSumMicro).toBe(0);
    expect(check.walletMismatches).toEqual([]);
  });
});
