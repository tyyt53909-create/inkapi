import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { buildKeyQuotaReport } from '../server/core/quota-billing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { getOrgByokRepository } from '../server/db/org-byok-repo.js';
import { getOrgRepository } from '../server/db/org-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { resetKeyTestRateLimiters } from '../server/routes/key-test.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openRuntimes: RuntimeState[] = [];

function createTempDir(prefix = 'flash-p2b-f3-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

function setupEnv() {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash.db');
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'p2b-f3-audit-test-secret-0123456789abcdef',
    adminPassword: 'AdminPassword123!',
  });
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    publicModelId: 'deepseek-chat',
    modelAliases: ['deepseek-chat'],
    mapClaudeModels: false,
    relayQuota: {
      usdToCnyRate: 7.2,
    },
    credits: {
      perCny: 100,
      unitName: '积分',
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState();
  openRuntimes.push(runtime);
  const app = createApp({ config, db, repo, identity, runtime });

  const adminUser = identity.getUserByUsername('admin');
  if (adminUser) {
    db.raw
      .prepare('UPDATE users SET must_change_password = 0 WHERE id = ?')
      .run(adminUser.id);
  }

  return { config, db, repo, identity, runtime, app };
}

async function loginAs(
  app: ReturnType<typeof createApp>,
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const cookie = extractSessionCookie(res);
  expect(cookie).toContain('flash_studio_session=');
  return cookie;
}

async function createBuyerWithBalance(
  env: ReturnType<typeof setupEnv>,
  username: string,
  personalBalanceCny: number,
) {
  const wallet = env.repo.createMember({
    name: `${username} 个人钱包`,
    totalCostLimitCny: personalBalanceCny,
    enforceTotalCostLimit: true,
    enabled: true,
  });
  const user = await env.identity.createUser({
    username,
    displayName: username,
    password: 'BuyerPassword123!',
    role: 'user',
    walletMemberId: wallet.id,
    mustChangePassword: false,
  });
  return { user, wallet };
}

