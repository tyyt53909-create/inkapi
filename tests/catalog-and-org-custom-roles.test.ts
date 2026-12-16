import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import type { AppConfig } from '../server/config.js';
import { AlertNotifier } from '../server/core/notifier.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  UNLIMITED_PLAN_QUOTA_MICRO,
  computePlanRemainingQuota,
} from '../server/core/subscriptions/dual-track-billing.js';
import { UsagePoller } from '../server/core/usage-poller.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';
import { getTopupPackRepository } from '../server/db/topup-pack-repo.js';

const tmpDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-catalog-org-roles-'));
  tmpDirs.push(dir);
  const dbPath = path.join(dir, 'test.db');
  const db = new FlashDatabase(dbPath, { singleMerchant: true });
  openDbs.push(db);
  const secret = 'test-master-secret-0123456789abcdef';
  const repo = new FlashRepository(db, secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const notifier = new AlertNotifier(db);
  const usagePoller = new UsagePoller(repo, runtime, notifier, db);
  const mysteryShopper = new MysteryShopperEngine(db, repo, notifier);
  const maintenance = new BackgroundMaintenance(db, repo, runtime, notifier, dir);

  const config: AppConfig = {
    host: '127.0.0.1',
    port: 3456,
    dataDir: dir,
    dbPath,
    secret,
    secretSource: 'env',
    envAdminPassword: null,
    nodeEnv: 'test',
    trustProxy: false,
    trustProxyHops: 1,
    publicBaseUrl: null,
    allowedSetupHosts: [],
    allowedDevOrigins: [],
    allowPrivateUpstreamForMerchants: false,
    shutdownTimeoutMs: 5000,
    maxBodyMb: 10,
    maxUpstreamResponseMb: 16,
    maxDecompressedResponseMb: 32,
    sseWriteTimeoutMs: 60000,
    sseMaxDurationMs: 1800000,
    mailTransport: 'console',
    mailFrom: 'Flash Studio <no-reply@test.local>',
    smtpUrl: null,
  };

  const app = createApp({
    config,
    db,
    repo,
    runtime,
    usagePoller,
    notifier,
    mysteryShopper,
    startedAt: Date.now(),
    isShuttingDown: () => false,
  });

  return { db, repo, identity, app };
}

const BASE_URL = 'http://127.0.0.1:3456';

