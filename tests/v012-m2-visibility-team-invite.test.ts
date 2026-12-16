import {
  clearTestLoopbackOrigins as __clearMockOrigins,
  registerTestLoopbackOrigin as __registerMockOrigin,
} from '../server/core/ssrf.js';
function __regMockOrigin(origin: string): string {
  __registerMockOrigin(origin);
  return origin;
}
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v012-m2-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  if (!match) {
    throw new Error(`Missing session cookie in Set-Cookie: ${setCookie}`);
  }
  return match[0];
}

function authHeaders(cookie: string, json = true): Record<string, string> {
  return {
    cookie,
    origin: 'http://127.0.0.1',
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

async function startDualProtocolMockUpstream(): Promise<{
  baseUrl: string;
  getHitCount: () => number;
}> {
  let hits = 0;
  const server = http.createServer(async (req, res) => {
    hits += 1;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const url = req.url ?? '';
    let reqModel = 'team-model-v1';
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
      };
      if (parsed.model) reqModel = parsed.model;
    } catch {
      // ignore
    }

    if (url.includes('/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `msg_${hits}`,
          type: 'message',
          role: 'assistant',
          model: reqModel,
          content: [{ type: 'text', text: `Anthropic OK (${reqModel})` }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `chatcmpl_${hits}`,
        object: 'chat.completion',
        model: reqModel,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: `OpenAI OK (${reqModel})` },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }),
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to start mock upstream');
  }
  return {
    baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`),
    getHitCount: () => hits,
  };
}

function setupEnv() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    allowPrivateUpstreamForMerchants: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    merchantOnboarding: 'approval',
    featureFlags: {
      multiHopResale: true,
      merchantSelfService: true,
      fraudArbitration3x: true,
      publicMarket: true,
    },
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
      defaultDepositCny: 50,
      defaultSettlementDelayDays: 7,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const settlement = new SettlementService(db, repo, identity);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    identity,
    merchantPortal,
    runtime,
    startedAt: Date.now(),
  });

  const createLoggedInUser = async (
    username: string,
    opts?: {
      role?: 'operator' | 'user';
      walletMemberId?: string;
      initialBalanceCny?: number;
    },
  ) => {
    const walletId =
      opts?.walletMemberId ??
      repo.createMember({
        name: `${username} Wallet`,
        totalCostLimitCny: opts?.initialBalanceCny ?? 200,
        enforceTotalCostLimit: true,
      }).id;
    const user = await identity.createUser({
      username,
      password: 'password123',
      role: opts?.role ?? 'user',
      walletMemberId: walletId,
    });
    const loginRes = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({ username, password: 'password123' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);
    const { plaintextKey, record: apiKey } = repo.createApiKey({
      name: `${username} Key`,
      ownerUserId: user.id,
      memberId: walletId,
    });
    return { user, walletId, cookie, plaintextKey, apiKey };
  };

  return {
    config,
    db,
    repo,
    identity,
    merchantPortal,
    settlement,
    runtime,
    app,
    createLoggedInUser,
  };
}

async function getModelsForKey(
  app: ReturnType<typeof createApp>,
  plaintextKey: string,
): Promise<string[]> {
  const res = await app.request('http://127.0.0.1/v1/models', {
    headers: { authorization: `Bearer ${plaintextKey}` },
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { data: Array<{ id: string }> };
  return json.data.map((d) => d.id);
}

async function getQuotaModelsForKey(
  app: ReturnType<typeof createApp>,
  plaintextKey: string,
): Promise<string[]> {
  const res = await app.request('http://127.0.0.1/v1/quota', {
    headers: { authorization: `Bearer ${plaintextKey}` },
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { limits: { exposedModels: string[] } };
  return json.limits.exposedModels;
}

async function getMeModelsForCookie(
  app: ReturnType<typeof createApp>,
  cookie: string,
): Promise<string[]> {
  const res = await app.request('http://127.0.0.1/api/me', {
    headers: authHeaders(cookie, false),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { exposedModels: string[] };
  return json.exposedModels;
}

async function callChat(
  app: ReturnType<typeof createApp>,
  plaintextKey: string,
  model: string,
): Promise<Response> {
  return app.request('http://127.0.0.1/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${plaintextKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
}

async function callMessages(
  app: ReturnType<typeof createApp>,
  plaintextKey: string,
  model: string,
): Promise<Response> {
  return app.request('http://127.0.0.1/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': plaintextKey,
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
}

async function runPlayground(
  app: ReturnType<typeof createApp>,
  cookie: string,
  model: string,
): Promise<{ ok: boolean; statusCode: number; error?: string }> {
  const res = await app.request('http://127.0.0.1/api/playground/run', {
    method: 'POST',
    headers: authHeaders(cookie),
    body: JSON.stringify({
      model,
      protocol: 'openai-chat',
      prompt: 'ping',
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    ok: boolean;
    statusCode: number;
    error?: string;
  };
}

afterEach(async () => {
  __clearMockOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.12.0 M2: real team & invite visibility + public deposit enforcement across all selection surfaces', () => {
  it('enforces team grants (by user and by shared wallet) identically across /v1/chat/completions, /v1/messages, /v1/models, /v1/quota, /api/me, and /api/playground/run, and revokes immediately', async () => {
    const env = setupEnv();
    const upstream = await startDualProtocolMockUpstream();

    const seller = await env.createLoggedInUser('m2_team_seller');
    const alice = await env.createLoggedInUser('m2_team_alice');
    const outsider = await env.createLoggedInUser('m2_team_outsider');

    const sharedWallet = env.repo.createMember({
      name: 'Shared Team Wallet',
      totalCostLimitCny: 300,
      enforceTotalCostLimit: true,
    });
    const bob = await env.createLoggedInUser('m2_team_bob', {
      walletMemberId: sharedWallet.id,
    });
    const opTeammate = await env.createLoggedInUser('m2_team_op', {
      role: 'operator',
      walletMemberId: sharedWallet.id,
    });

    const merchant = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'Team Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const teamCh = env.repo.createChannel({
      name: 'Private Team Pool',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-team-secret',
      upstreamModel: 'team-model-v1',
      modelPatterns: ['team-model-v1'],
      protocols: ['openai-chat', 'anthropic'],
      ownerMerchantId: merchant.id,
      visibility: 'team',
      sourceType: 'official_payg',
    });

    // 1. Owner always has access
    expect(await getModelsForKey(env.app, seller.plaintextKey)).toContain(
      'team-model-v1',
    );
    expect(
      (await callChat(env.app, seller.plaintextKey, 'team-model-v1')).status,
    ).toBe(200);

    // 2. Before grants: alice, bob, opTeammate, outsider are blocked on ALL 6 surfaces
    for (const u of [alice, bob, opTeammate, outsider]) {
      expect(await getModelsForKey(env.app, u.plaintextKey)).not.toContain(
        'team-model-v1',
      );
      expect(await getQuotaModelsForKey(env.app, u.plaintextKey)).not.toContain(
        'team-model-v1',
      );
      expect(await getMeModelsForCookie(env.app, u.cookie)).not.toContain(
        'team-model-v1',
      );
      expect(
        (await callChat(env.app, u.plaintextKey, 'team-model-v1')).status,
      ).toBe(400);
      expect(
        (await callMessages(env.app, u.plaintextKey, 'team-model-v1')).status,
      ).toBe(400);
    }
    const pgBefore = await runPlayground(
      env.app,
      opTeammate.cookie,
      'team-model-v1',
    );
    expect(pgBefore.ok).toBe(false);

    // 3. Grant team access by user (alice) and by shared wallet (sharedWallet.id)
    const addUserGrantRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${teamCh.id}/team-grants`,
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({
          targetIdentifier: alice.user.username,
          note: 'VIP user',
        }),
      },
    );
    expect(addUserGrantRes.status).toBe(201);
    const aliceGrantId = (
      (await addUserGrantRes.json()) as { grant: { id: string } }
    ).grant.id;

    const addWalletGrantRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${teamCh.id}/team-grants`,
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({
          targetIdentifier: sharedWallet.id,
          note: 'Shared team',
        }),
      },
    );
    expect(addWalletGrantRes.status).toBe(201);
    const walletGrantId = (
      (await addWalletGrantRes.json()) as { grant: { id: string } }
    ).grant.id;

    // 4. Alice (user grant), Bob (wallet grant), and opTeammate (wallet grant) all gain full access
    for (const u of [alice, bob, opTeammate]) {
      expect(await getModelsForKey(env.app, u.plaintextKey)).toContain(
        'team-model-v1',
      );
      expect(await getQuotaModelsForKey(env.app, u.plaintextKey)).toContain(
        'team-model-v1',
      );
      expect(await getMeModelsForCookie(env.app, u.cookie)).toContain(
        'team-model-v1',
      );
      expect(
        (await callChat(env.app, u.plaintextKey, 'team-model-v1')).status,
      ).toBe(200);
      expect(
        (await callMessages(env.app, u.plaintextKey, 'team-model-v1')).status,
      ).toBe(200);
    }

    const pgGranted = await runPlayground(
      env.app,
      opTeammate.cookie,
      'team-model-v1',
    );
    expect(pgGranted.ok).toBe(true);
    expect(pgGranted.statusCode).toBe(200);

    // Outsider remains completely blocked
    expect(await getModelsForKey(env.app, outsider.plaintextKey)).not.toContain(
      'team-model-v1',
    );
    expect(
      (await callChat(env.app, outsider.plaintextKey, 'team-model-v1')).status,
    ).toBe(400);

    // 5. Revoking team grants blocks access immediately across ALL 6 surfaces
    const delUserRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${teamCh.id}/team-grants/${aliceGrantId}`,
      {
        method: 'DELETE',
        headers: authHeaders(seller.cookie, false),
      },
    );
    expect(delUserRes.status).toBe(200);

    const delWalletRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${teamCh.id}/team-grants/${walletGrantId}`,
      {
        method: 'DELETE',
        headers: authHeaders(seller.cookie, false),
      },
    );
    expect(delWalletRes.status).toBe(200);

    for (const u of [alice, bob, opTeammate]) {
      expect(await getModelsForKey(env.app, u.plaintextKey)).not.toContain(
        'team-model-v1',
      );
      expect(await getQuotaModelsForKey(env.app, u.plaintextKey)).not.toContain(
        'team-model-v1',
      );
      expect(await getMeModelsForCookie(env.app, u.cookie)).not.toContain(
        'team-model-v1',
      );
      expect(
        (await callChat(env.app, u.plaintextKey, 'team-model-v1')).status,
      ).toBe(400);
      expect(
        (await callMessages(env.app, u.plaintextKey, 'team-model-v1')).status,
      ).toBe(400);
    }
    const pgRevoked = await runPlayground(
      env.app,
      opTeammate.cookie,
      'team-model-v1',
    );
    expect(pgRevoked.ok).toBe(false);
  });

  it('enforces invite code redemption across all 6 surfaces and blocks disabled/expired/exhausted unredeemed invite codes', async () => {
    const env = setupEnv();
    const upstream = await startDualProtocolMockUpstream();

    const seller = await env.createLoggedInUser('m2_inv_seller');
    const carol = await env.createLoggedInUser('m2_inv_carol');
    const opUser = await env.createLoggedInUser('m2_inv_op', {
      role: 'operator',
    });
    const lateUser = await env.createLoggedInUser('m2_inv_late');

    const merchant = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'Invite Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const inviteCh = env.repo.createChannel({
      name: 'Invite Only Node',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-invite-secret',
      upstreamModel: 'invite-model-v1',
      modelPatterns: ['invite-model-v1'],
      protocols: ['openai-chat', 'anthropic'],
      ownerMerchantId: merchant.id,
      visibility: 'invite',
      sourceType: 'official_payg',
    });

    // Generate 3 invite codes: disabled, expired, and valid (maxUses: 2)
    const disabledInv = env.merchantPortal.createChannelInvites(
      inviteCh.id,
      merchant.id,
      { count: 1, maxUses: 5, note: 'will disable' },
    )[0]!;
    const disableRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${inviteCh.id}/invites/${disabledInv.id}`,
      {
        method: 'PATCH',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(disableRes.status).toBe(200);

    const expiredInv = env.merchantPortal.createChannelInvites(
      inviteCh.id,
      merchant.id,
      {
        count: 1,
        maxUses: 5,
        expiresAt: Date.now() - 60_000,
        note: 'expired',
      },
    )[0]!;

    const validInvRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${inviteCh.id}/invites`,
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({ count: 1, maxUses: 2, expiresInDays: 7 }),
      },
    );
    expect(validInvRes.status).toBe(201);
    const validCode = (
      (await validInvRes.json()) as { invites: Array<{ code: string }> }
    ).invites[0]!.code;

    // Disabled & expired unredeemed invites return 410 and grant NO access
    const rDisabled = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(carol.cookie),
        body: JSON.stringify({ code: disabledInv.code }),
      },
    );
    expect(rDisabled.status).toBe(410);

    const rExpired = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(carol.cookie),
        body: JSON.stringify({ code: expiredInv.code }),
      },
    );
    expect(rExpired.status).toBe(410);

    expect(await getModelsForKey(env.app, carol.plaintextKey)).not.toContain(
      'invite-model-v1',
    );
    expect(
      (await callChat(env.app, carol.plaintextKey, 'invite-model-v1')).status,
    ).toBe(400);
    expect(
      (await runPlayground(env.app, opUser.cookie, 'invite-model-v1')).ok,
    ).toBe(false);

    // Carol and opUser redeem the valid invite code (uses 2/2)
    const rCarol = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(carol.cookie),
        body: JSON.stringify({ code: validCode }),
      },
    );
    expect(rCarol.status).toBe(200);

    const rOp = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(opUser.cookie),
        body: JSON.stringify({ code: validCode }),
      },
    );
    expect(rOp.status).toBe(200);

    // Exhausted invite code rejects 3rd user
    const rLate = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(lateUser.cookie),
        body: JSON.stringify({ code: validCode }),
      },
    );
    expect(rLate.status).toBe(410);

    // Carol and opUser now have access across ALL 6 surfaces
    for (const u of [carol, opUser]) {
      expect(await getModelsForKey(env.app, u.plaintextKey)).toContain(
        'invite-model-v1',
      );
      expect(await getQuotaModelsForKey(env.app, u.plaintextKey)).toContain(
        'invite-model-v1',
      );
      expect(await getMeModelsForCookie(env.app, u.cookie)).toContain(
        'invite-model-v1',
      );
      expect(
        (await callChat(env.app, u.plaintextKey, 'invite-model-v1')).status,
      ).toBe(200);
      expect(
        (await callMessages(env.app, u.plaintextKey, 'invite-model-v1')).status,
      ).toBe(200);
    }
    const pgOk = await runPlayground(env.app, opUser.cookie, 'invite-model-v1');
    expect(pgOk.ok).toBe(true);

    // lateUser remains blocked
    expect(await getModelsForKey(env.app, lateUser.plaintextKey)).not.toContain(
      'invite-model-v1',
    );
    expect(
      (await callChat(env.app, lateUser.plaintextKey, 'invite-model-v1')).status,
    ).toBe(400);
  });

  it('enforces public channel deposit eligibility & merchant active status across all surfaces', async () => {
    const env = setupEnv();
    const upstream = await startDualProtocolMockUpstream();

    const seller = await env.createLoggedInUser('m2_dep_seller', {
      initialBalanceCny: 200,
    });
    const buyer = await env.createLoggedInUser('m2_dep_buyer');

    // Merchant requires 50 CNY deposit; starts with 0 CNY locked
    const merchant = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'Deposit Checked Merchant',
      requiredDepositCny: 50,
    });
    env.repo.invalidateCaches();

    // Direct repo insert simulating a public channel whose merchant deposit is below threshold
    env.repo.createChannel({
      name: 'Public Needs Deposit',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-dep',
      upstreamModel: 'dep-model-v1',
      modelPatterns: ['dep-model-v1'],
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    // Insufficient deposit -> blocked on /v1/models, /v1/quota, /api/me, and /v1/chat/completions
    expect(await getModelsForKey(env.app, buyer.plaintextKey)).not.toContain(
      'dep-model-v1',
    );
    expect(
      await getQuotaModelsForKey(env.app, buyer.plaintextKey),
    ).not.toContain('dep-model-v1');
    expect(await getMeModelsForCookie(env.app, buyer.cookie)).not.toContain(
      'dep-model-v1',
    );
    expect(
      (await callChat(env.app, buyer.plaintextKey, 'dep-model-v1')).status,
    ).toBe(400);

    // Lock 50 CNY deposit -> immediately visible & routable
    env.settlement.lockMerchantDeposit({
      merchantId: merchant.id,
      amountCny: 50,
    });
    expect(await getModelsForKey(env.app, buyer.plaintextKey)).toContain(
      'dep-model-v1',
    );
    expect(await getQuotaModelsForKey(env.app, buyer.plaintextKey)).toContain(
      'dep-model-v1',
    );
    expect(await getMeModelsForCookie(env.app, buyer.cookie)).toContain(
      'dep-model-v1',
    );
    expect(
      (await callChat(env.app, buyer.plaintextKey, 'dep-model-v1')).status,
    ).toBe(200);

    // Suspend merchant -> immediately blocked everywhere
    env.identity.updateMerchant(merchant.id, { status: 'suspended' });
    env.repo.invalidateCaches();
    expect(await getModelsForKey(env.app, buyer.plaintextKey)).not.toContain(
      'dep-model-v1',
    );
    expect(
      (await callChat(env.app, buyer.plaintextKey, 'dep-model-v1')).status,
    ).toBe(400);
  });

  it('keeps /api/playground/run & /api/playground/models parity for default-pool models behind ungranted channels and cleans grants on deleteUser/deleteMember', async () => {
    const env = setupEnv();
    const upstream = await startDualProtocolMockUpstream();

    const seller = await env.createLoggedInUser('m2_pg_seller');
    const opUser = await env.createLoggedInUser('m2_pg_op', {
      role: 'operator',
    });
    const guestUser = await env.createLoggedInUser('m2_pg_guest');

    const merchant = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'PG Team Seller',
    });
    const ch = env.repo.createChannel({
      name: 'Team Only Default Model',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-team-pg',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: [],
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'team',
    });

    // Neither opUser nor guestUser has access -> /api/playground/models returns []
    const pgModelsRes = await env.app.request(
      'http://127.0.0.1/api/playground/models',
      { headers: authHeaders(opUser.cookie, false) },
    );
    expect(pgModelsRes.status).toBe(200);
    expect(
      ((await pgModelsRes.json()) as { models: string[] }).models,
    ).toEqual([]);

    // /api/playground/run for default-pool model must return statusCode 400 (NOT 503!)
    const pgDenied = await runPlayground(
      env.app,
      opUser.cookie,
      'deepseek-v4.1-flash',
    );
    expect(pgDenied.ok).toBe(false);
    expect(pgDenied.statusCode).toBe(400);

    // Grant guestUser by user target and by wallet target -> test deleteUser & deleteMember cleanup
    env.merchantPortal.addTeamGrant(ch.id, guestUser.user.id, seller.user.id);
    const extraWallet = env.repo.createMember({
      name: 'Extra Shared Wallet',
      totalCostLimitCny: 50,
    });
    const guestUser2 = await env.identity.createUser({
      username: 'm2_pg_guest2',
      password: 'password123',
      role: 'user',
      walletMemberId: extraWallet.id,
    });
    env.merchantPortal.addTeamGrant(ch.id, extraWallet.id, seller.user.id);
    const inv = env.merchantPortal.createChannelInvites(ch.id, merchant.id, {
      count: 1,
      maxUses: 5,
    })[0]!;
    env.merchantPortal.redeemChannelInvite(
      inv.code,
      guestUser2.id,
      extraWallet.id,
      env.repo,
    );

    const verBefore = env.db.getChannelAccessCacheVersion();
    expect(await env.identity.deleteUser(guestUser.user.id)).toBe(true);
    const verAfterUserDel = env.db.getChannelAccessCacheVersion();
    expect(verAfterUserDel).toBeGreaterThan(verBefore);
    expect(
      env.db.raw
        .prepare(
          "SELECT COUNT(*) AS cnt FROM channel_team_grants WHERE target_type = 'user' AND target_id = ?",
        )
        .get(guestUser.user.id),
    ).toEqual({ cnt: 0 });

    expect(env.repo.deleteMember(extraWallet.id)).toBe(true);
    expect(env.db.getChannelAccessCacheVersion()).toBeGreaterThan(
      verAfterUserDel,
    );
    expect(
      env.db.raw
        .prepare(
          "SELECT COUNT(*) AS cnt FROM channel_team_grants WHERE target_type = 'wallet' AND target_id = ?",
        )
        .get(extraWallet.id),
    ).toEqual({ cnt: 0 });
    expect(
      env.db.raw
        .prepare(
          'SELECT COUNT(*) AS cnt FROM channel_invite_grants WHERE wallet_member_id = ?',
        )
        .get(extraWallet.id),
    ).toEqual({ cnt: 0 });
  });
});