afterEach(() => {
  resetKeyTestRateLimiters();
  while (openRuntimes.length > 0) {
    openRuntimes.pop()?.close();
  }
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 2B Audit R1 B-F3: Hub/Models/Quota/Key-Test Org Isolation + Docs + Site Theme', () => {
  it('1. [P1-8] Org team key uses Org cascade snapshot (never personal wallet) across /api/user/self, /api/usage/token, /v1/quota, /dashboard/billing/*', async () => {
    const env = setupEnv();

    // Seed a platform channel + runtime upstream quota so we also verify upstream pool is NEVER exposed to org keys
    const platCh = env.repo.createChannel({
      name: 'Platform DeepSeek',
      providerPreset: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-platform-secret-001',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat', 'gemini'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      enabled: true,
    });
    env.runtime.setChannelQuota(platCh.id, {
      fetchedAt: Date.now(),
      ok: true,
      balance: {
        currency: 'USD',
        total: 9999,
        used: 1,
        remaining: 9998,
        unlimited: false,
      },
      rolling: null,
      weekly: null,
      monthly: null,
    });

    // Buyer A has personal wallet = ¥0, Org A has team wallet = ¥72 ($10 @ 7.2)
    const { user: buyerA } = await createBuyerWithBalance(
      env,
      'alice_org_zero',
      0,
    );
    const { user: memberA } = await createBuyerWithBalance(
      env,
      'bob_org_zero',
      0,
    );
    const orgRepo = getOrgRepository(env.db);
    const orgA = orgRepo.createOrg({
      name: 'Alpha Team',
      ownerUserId: buyerA.id,
      byokStrategy: 'platform_fallback',
    });
    orgRepo.addOrInviteMember({
      orgId: orgA.id,
      targetUserId: memberA.id,
      role: 'member',
      invitedBy: buyerA.id,
    });
    // Fund Org A wallet directly to ¥72.00 (72_000_000 micro-CNY)
    env.db.raw
      .prepare(
        'UPDATE organizations SET wallet_balance_micro_cny = ? WHERE id = ?',
      )
      .run(72_000_000, orgA.id);

    const projA = orgRepo.createProject({
      orgId: orgA.id,
      name: 'Alpha Core',
      monthlyBudgetMicroCny: null,
    });

    const createdKey = env.repo.createApiKey({
      name: 'Alpha Member Key',
      ownerUserId: memberA.id,
      memberId: null,
      orgId: orgA.id,
      orgProjectId: projA.id,
      exposeUpstreamQuota: true, // even if forced true, org keys MUST hide upstream pool
    });
    const teamAuth = { authorization: `Bearer ${createdKey.plaintextKey}` };

    // 1a. GET /api/user/self -> must return ¥72 (5,000,000 One-API quota), NOT personal ¥0
    const selfRes = await env.app.request('http://127.0.0.1/api/user/self', {
      headers: teamAuth,
    });
    expect(selfRes.status).toBe(200);
    const selfBody = (await selfRes.json()) as {
      success: boolean;
      data: {
        quota: number;
        flash_credits: {
          spendable_cny: number | null;
          unlimited: boolean;
        };
      };
    };
    expect(selfBody.success).toBe(true);
    expect(selfBody.data.flash_credits.unlimited).toBe(false);
    expect(selfBody.data.flash_credits.spendable_cny).toBe(72);
    expect(selfBody.data.quota).toBe(5_000_000);

    // 1b. GET /api/usage/token -> must return ¥72 / 5,000,000, NOT personal ¥0
    const tokenRes = await env.app.request(
      'http://127.0.0.1/api/usage/token',
      { headers: teamAuth },
    );
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as {
      code: boolean;
      data: {
        total_granted: number;
        total_available: number;
        total_used: number;
        unlimited_quota: boolean;
        spendable_cny: number | null;
      };
    };
    expect(tokenBody.code).toBe(true);
    expect(tokenBody.data.unlimited_quota).toBe(false);
    expect(tokenBody.data.spendable_cny).toBe(72);
    expect(tokenBody.data.total_available).toBe(5_000_000);
    expect(tokenBody.data.total_granted).toBe(5_000_000);

    // 1c. GET /v1/quota -> must return org budget ($10), member=null, upstreamPool hidden
    const quotaRes = await env.app.request('http://127.0.0.1/v1/quota', {
      headers: teamAuth,
    });
    expect(quotaRes.status).toBe(200);
    const quotaBody = (await quotaRes.json()) as {
      key: { exposeUpstreamQuota: boolean; memberId: string | null };
      member: unknown;
      org: {
        orgId: string;
        active: boolean;
        walletBalanceCny: number;
        effectiveRemainingCny: number;
      };
      billingMode: string;
      effectiveUsd: {
        hardLimitUsd: number;
        usedUsd: number;
        remainingUsd: number | null;
        unlimited: boolean;
      };
      upstreamPool: {
        exposed: boolean;
        summary: unknown;
        channels: unknown[];
      };
    };
    expect(quotaBody.member).toBeNull();
    expect(quotaBody.key.memberId).toBeNull();
    expect(quotaBody.key.exposeUpstreamQuota).toBe(false);
    expect(quotaBody.upstreamPool.exposed).toBe(false);
    expect(quotaBody.upstreamPool.summary).toBeNull();
    expect(quotaBody.upstreamPool.channels).toEqual([]);
    expect(quotaBody.billingMode).toBe('org_budget');
    expect(quotaBody.org.active).toBe(true);
    expect(quotaBody.org.orgId).toBe(orgA.id);
    expect(quotaBody.org.walletBalanceCny).toBe(72);
    expect(quotaBody.org.effectiveRemainingCny).toBe(72);
    expect(quotaBody.effectiveUsd.unlimited).toBe(false);
    expect(quotaBody.effectiveUsd.remainingUsd).toBe(10);
    expect(quotaBody.effectiveUsd.hardLimitUsd).toBe(10);

    // 1d. GET /dashboard/billing/subscription & /v1/dashboard/billing/subscription
    for (const subUrl of [
      'http://127.0.0.1/dashboard/billing/subscription',
      'http://127.0.0.1/v1/dashboard/billing/subscription',
    ]) {
      const subRes = await env.app.request(subUrl, { headers: teamAuth });
      expect(subRes.status).toBe(200);
      const subBody = (await subRes.json()) as {
        hard_limit_usd: number;
        soft_limit_usd: number;
        unlimited_quota: boolean;
        flash_studio: { mode: string };
      };
      expect(subBody.unlimited_quota).toBe(false);
      expect(subBody.hard_limit_usd).toBe(10);
      expect(subBody.soft_limit_usd).toBe(10);
      expect(subBody.flash_studio.mode).toBe('org_budget');
    }

    // 1e. Cascade intersection: Project monthly cap ¥36 ($5) intersects with Org wallet ¥72 & Key total cap ¥18 ($2.5)
    orgRepo.updateProject(orgA.id, projA.id, {
      monthlyBudgetMicroCny: 36_000_000,
    });
    const subAfterProj = (await (
      await env.app.request('http://127.0.0.1/dashboard/billing/subscription', {
        headers: teamAuth,
      })
    ).json()) as { hard_limit_usd: number };
    expect(subAfterProj.hard_limit_usd).toBe(5);

    env.repo.updateApiKey(createdKey.record.id, {
      totalCostLimitCny: 18,
      enforceTotalCostLimit: true,
    });
    const tokenAfterKeyCap = (await (
      await env.app.request('http://127.0.0.1/api/usage/token', {
        headers: teamAuth,
      })
    ).json()) as { data: { spendable_cny: number } };
    expect(tokenAfterKeyCap.data.spendable_cny).toBe(18);

    const quotaAfterKeyCap = (await (
      await env.app.request('http://127.0.0.1/v1/quota', { headers: teamAuth })
    ).json()) as { effectiveUsd: { remainingUsd: number } };
    expect(quotaAfterKeyCap.effectiveUsd.remainingUsd).toBe(2.5);

    // 1f. Reverse isolation: User with ¥500 personal wallet in Org with ¥0 team wallet gets ¥0 (NEVER personal ¥500)
    const { user: richPersonal } = await createBuyerWithBalance(
      env,
      'rich_personal_buyer',
      500,
    );
    const orgZero = orgRepo.createOrg({
      name: 'Zero Wallet Org',
      ownerUserId: richPersonal.id,
      byokStrategy: 'platform_fallback',
    });
    const zeroOrgKey = env.repo.createApiKey({
      name: 'Zero Org Key',
      ownerUserId: richPersonal.id,
      memberId: null,
      orgId: orgZero.id,
    });
    const zeroAuth = { authorization: `Bearer ${zeroOrgKey.plaintextKey}` };

    const zeroSelf = (await (
      await env.app.request('http://127.0.0.1/api/user/self', {
        headers: zeroAuth,
      })
    ).json()) as { data: { quota: number; flash_credits: { spendable_cny: number } } };
    expect(zeroSelf.data.flash_credits.spendable_cny).toBe(0);
    expect(zeroSelf.data.quota).toBe(0);

    const zeroSub = (await (
      await env.app.request('http://127.0.0.1/dashboard/billing/subscription', {
        headers: zeroAuth,
      })
    ).json()) as { hard_limit_usd: number; unlimited_quota: boolean };
    expect(zeroSub.unlimited_quota).toBe(false);
    expect(zeroSub.hard_limit_usd).toBe(0);

    const richCookie = await loginAs(
      env.app,
      'rich_personal_buyer',
      'BuyerPassword123!',
    );
    const zeroTestRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${zeroOrgKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: richCookie,
        },
        body: JSON.stringify({ mode: 'preflight', model: 'deepseek-chat' }),
      },
    );
    expect(zeroTestRes.status).toBe(200);
    const zeroTestBody = (await zeroTestRes.json()) as {
      ok: boolean;
      checks: { quotaAndLimits: { ok: boolean; code: string } };
    };
    expect(zeroTestBody.ok).toBe(false);
    expect(zeroTestBody.checks.quotaAndLimits.ok).toBe(false);
    expect(zeroTestBody.checks.quotaAndLimits.code).toBe(
      'org_wallet_insufficient',
    );
  });

  it('2. [P1-8] Deactivating project, removing member, or suspending org immediately blocks / zeros team key across Hub, Quota, Billing, and key-test', async () => {
    const env = setupEnv();
    env.repo.createChannel({
      name: 'Platform DeepSeek',
      providerPreset: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-platform-secret-002',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      enabled: true,
    });

    const { user: owner } = await createBuyerWithBalance(
      env,
      'org_owner_rev',
      100,
    );
    const { user: member } = await createBuyerWithBalance(
      env,
      'org_member_rev',
      100,
    );
    const orgRepo = getOrgRepository(env.db);
    const org = orgRepo.createOrg({
      name: 'Revocation Team',
      ownerUserId: owner.id,
      byokStrategy: 'platform_fallback',
    });
    orgRepo.addOrInviteMember({
      orgId: org.id,
      targetUserId: member.id,
      role: 'member',
      invitedBy: owner.id,
    });
    env.db.raw
      .prepare(
        'UPDATE organizations SET wallet_balance_micro_cny = ? WHERE id = ?',
      )
      .run(50_000_000, org.id);

    const proj = orgRepo.createProject({
      orgId: org.id,
      name: 'Revocation Project',
    });
    const memberKey = env.repo.createApiKey({
      name: 'Member Scoped Key',
      ownerUserId: member.id,
      memberId: null,
      orgId: org.id,
      orgProjectId: proj.id,
    });
    const auth = { authorization: `Bearer ${memberKey.plaintextKey}` };
    const memberCookie = await loginAs(
      env.app,
      'org_member_rev',
      'BuyerPassword123!',
    );

    // 2a. Archive project -> rejected everywhere & direct report zeros remaining
    orgRepo.updateProject(org.id, proj.id, { status: 'archived' });
    for (const url of [
      'http://127.0.0.1/api/user/self',
      'http://127.0.0.1/api/usage/token',
      'http://127.0.0.1/v1/quota',
      'http://127.0.0.1/dashboard/billing/subscription',
    ]) {
      const r = await env.app.request(url, { headers: auth });
      expect(r.status).toBe(403);
    }
    const directReport = buildKeyQuotaReport({
      apiKey: memberKey.record,
      member: null,
      repo: env.repo,
      runtime: env.runtime,
      settings: env.db.getSystemSettings(),
      masterSecret: env.config.secret,
    });
    expect(directReport.member).toBeNull();
    expect(directReport.org?.active).toBe(false);
    expect(directReport.org?.inactiveCode).toBe('org_project_inactive');
    expect(directReport.effectiveUsd.remainingUsd).toBe(0);
    expect(directReport.limits.exposedModels).toEqual([]);

    const projTestBody = (await (
      await env.app.request(
        `http://127.0.0.1/api/me/keys/${memberKey.record.id}/test`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: memberCookie },
          body: JSON.stringify({ mode: 'preflight' }),
        },
      )
    ).json()) as {
      ok: boolean;
      checks: { keyActive: { ok: boolean; code: string } };
    };
    expect(projTestBody.ok).toBe(false);
    expect(projTestBody.checks.keyActive.ok).toBe(false);
    expect(projTestBody.checks.keyActive.code).toBe('org_project_inactive');

    // 2b. Restore project, remove member -> B-F1 immediately disables team keys & invalidates cache;
    //     defense-in-depth also blocks even an enabled key with org_membership_revoked
    orgRepo.updateProject(org.id, proj.id, { status: 'active' });
    orgRepo.removeMember({
      orgId: org.id,
      targetUserId: member.id,
      repo: env.repo,
    });

    const disabledSelf = await env.app.request('http://127.0.0.1/api/user/self', {
      headers: auth,
    });
    expect(disabledSelf.status).toBe(401);
    const disabledQuota = await env.app.request('http://127.0.0.1/v1/quota', {
      headers: auth,
    });
    expect(disabledQuota.status).toBe(401);

    // R2 P1-R3: Removed member is immediately blocked from /api/me/keys/:id/test (403)
    const removedMemberTestRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${memberKey.record.id}/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: memberCookie },
        body: JSON.stringify({ mode: 'preflight' }),
      },
    );
    expect(removedMemberTestRes.status).toBe(403);

    // Org owner can still run preflight diagnostics on the disabled member key
    const ownerCookieRev = await loginAs(
      env.app,
      'org_owner_rev',
      'BuyerPassword123!',
    );
    const disabledTestBody = (await (
      await env.app.request(
        `http://127.0.0.1/api/me/keys/${memberKey.record.id}/test`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: ownerCookieRev },
          body: JSON.stringify({ mode: 'preflight' }),
        },
      )
    ).json()) as {
      ok: boolean;
      checks: {
        keyActive: { ok: boolean; code: string };
        quotaAndLimits: { ok: boolean; code: string };
      };
    };
    expect(disabledTestBody.ok).toBe(false);
    expect(disabledTestBody.checks.keyActive.code).toBe('err_invalid_api_key');
    expect(disabledTestBody.checks.quotaAndLimits.code).toBe(
      'org_membership_revoked',
    );

    // Defense-in-depth: even if the key row were still enabled, org cascade blocks with org_membership_revoked
    env.db.raw
      .prepare('UPDATE api_keys SET enabled = 1 WHERE id = ?')
      .run(memberKey.record.id);
    env.repo.invalidateCaches();

    const removedSelf = await env.app.request('http://127.0.0.1/api/user/self', {
      headers: auth,
    });
    expect(removedSelf.status).toBe(403);
    expect(((await removedSelf.json()) as { error: string }).error).toBe(
      'org_membership_revoked',
    );
    const removedQuota = await env.app.request('http://127.0.0.1/v1/quota', {
      headers: auth,
    });
    expect(removedQuota.status).toBe(403);

    const removedMemberReenabledRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${memberKey.record.id}/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: memberCookie },
        body: JSON.stringify({ mode: 'preflight' }),
      },
    );
    expect(removedMemberReenabledRes.status).toBe(403);

    const removedTestBody = (await (
      await env.app.request(
        `http://127.0.0.1/api/me/keys/${memberKey.record.id}/test`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: ownerCookieRev },
          body: JSON.stringify({ mode: 'preflight' }),
        },
      )
    ).json()) as {
      ok: boolean;
      checks: { keyActive: { ok: boolean; code: string } };
    };
    expect(removedTestBody.ok).toBe(false);
    expect(removedTestBody.checks.keyActive.code).toBe('org_membership_revoked');

    // 2c. Owner key still works until Org is suspended
    const ownerKey = env.repo.createApiKey({
      name: 'Owner Key',
      ownerUserId: owner.id,
      memberId: null,
      orgId: org.id,
    });
    const ownerAuth = { authorization: `Bearer ${ownerKey.plaintextKey}` };
    expect(
      (await env.app.request('http://127.0.0.1/v1/quota', { headers: ownerAuth }))
        .status,
    ).toBe(200);

    env.db.raw
      .prepare("UPDATE organizations SET status = 'suspended' WHERE id = ?")
      .run(org.id);

    for (const url of [
      'http://127.0.0.1/api/user/self',
      'http://127.0.0.1/api/usage/token',
      'http://127.0.0.1/v1/quota',
      'http://127.0.0.1/dashboard/billing/subscription',
      'http://127.0.0.1/v1/models',
      'http://127.0.0.1/v1beta/models',
    ]) {
      const r = await env.app.request(url, { headers: ownerAuth });
      expect(r.status).toBe(403);
    }
  });

  it('3. [P1-8] byok_only & byok_first team keys list exact org-scoped BYOK models on /v1/models, /v1beta/models, /api/models/public, and pass key-test without cross-tenant or platform leakage', async () => {
    const env = setupEnv();

    // Platform channels
    env.repo.createChannel({
      name: 'Platform DeepSeek',
      providerPreset: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-plat-01',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat', 'platform-only-pro'],
      protocols: ['openai-chat', 'gemini'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      enabled: true,
    });

    const { user: userA } = await createBuyerWithBalance(
      env,
      'byok_owner_a',
      0,
    );
    const { user: userB } = await createBuyerWithBalance(
      env,
      'byok_owner_b',
      0,
    );
    const { user: userC } = await createBuyerWithBalance(
      env,
      'byok_owner_c',
      0,
    );
    const { user: userD } = await createBuyerWithBalance(
      env,
      'byok_owner_d',
      0,
    );

    const orgRepo = getOrgRepository(env.db);
    const byokRepo = getOrgByokRepository(env.db, env.config.secret);

    // Org A: byok_only with Org A exclusive models (org wallet = ¥0)
    const orgA = orgRepo.createOrg({
      name: 'Org A BYOK Only',
      ownerUserId: userA.id,
      byokStrategy: 'byok_only',
    });
    byokRepo.createByokChannel({
      orgId: orgA.id,
      name: 'Org A Private Provider',
      providerPreset: 'openai',
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-org-a-byok-secret',
      protocols: ['openai-chat', 'gemini'],
      models: ['org-a-private-v1', 'org-a-fast-v1'],
      enabled: true,
      createdBy: userA.id,
    });

    // Org B: byok_only with Org B secret model
    const orgB = orgRepo.createOrg({
      name: 'Org B BYOK Only',
      ownerUserId: userB.id,
      byokStrategy: 'byok_only',
    });
    byokRepo.createByokChannel({
      orgId: orgB.id,
      name: 'Org B Secret Provider',
      providerPreset: 'openai',
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-org-b-byok-secret',
      protocols: ['openai-chat', 'gemini'],
      models: ['org-b-secret-v9'],
      enabled: true,
      createdBy: userB.id,
    });

    // Org C: byok_first with Org C custom model + ¥50 wallet
    const orgC = orgRepo.createOrg({
      name: 'Org C BYOK First',
      ownerUserId: userC.id,
      byokStrategy: 'byok_first',
    });
    env.db.raw
      .prepare(
        'UPDATE organizations SET wallet_balance_micro_cny = ? WHERE id = ?',
      )
      .run(50_000_000, orgC.id);
    byokRepo.createByokChannel({
      orgId: orgC.id,
      name: 'Org C Custom Provider',
      providerPreset: 'openai',
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-org-c-byok-secret',
      protocols: ['openai-chat'],
      models: ['org-c-custom-v2'],
      enabled: true,
      createdBy: userC.id,
    });

    // Org D: byok_only with NO BYOK channels configured
    const orgD = orgRepo.createOrg({
      name: 'Org D Empty BYOK',
      ownerUserId: userD.id,
      byokStrategy: 'byok_only',
    });

    const keyA = env.repo.createApiKey({
      name: 'Org A Key',
      ownerUserId: userA.id,
      memberId: null,
      orgId: orgA.id,
    });
    const keyC = env.repo.createApiKey({
      name: 'Org C Key',
      ownerUserId: userC.id,
      memberId: null,
      orgId: orgC.id,
    });
    const keyD = env.repo.createApiKey({
      name: 'Org D Key',
      ownerUserId: userD.id,
      memberId: null,
      orgId: orgD.id,
    });

    const authA = { authorization: `Bearer ${keyA.plaintextKey}` };
    const authC = { authorization: `Bearer ${keyC.plaintextKey}` };
    const authD = { authorization: `Bearer ${keyD.plaintextKey}` };

    // 3a. Org A (/v1/models): ONLY Org A BYOK models, ZERO platform models, ZERO Org B models
    const v1ModelsA = (await (
      await env.app.request('http://127.0.0.1/v1/models', { headers: authA })
    ).json()) as { data: Array<{ id: string }> };
    const v1IdsA = v1ModelsA.data.map((m) => m.id).sort();
    expect(v1IdsA).toEqual(['org-a-fast-v1', 'org-a-private-v1']);
    expect(v1IdsA).not.toContain('deepseek-chat');
    expect(v1IdsA).not.toContain('platform-only-pro');
    expect(v1IdsA).not.toContain('org-b-secret-v9');

    // 3b. Org A (/v1beta/models & /v1beta/models/*)
    const geminiModelsA = (await (
      await env.app.request('http://127.0.0.1/v1beta/models', {
        headers: { 'x-goog-api-key': keyA.plaintextKey },
      })
    ).json()) as { models: Array<{ baseModelId: string; name: string }> };
    const geminiIdsA = geminiModelsA.models.map((m) => m.baseModelId).sort();
    expect(geminiIdsA).toEqual(['org-a-fast-v1', 'org-a-private-v1']);

    expect(
      (
        await env.app.request(
          'http://127.0.0.1/v1beta/models/org-a-private-v1',
          { headers: { 'x-goog-api-key': keyA.plaintextKey } },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await env.app.request('http://127.0.0.1/v1beta/models/org-b-secret-v9', {
          headers: { 'x-goog-api-key': keyA.plaintextKey },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await env.app.request('http://127.0.0.1/v1beta/models/deepseek-chat', {
          headers: { 'x-goog-api-key': keyA.plaintextKey },
        })
      ).status,
    ).toBe(404);

    // 3c. Org A (/api/models/public with team key)
    const pubModelsA = (await (
      await env.app.request('http://127.0.0.1/api/models/public', {
        headers: authA,
      })
    ).json()) as { data: Array<{ id: string }> };
    expect(pubModelsA.data.map((m) => m.id).sort()).toEqual([
      'org-a-fast-v1',
      'org-a-private-v1',
    ]);

    // 3d. Org A key-test (preflight): hits Org A BYOK model, rejects Org B & platform models
    const cookieA = await loginAs(env.app, 'byok_owner_a', 'BuyerPassword123!');
    const testHitA = (await (
      await env.app.request(
        `http://127.0.0.1/api/me/keys/${keyA.record.id}/test`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookieA },
          body: JSON.stringify({ mode: 'preflight', model: 'org-a-private-v1' }),
        },
      )
    ).json()) as {
      ok: boolean;
      resolvedModel: string;
      sampleModels: string[];
      eligibleChannelCount: number;
      checks: {
        keyActive: { ok: boolean };
        quotaAndLimits: { ok: boolean };
        modelRouting: { ok: boolean };
      };
    };
    expect(testHitA.ok).toBe(true);
    expect(testHitA.resolvedModel).toBe('org-a-private-v1');
    expect(testHitA.eligibleChannelCount).toBe(1);
    expect(testHitA.sampleModels.sort()).toEqual([
      'org-a-fast-v1',
      'org-a-private-v1',
    ]);
    expect(testHitA.checks.keyActive.ok).toBe(true);
    expect(testHitA.checks.quotaAndLimits.ok).toBe(true);
    expect(testHitA.checks.modelRouting.ok).toBe(true);

    // Cross-tenant Org B model must fail preflight for Org A key
    const testCrossTenant = (await (
      await env.app.request(
        `http://127.0.0.1/api/me/keys/${keyA.record.id}/test`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookieA },
          body: JSON.stringify({ mode: 'preflight', model: 'org-b-secret-v9' }),
        },
      )
    ).json()) as {
      ok: boolean;
      checks: { modelRouting: { ok: boolean; code: string } };
    };
    expect(testCrossTenant.ok).toBe(false);
    expect(testCrossTenant.checks.modelRouting.ok).toBe(false);
    expect(testCrossTenant.checks.modelRouting.code).toBe(
      'err_no_accessible_channel_for_model',
    );

    // Platform model must fail preflight for byok_only Org A key
    const testPlatBlocked = (await (
      await env.app.request(
        `http://127.0.0.1/api/me/keys/${keyA.record.id}/test`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookieA },
          body: JSON.stringify({ mode: 'preflight', model: 'deepseek-chat' }),
        },
      )
    ).json()) as {
      ok: boolean;
      checks: { modelRouting: { ok: boolean; code: string } };
    };
    expect(testPlatBlocked.ok).toBe(false);
    expect(testPlatBlocked.checks.modelRouting.ok).toBe(false);

    // Operator /api/keys/:id/test also supports Org BYOK preflight
    await env.identity.createUser({
      username: 'op_admin_f3',
      displayName: 'Operator Admin',
      password: 'AdminPassword123!',
      role: 'operator',
      mustChangePassword: false,
    });
    const adminCookie = await loginAs(
      env.app,
      'op_admin_f3',
      'AdminPassword123!',
    );
    const opTestRes = (await (
      await env.app.request(
        `http://127.0.0.1/api/keys/${keyA.record.id}/test`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ mode: 'preflight', model: 'org-a-fast-v1' }),
        },
      )
    ).json()) as { ok: boolean; resolvedModel: string };
    expect(opTestRes.ok).toBe(true);
    expect(opTestRes.resolvedModel).toBe('org-a-fast-v1');

    // 3e. Org C (byok_first): exposes BOTH Org C BYOK + platform models, ZERO Org A/B models
    const v1ModelsC = (await (
      await env.app.request('http://127.0.0.1/v1/models', { headers: authC })
    ).json()) as { data: Array<{ id: string }> };
    const v1IdsC = v1ModelsC.data.map((m) => m.id);
    expect(v1IdsC).toContain('org-c-custom-v2');
    expect(v1IdsC).toContain('deepseek-chat');
    expect(v1IdsC).not.toContain('org-a-private-v1');
    expect(v1IdsC).not.toContain('org-b-secret-v9');

    // 3f. Org D (empty byok_only): returns [] and NEVER falls back to settings.publicModelId
    const v1ModelsD = (await (
      await env.app.request('http://127.0.0.1/v1/models', { headers: authD })
    ).json()) as { data: Array<{ id: string }> };
    expect(v1ModelsD.data).toEqual([]);

    const geminiModelsD = (await (
      await env.app.request('http://127.0.0.1/v1beta/models', {
        headers: { 'x-goog-api-key': keyD.plaintextKey },
      })
    ).json()) as { models: unknown[] };
    expect(geminiModelsD.models).toEqual([]);
  });

  it('4. [P2-1] Deployment guide and Operations manual reference the real /api/webhooks/payments/stripe path with zero old typos', () => {
    const deployDoc = fs.readFileSync(
      path.join(ROOT_DIR, 'docs', 'deploy', '上线部署指南.md'),
      'utf8',
    );
    const opsDoc = fs.readFileSync(
      path.join(ROOT_DIR, 'docs', 'guides', '运营手册.md'),
      'utf8',
    );

    expect(deployDoc).toContain('/api/webhooks/payments/stripe');
    expect(deployDoc).not.toContain('/api/payments/webhook/stripe');

    expect(opsDoc).toContain('/api/webhooks/payments/stripe');
    expect(opsDoc).not.toContain('/api/payments/webhook/stripe');
  });

  it('5. [P2-6] site/theme-init.js aligns with console system theme preference and prefers-color-scheme: dark', () => {
    const siteThemeInitSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'site', 'theme-init.js'),
      'utf8',
    );
    expect(siteThemeInitSrc).toContain('prefers-color-scheme: dark');
    expect(siteThemeInitSrc).toContain('"system"');
    expect(siteThemeInitSrc).toContain('colorScheme');
    expect(siteThemeInitSrc).toContain('var LANG_KEY = "flash-studio-lang"');

    function runSiteThemeInit(opts: {
      savedTheme?: string | null;
      savedLang?: string | null;
      prefersDark: boolean;
      throwOnStorage?: boolean;
    }) {
      const attrs = new Map<string, string>();
      const dataset: Record<string, string> = {};
      const style: Record<string, string> = {};
      const storage = {
        getItem: (key: string) => {
          if (opts.throwOnStorage) throw new Error('storage blocked');
          if (key === 'flash-studio-theme') return opts.savedTheme ?? null;
          if (key === 'flash-studio-lang') return opts.savedLang ?? null;
          return null;
        },
      };
      const mockWindow = {
        localStorage: storage,
        matchMedia: (query: string) => ({
          matches:
            query === '(prefers-color-scheme: dark)' ? opts.prefersDark : false,
        }),
      };
      const mockDocument = {
        documentElement: {
          dataset,
          style,
          setAttribute: (k: string, v: string) => {
            attrs.set(k, v);
          },
          getAttribute: (k: string) => attrs.get(k) ?? null,
        },
      };

      const sandbox = {
        window: mockWindow,
        document: mockDocument,
        localStorage: storage,
      };
      vm.runInNewContext(siteThemeInitSrc, sandbox);
      return { attrs, dataset, style };
    }

    // 5a. savedTheme='system' + prefers-color-scheme: dark -> dark
    const sysDark = runSiteThemeInit({
      savedTheme: 'system',
      prefersDark: true,
    });
    expect(sysDark.dataset.theme).toBe('dark');
    expect(sysDark.attrs.get('data-theme')).toBe('dark');
    expect(sysDark.dataset.themePreference).toBe('system');
    expect(sysDark.style.colorScheme).toBe('dark');

    // 5b. savedTheme='system' + prefers-color-scheme: light -> light
    const sysLight = runSiteThemeInit({
      savedTheme: 'system',
      prefersDark: false,
    });
    expect(sysLight.dataset.theme).toBe('light');
    expect(sysLight.attrs.get('data-theme')).toBe('light');
    expect(sysLight.style.colorScheme).toBe('light');

    // 5c. savedTheme unset + prefers-color-scheme: dark -> warm-paper light
    //     (storefront is light-first; visitors opt in to "system" or "dark" explicitly)
    const unsetDark = runSiteThemeInit({
      savedTheme: null,
      prefersDark: true,
    });
    expect(unsetDark.dataset.theme).toBe('light');
    expect(unsetDark.attrs.get('data-theme')).toBe('light');
    expect(unsetDark.dataset.themePreference).toBe('light');
    expect(unsetDark.style.colorScheme).toBe('light');

    // 5d. explicit 'light' overrides prefers-color-scheme: dark
    const explicitLight = runSiteThemeInit({
      savedTheme: 'light',
      prefersDark: true,
    });
    expect(explicitLight.dataset.theme).toBe('light');
    expect(explicitLight.attrs.get('data-theme')).toBe('light');
    expect(explicitLight.style.colorScheme).toBe('light');

    // 5e. explicit 'dark' overrides prefers-color-scheme: light
    const explicitDark = runSiteThemeInit({
      savedTheme: 'dark',
      prefersDark: false,
    });
    expect(explicitDark.dataset.theme).toBe('dark');
    expect(explicitDark.attrs.get('data-theme')).toBe('dark');
    expect(explicitDark.style.colorScheme).toBe('dark');

    // 5f. storage throws -> falls back gracefully without exception
    const errDark = runSiteThemeInit({
      prefersDark: true,
      throwOnStorage: true,
    });
    expect(errDark.dataset.theme).toBe('dark');
    expect(errDark.style.colorScheme).toBe('dark');
  });
});