async function loginAs(
  app: ReturnType<typeof createApp>,
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: BASE_URL,
    },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookiePair = setCookie.split(';')[0]?.trim() ?? '';
  expect(cookiePair).toContain('=');
  return cookiePair;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Customizable Monthly Plans & PAYG Top-up Packs', () => {
  it('supports independent toggles for 5h, daily, and monthly quota windows', () => {
    // 5h disabled, daily=600cr, monthly=9000cr -> 5h limit of 0 must NOT block!
    const no5h = computePlanRemainingQuota({
      window5hEnabled: false,
      dailyLimitEnabled: true,
      monthlyLimitEnabled: true,
      window5hLimitMicroCny: 0,
      dailyLimitMicroCny: 6_000_000,
      monthlyLimitMicroCny: 90_000_000,
      used5hMicroCny: 5_000_000,
      usedDailyMicroCny: 2_000_000,
      usedMonthlyMicroCny: 10_000_000,
    });
    expect(no5h.remaining5hMicroCny).toBe(UNLIMITED_PLAN_QUOTA_MICRO);
    expect(no5h.remainingDailyMicroCny).toBe(4_000_000);
    expect(no5h.planRemainingMicroCny).toBe(4_000_000);
    expect(no5h.limitingWindow).toBe('daily');

    // All three windows disabled -> unlimited within active term
    const allDisabled = computePlanRemainingQuota({
      window5hEnabled: false,
      dailyLimitEnabled: false,
      monthlyLimitEnabled: false,
      window5hLimitMicroCny: 0,
      dailyLimitMicroCny: 0,
      monthlyLimitMicroCny: 0,
      used5hMicroCny: 9_000_000,
      usedDailyMicroCny: 9_000_000,
      usedMonthlyMicroCny: 9_000_000,
    });
    expect(allDisabled.planRemainingMicroCny).toBe(UNLIMITED_PLAN_QUOTA_MICRO);
    expect(allDisabled.limitingWindow).toBeNull();
  });

  it('persists custom plan metadata, window toggles, billingUnit and topup packs via operator API', async () => {
    const { db, identity, app } = createTestEnv();

    await identity.createUser({
      username: 'op_tester',
      password: 'Password123!',
      role: 'operator',
      displayName: 'Operator Tester',
    });
    const opCookie = await loginAs(app, 'op_tester', 'Password123!');
    const opHeaders = {
      'content-type': 'application/json',
      cookie: opCookie,
      origin: 'http://127.0.0.1:3456',
    };

    // Update a monthly plan via operator API
    const putPlanRes = await app.request(`${BASE_URL}/api/subscriptions/plans/plan_coding_custom`, {
      method: 'PUT',
      headers: opHeaders,
      body: JSON.stringify({
        name: '极客畅玩季卡',
        badge: '限时特惠',
        priceMicroCny: 199_000_000,
        durationDays: 90,
        window5hEnabled: false,
        dailyLimitEnabled: true,
        monthlyLimitEnabled: false,
        window5hMicroCny: 0,
        dailyLimitMicroCny: 20_000_000,
        monthlyLimitMicroCny: 0,
        maxConcurrency: 8,
        rpmLimit: 90,
        billingUnit: 'cny',
        valueLeverage: '季卡不设 5h 与月度封顶',
        targetUsers: '长周期重度开发者',
        sortOrder: 5,
        enabled: true,
      }),
    });
    expect(putPlanRes.status).toBe(200);
    const { plan } = (await putPlanRes.json()) as { plan: Record<string, unknown> };
    expect(plan.name).toBe('极客畅玩季卡');
    expect(plan.badge).toBe('限时特惠');
    expect(plan.durationDays).toBe(90);
    expect(plan.window5hEnabled).toBe(false);
    expect(plan.dailyLimitEnabled).toBe(true);
    expect(plan.monthlyLimitEnabled).toBe(false);
    expect(plan.billingUnit).toBe('cny');
    expect(plan.maxConcurrency).toBe(8);

    // Upsert a custom top-up pack
    const putPackRes = await app.request(`${BASE_URL}/api/subscriptions/topup-packs/topup_custom_200`, {
      method: 'PUT',
      headers: opHeaders,
      body: JSON.stringify({
        name: '团队特惠充 200',
        badge: '加赠 10%',
        amountMicroCny: 200_000_000,
        bonusRate: 0.1,
        limitPerUser: 3,
        firstOnlineOnly: false,
        supportedProviders: ['epay', 'stripe'],
        eligibleForReferral: true,
        highlightNote: '充 200 得 22,000 积分',
        displayUnit: 'credits',
        enabled: true,
        sortOrder: 25,
      }),
    });
    expect(putPackRes.status).toBe(200);
    const { pack } = (await putPackRes.json()) as { pack: Record<string, unknown> };
    expect(pack.name).toBe('团队特惠充 200');
    expect(pack.totalCredits).toBe(22000);
    expect(pack.bonusCredits).toBe(2000);

    // Public pricing endpoint reflects both the custom plan and custom topup pack
    const publicRes = await app.request('/api/public/pricing');
    expect(publicRes.status).toBe(200);
    const pubJson = (await publicRes.json()) as {
      codingMonthlyPlans: { plans: Array<{ id: string; billingUnit?: string; quotas: { window5hEnabled?: boolean } }> };
      paygTopup: { tiers: Array<{ id: string; name: string; totalCredits: number }> };
    };
    const foundPlan = pubJson.codingMonthlyPlans.plans.find(
      (p) => p.id === 'plan_coding_custom',
    );
    expect(foundPlan).toBeDefined();
    expect(foundPlan?.billingUnit).toBe('cny');
    expect(foundPlan?.quotas.window5hEnabled).toBe(false);

    const foundPack = pubJson.paygTopup.tiers.find(
      (t) => t.id === 'topup_custom_200',
    );
    expect(foundPack).toBeDefined();
    expect(foundPack?.name).toBe('团队特惠充 200');
    expect(foundPack?.totalCredits).toBe(22000);

    // Delete custom plan and pack cleanly
    const delPlanRes = await app.request(`${BASE_URL}/api/subscriptions/plans/plan_coding_custom`, {
      method: 'DELETE',
      headers: opHeaders,
    });
    expect(delPlanRes.status).toBe(200);
    expect(getSubscriptionRepository(db).getPlanByCode('plan_coding_custom')).toBeNull();

    const delPackRes = await app.request(`${BASE_URL}/api/subscriptions/topup-packs/topup_custom_200`, {
      method: 'DELETE',
      headers: opHeaders,
    });
    expect(delPackRes.status).toBe(200);
    expect(getTopupPackRepository(db).getPackById('topup_custom_200')).toBeNull();
  });
});

describe('Organization Role Templates & Custom Roles', () => {
  it('lists 6 built-in templates, creates reusable custom roles, and enforces fine-grained permissions', async () => {
    const { identity, app } = createTestEnv();

    // Create three regular users
    const ownerUser = await identity.createUser({
      username: 'org_owner_u',
      password: 'Password123!',
      role: 'user',
      displayName: 'Owner User',
    });
    const leadUser = await identity.createUser({
      username: 'org_lead_u',
      password: 'Password123!',
      role: 'user',
      displayName: 'Lead User',
    });
    const customUser = await identity.createUser({
      username: 'org_custom_u',
      password: 'Password123!',
      role: 'user',
      displayName: 'Custom User',
    });
    expect(ownerUser.id).toBeTruthy();

    const ownerCookie = await loginAs(app, 'org_owner_u', 'Password123!');
    const leadCookie = await loginAs(app, 'org_lead_u', 'Password123!');
    const customCookie = await loginAs(app, 'org_custom_u', 'Password123!');
    const originHeader = { origin: 'http://127.0.0.1:3456' };

    // Create org
    const createOrgRes = await app.request(`${BASE_URL}/api/orgs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie, ...originHeader },
      body: JSON.stringify({ name: 'Custom Roles Studio' }),
    });
    expect(createOrgRes.status).toBe(201);
    const { org } = (await createOrgRes.json()) as { org: { id: string } };

    // Verify 6 built-in role templates
    const rolesRes = await app.request(`${BASE_URL}/api/orgs/${org.id}/roles`, {
      headers: { cookie: ownerCookie },
    });
    expect(rolesRes.status).toBe(200);
    const rolesJson = (await rolesRes.json()) as {
      templates: Array<{ id: string }>;
      customRoles: unknown[];
    };
    expect(rolesJson.templates.map((t) => t.id)).toEqual(
      expect.arrayContaining([
        'owner',
        'tech_lead',
        'project_manager',
        'byok_ops',
        'member',
        'viewer',
      ]),
    );

    // Invite leadUser with built-in extended template 'tech_lead'
    const invLeadRes = await app.request(`${BASE_URL}/api/orgs/${org.id}/members`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie, ...originHeader },
      body: JSON.stringify({
        userId: leadUser.id,
        role: 'member',
        roleTemplateId: 'tech_lead',
      }),
    });
    expect(invLeadRes.status).toBe(201);
    const { member: leadMember } = (await invLeadRes.json()) as {
      member: { customRoleName: string; permissions: string[] };
    };
    expect(leadMember.customRoleName).toBe('技术负责人');
    expect(leadMember.permissions).toContain('projects.manage');
    expect(leadMember.permissions).toContain('billing.view_all');
    expect(leadMember.permissions).not.toContain('org.manage');

    // Tech lead CAN create a project and export billing, but CANNOT fund/update org settings
    const leadProjRes = await app.request(`${BASE_URL}/api/orgs/${org.id}/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: leadCookie, ...originHeader },
      body: JSON.stringify({ name: 'Agent Pipeline' }),
    });
    expect(leadProjRes.status).toBe(201);

    const leadExportRes = await app.request(
      `${BASE_URL}/api/orgs/${org.id}/billing/export?format=json`,
      { headers: { cookie: leadCookie } },
    );
    expect(leadExportRes.status).toBe(200);

    const leadPatchOrgRes = await app.request(`${BASE_URL}/api/orgs/${org.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: leadCookie, ...originHeader },
      body: JSON.stringify({ name: 'Hijacked' }),
    });
    expect(leadPatchOrgRes.status).toBe(403);

    // Create a reusable custom role for the org: "外包算法顾问" (can view members & manage own keys + projects)
    const createCustomRoleRes = await app.request(`${BASE_URL}/api/orgs/${org.id}/roles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie, ...originHeader },
      body: JSON.stringify({
        name: '外包算法顾问',
        badge: '项目只管不看账单',
        description: '可建项目与持有本人开发 Key',
        permissions: ['projects.manage', 'keys.manage_own'],
      }),
    });
    expect(createCustomRoleRes.status).toBe(201);
    const { role: savedCustomRole } = (await createCustomRoleRes.json()) as {
      role: { id: string; name: string };
    };

    // Invite customUser with that saved custom role
    const invCustomRes = await app.request(`${BASE_URL}/api/orgs/${org.id}/members`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie, ...originHeader },
      body: JSON.stringify({
        userId: customUser.id,
        role: 'member',
        customRoleId: savedCustomRole.id,
      }),
    });
    expect(invCustomRes.status).toBe(201);

    // Custom user CAN create project, CANNOT export billing
    const customProjRes = await app.request(`${BASE_URL}/api/orgs/${org.id}/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: customCookie, ...originHeader },
      body: JSON.stringify({ name: 'Algo Eval' }),
    });
    expect(customProjRes.status).toBe(201);

    const customExportRes = await app.request(
      `${BASE_URL}/api/orgs/${org.id}/billing/export?format=csv`,
      { headers: { cookie: customCookie } },
    );
    expect(customExportRes.status).toBe(403);

    // Update the saved custom role to grant billing.view_all -> syncs automatically to customUser!
    const patchCustomRoleRes = await app.request(
      `${BASE_URL}/api/orgs/${org.id}/roles/${savedCustomRole.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: ownerCookie, ...originHeader },
        body: JSON.stringify({
          name: '高级算法顾问',
          permissions: ['projects.manage', 'keys.manage_own', 'billing.view_all'],
        }),
      },
    );
    expect(patchCustomRoleRes.status).toBe(200);

    const customExportAfterRes = await app.request(
      `${BASE_URL}/api/orgs/${org.id}/billing/export?format=json`,
      { headers: { cookie: customCookie } },
    );
    expect(customExportAfterRes.status).toBe(200);

    // Inline custom role content update on a member directly (no saved template)
    const inlinePatchRes = await app.request(
      `${BASE_URL}/api/orgs/${org.id}/members/${customUser.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: ownerCookie, ...originHeader },
        body: JSON.stringify({
          customRoleName: '临时审计专员',
          customRoleBadge: '仅查看成员与账单',
          permissions: ['members.view_all', 'billing.view_all'],
        }),
      },
    );
    expect(inlinePatchRes.status).toBe(200);
    const { member: updatedCustom } = (await inlinePatchRes.json()) as {
      member: { role: string; customRoleName: string; permissions: string[] };
    };
    expect(updatedCustom.role).toBe('viewer');
    expect(updatedCustom.customRoleName).toBe('临时审计专员');
    expect(updatedCustom.permissions).toEqual(['members.view_all', 'billing.view_all']);
  });
});
