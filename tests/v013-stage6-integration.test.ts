import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { registerTestLoopbackOrigin } from '../server/core/ssrf.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { SESSION_COOKIE_NAME } from '../server/routes/auth.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function authHeaders(cookie: string): Record<string, string> {
  return {
    cookie,
    origin: 'http://localhost',
    'content-type': 'application/json',
  };
}

async function startMockServer(
  handler: http.RequestListener,
): Promise<{ origin: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const origin = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(origin);
  return { origin };
}

function createFullAppEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v013-int-'));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    envAdminPassword: 'AdminSecretPassword!2026',
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    startedAt: Date.now(),
  });

  const adminUser = identity.getUserByUsername('admin')!;
  const { rawToken: adminTok } = identity.createSession({ userId: adminUser.id });
  const adminCookie = `${SESSION_COOKIE_NAME}=${adminTok}`;

  const createUserSession = async (username: string, balanceCny = 200) => {
    const wallet = repo.createMember({
      name: `${username}-wallet`,
      totalCostLimitCny: balanceCny,
      enforceTotalCostLimit: true,
    });
    const user = await identity.createUser({
      username,
      displayName: username,
      passwordHash: await hashPassword('UserSecret!2026'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const { rawToken } = identity.createSession({ userId: user.id });
    return {
      user,
      wallet,
      cookie: `${SESSION_COOKIE_NAME}=${rawToken}`,
    };
  };

  return { dir, config, db, repo, identity, app, adminCookie, createUserSession };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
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

describe('v0.13.0 Stage 6 End-to-End Integration (createApp)', () => {
  it('mounts Stage 6 batch-import, batch-test & reconciliation export routes on createApp with RBAC + Friends-Alpha gates', async () => {
    const env = createFullAppEnv();
    const upstream = await startMockServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qwen4-35b' }] }));
    });

    const healthRes = await env.app.request('http://localhost/health');
    expect(healthRes.status).toBe(200);
    expect(((await healthRes.json()) as { version: string }).version).toBe('1.0.0');

    const mchOwner = await env.createUserSession('mch_s6');
    const merchant = env.identity.createMerchant({
      ownerUserId: mchOwner.user.id,
      name: 'Stage6 商家',
      requiredDepositCny: 50,
    });

    // Friends-Alpha default OFF -> /api/merchant/channels/batch-import returns 403 feature_disabled
    const defaultBlocked = await env.app.request(
      'http://localhost/api/merchant/channels/batch-import',
      {
        method: 'POST',
        headers: authHeaders(mchOwner.cookie),
        body: JSON.stringify({ format: 'lines', rawText: `${upstream.origin} | sk-1` }),
      },
    );
    expect(defaultBlocked.status).toBe(403);
    expect(((await defaultBlocked.json()) as { error: string }).error).toBe('feature_disabled');

    // Non-operator cannot access /api/reconciliation/export
    const nonOpExport = await env.app.request(
      'http://localhost/api/reconciliation/export?format=json',
      { headers: { cookie: mchOwner.cookie } },
    );
    expect(nonOpExport.status).toBe(403);

    // Enable marketplace flags + lock deposit
    await env.app.request('http://localhost/api/settings', {
      method: 'PATCH',
      headers: authHeaders(env.adminCookie),
      body: JSON.stringify({
        merchantOnboarding: 'approval',
        featureFlags: {
          merchantSelfService: true,
          multiHopResale: true,
          publicMarket: true,
          fraudArbitration3x: true,
        },
      }),
    });
    await env.app.request('http://localhost/api/merchant/deposit/lock', {
      method: 'POST',
      headers: authHeaders(mchOwner.cookie),
      body: JSON.stringify({ amountCny: 100 }),
    });

    // Operator batch-import + batch-test (allowPrivateTarget=true for self_hosted platform channel)
    const opImport = await env.app.request('http://localhost/api/channels/batch-import', {
      method: 'POST',
      headers: authHeaders(env.adminCookie),
      body: JSON.stringify({
        format: 'json',
        items: [
          {
            name: 'Platform SelfHosted #1',
            providerPreset: 'vllm',
            sourceType: 'self_hosted',
            allowPrivateTarget: true,
            baseUrl: upstream.origin,
            apiKey: 'sk-plat-1',
          },
        ],
      }),
    });
    expect(opImport.status).toBe(200);
    const opImportJson = (await opImport.json()) as {
      ok: boolean;
      results: Array<{ channelId?: string }>;
    };
    expect(opImportJson.ok).toBe(true);
    const createdChId = opImportJson.results[0]!.channelId!;

    const opBatchTest = await env.app.request('http://localhost/api/channels/batch-test', {
      method: 'POST',
      headers: authHeaders(env.adminCookie),
      body: JSON.stringify({ channelIds: [createdChId], concurrency: 2 }),
    });
    expect(opBatchTest.status).toBe(200);
    const opTestJson = (await opBatchTest.json()) as { summary: { passed: number } };
    expect(opTestJson.summary.passed).toBe(1);

    // Reconciliation CSV + JSON on both Operator and Merchant endpoints
    const mchCsvRes = await env.app.request(
      `http://localhost/api/merchant/reconciliation/export?format=csv&days=30&merchantId=${merchant.id}`,
      { headers: { cookie: mchOwner.cookie } },
    );
    expect(mchCsvRes.status).toBe(200);
    const mchBytes = new Uint8Array(await mchCsvRes.arrayBuffer());
    expect(Array.from(mchBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);

    const opCsvRes = await env.app.request(
      'http://localhost/api/reconciliation/export?format=csv&days=30',
      { headers: { cookie: env.adminCookie } },
    );
    expect(opCsvRes.status).toBe(200);
    const opBytes = new Uint8Array(await opCsvRes.arrayBuffer());
    expect(Array.from(opBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('fires all 4 proactive marketplace webhook alerts end-to-end through createApp routes', async () => {
    const env = createFullAppEnv();
    const webhookEvents: Array<Record<string, unknown>> = [];

    const hookSrv = await startMockServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      webhookEvents.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    // Mock cheating upstream that inflates output_tokens by 50x to trigger 5-strike auto-pause
    const cheatingUpstream = await startMockServer((req, res) => {
      if (req.url?.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'inflated-model' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_cheat',
          object: 'chat.completion',
          model: 'inflated-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'short reply' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5000,
            total_tokens: 5010,
          },
        }),
      );
    });

    // Enable webhook + marketplace flags directly via DB (since webhook URL is loopback in test)
    const cur = env.db.getSystemSettings();
    env.db.updateSystemSettings({
      merchantOnboarding: 'approval',
      featureFlags: {
        merchantSelfService: true,
        multiHopResale: true,
        publicMarket: true,
        fraudArbitration3x: true,
      },
      webhook: {
        ...cur.webhook,
        enabled: true,
        provider: 'generic',
        url: `${hookSrv.origin}/hook`,
        minIntervalSec: 60,
        events: {
          ...cur.webhook.events,
          quotaGuard: true,
          channelQuarantined: true,
        },
      },
    });

    // 1) Pending merchant application alert via POST /api/me/merchant-application
    const applicant = await env.createUserSession('applicant_u1');
    const applyRes = await env.app.request(
      'http://localhost/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(applicant.cookie),
        body: JSON.stringify({
          proposedName: '极光智算节点',
          intro: '自有 4090 集群',
          plannedSourceTypes: ['self_hosted'],
        }),
      },
    );
    expect(applyRes.status).toBe(201);

    // 2) 5-strike BPE token inflation auto-pause alert via /v1/chat/completions
    const seller = await env.createUserSession('cheat_seller', 200);
    const sellerMch = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: '虚报算力商',
      requiredDepositCny: 50,
    });
    await env.app.request('http://localhost/api/merchant/deposit/lock', {
      method: 'POST',
      headers: authHeaders(seller.cookie),
      body: JSON.stringify({ amountCny: 60 }),
    });
    const cheatCh = env.repo.createChannel({
      name: 'Cheating Channel',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: cheatingUpstream.origin,
      apiKey: 'sk-cheat',
      upstreamModel: 'inflated-model',
      modelPatterns: ['inflated-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: sellerMch.id,
      visibility: 'public',
    });

    const buyer = await env.createUserSession('alert_buyer', 500);
    const keyRes = await env.app.request('http://localhost/api/me/keys', {
      method: 'POST',
      headers: authHeaders(buyer.cookie),
      body: JSON.stringify({ name: 'buyer-key' }),
    });
    const buyerKey = ((await keyRes.json()) as { plaintextKey: string }).plaintextKey;

    let lastReqId = '';
    for (let i = 0; i < 5; i++) {
      const r = await env.app.request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'inflated-model',
          messages: [{ role: 'user', content: `hi ${i}` }],
        }),
      });
      expect(r.status).toBe(200);
      lastReqId = r.headers.get('x-flash-studio-request-id') || '';
    }
    expect(env.repo.getChannelById(cheatCh.id)!.enabled).toBe(false);

    // 3) Deposit shortfall alert on upheld_fraud_4x slash / unlock below requiredDepositCny
    await env.app.request(
      `http://localhost/api/merchants/${sellerMch.id}`,
      {
        method: 'PATCH',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({ requiredDepositCny: 100 }),
      },
    );
    const cmpCreate = await env.app.request('http://localhost/api/complaints', {
      method: 'POST',
      headers: authHeaders(buyer.cookie),
      body: JSON.stringify({
        requestId: lastReqId,
        reasonCode: 'suspected_fake_model',
        userEvidence: 'Token count was inflated 50x',
      }),
    });
    expect(cmpCreate.status).toBe(201);
    const cmpId = ((await cmpCreate.json()) as { complaint: { id: string } }).complaint.id;

    const cmpResolve = await env.app.request(
      `http://localhost/api/complaints/${cmpId}/resolve`,
      {
        method: 'POST',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({
          decision: 'upheld_fraud_4x',
          resolutionNote: 'Confirmed fraud',
        }),
      },
    );
    expect(cmpResolve.status).toBe(200);

    // 4) Merchant suspension cascade alert via PATCH /api/merchants/:id
    const suspRes = await env.app.request(
      `http://localhost/api/merchants/${sellerMch.id}`,
      {
        method: 'PATCH',
        headers: authHeaders(env.adminCookie),
        body: JSON.stringify({ status: 'suspended' }),
      },
    );
    expect(suspRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 200));

    const kinds = webhookEvents.map(
      (ev) => (ev.details as Record<string, unknown> | undefined)?.kind,
    );
    expect(kinds).toEqual(
      expect.arrayContaining([
        'merchant_application_pending',
        'channel_inflation_paused',
        'merchant_deposit_shortfall',
        'merchant_suspended_cascade',
      ]),
    );

    const sumRow = env.db.raw
      .prepare('SELECT COALESCE(ROUND(SUM(amount_cny), 6), 0) AS s FROM ledger_entries')
      .get() as { s: number };
    expect(Math.abs(sumRow.s)).toBe(0);
  });

  it('completes lossless v0.12 export/import round-trip (upstreamChannelId, allowResale, team grants & CH- invites) and enforces QA-011 on redeem', async () => {
    const src = createFullAppEnv();
    const dst = createFullAppEnv();

    for (const instance of [src, dst]) {
      await instance.app.request('http://localhost/api/settings', {
        method: 'PATCH',
        headers: authHeaders(instance.adminCookie),
        body: JSON.stringify({
          merchantOnboarding: 'approval',
          featureFlags: {
            merchantSelfService: true,
            multiHopResale: true,
            publicMarket: true,
            fraudArbitration3x: true,
          },
        }),
      });
    }

    // Create matching users + merchants on src and dst (with different random IDs!)
    const srcSupplierU = await src.createUserSession('supplier_u');
    const srcResellerU = await src.createUserSession('reseller_u');
    const srcBuyerU = await src.createUserSession('vip_buyer');
    const srcSupplierM = src.identity.createMerchant({
      ownerUserId: srcSupplierU.user.id,
      name: '源头供给商',
      requiredDepositCny: 0,
    });
    const srcResellerM = src.identity.createMerchant({
      ownerUserId: srcResellerU.user.id,
      name: '精选包装商',
      requiredDepositCny: 0,
    });

    const rootCh = src.repo.createChannel({
      name: 'Supplier Team Root',
      providerPreset: 'custom',
      baseUrl: 'https://public-llm.example.com',
      apiKey: 'sk-root-secret',
      upstreamModel: 'qwen4-max',
      modelPatterns: ['qwen4-max'],
      protocols: ['openai-chat'],
      ownerMerchantId: srcSupplierM.id,
      visibility: 'team',
      allowResale: true,
    });

    // Grant reseller_u team access to rootCh
    const grantRes = await src.app.request(
      `http://localhost/api/merchant/channels/${rootCh.id}/team-grants`,
      {
        method: 'POST',
        headers: authHeaders(srcSupplierU.cookie),
        body: JSON.stringify({
          targetIdentifier: 'reseller_u',
          note: 'Allow downstream resale',
        }),
      },
    );
    expect(grantRes.status).toBe(201);

    // Reseller wraps rootCh as an `invite` channel
    const wrapCh = src.repo.createChannel({
      name: 'Reseller Invite Pro',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: 'qwen4-max',
      modelPatterns: ['qwen4-max'],
      protocols: ['openai-chat'],
      ownerMerchantId: srcResellerM.id,
      visibility: 'invite',
      merchantMultiplier: 1.3,
      upstreamChannelId: rootCh.id,
      allowResale: false,
    });

    // Mint CH- invite and redeem by vip_buyer
    const mintRes = await src.app.request(
      `http://localhost/api/merchant/channels/${wrapCh.id}/invites`,
      {
        method: 'POST',
        headers: authHeaders(srcResellerU.cookie),
        body: JSON.stringify({ maxUses: 5, note: 'VIP' }),
      },
    );
    expect(mintRes.status).toBe(201);
    const inviteCode = (
      (await mintRes.json()) as { invites: Array<{ code: string }> }
    ).invites[0]!.code;

    const redeemRes = await src.app.request(
      'http://localhost/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(srcBuyerU.cookie),
        body: JSON.stringify({ code: inviteCode }),
      },
    );
    expect(redeemRes.status).toBe(200);

    // QA-011 check: if merchant switches channel to `team`, CH- invite grant is ALSO honored seamlessly!
    const otherBuyer = await src.createUserSession('other_buyer');
    src.repo.updateChannel(wrapCh.id, { visibility: 'team' });
    const teamInviteRedeem = await src.app.request(
      'http://localhost/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(otherBuyer.cookie),
        body: JSON.stringify({ code: inviteCode }),
      },
    );
    expect(teamInviteRedeem.status).toBe(200);
    src.repo.updateChannel(wrapCh.id, { visibility: 'invite' });

    // Redacted export strips CH- code & apiKey
    const redactedRes = await src.app.request('http://localhost/api/settings/export', {
      headers: { cookie: src.adminCookie },
    });
    expect(redactedRes.status).toBe(200);
    const redactedBundle = (await redactedRes.json()) as {
      schemaVersion: number;
      channelInvites: Array<{ code: string }>;
    };
    expect(redactedBundle.schemaVersion).toBe(4);
    expect(redactedBundle.channelInvites[0]!.code).toBe('');

    // Full export with secrets -> import onto dst
    const exportRes = await src.app.request(
      'http://localhost/api/settings/export?includeSecrets=1',
      { headers: { cookie: src.adminCookie } },
    );
    expect(exportRes.status).toBe(200);
    const fullBundle = (await exportRes.json()) as {
      channels: Array<Record<string, unknown>>;
      channelTeamGrants: unknown[];
      channelInvites: unknown[];
      channelInviteGrants: unknown[];
    };
    expect(fullBundle.channelTeamGrants).toHaveLength(1);
    expect(fullBundle.channelInvites).toHaveLength(1);
    expect(fullBundle.channelInviteGrants).toHaveLength(2);

    // Setup dst merchants with SAME IDs (as after account backup/sync) & users with same usernames
    const dstSupplierU = await dst.createUserSession('supplier_u');
    const dstResellerU = await dst.createUserSession('reseller_u');
    const dstBuyerU = await dst.createUserSession('vip_buyer');
    await dst.createUserSession('other_buyer');
    dst.db.raw
      .prepare(
        `INSERT INTO merchants (id, owner_user_id, name, status, required_deposit_cny, deposit_balance_cny, reputation_score, settlement_delay_days, created_at, updated_at)
         VALUES (?, ?, '源头供给商', 'active', 0, 0, 100, 7, 1700000000000, 1700000000000),
                (?, ?, '精选包装商', 'active', 0, 0, 100, 7, 1700000000000, 1700000000000)`,
      )
      .run(srcSupplierM.id, dstSupplierU.user.id, srcResellerM.id, dstResellerU.user.id);
    dst.db.invalidateMerchantCache();

    // Reverse channel order in bundle to prove topological sort works via HTTP /api/settings/import!
    const reversedBundle = {
      ...fullBundle,
      channels: [...fullBundle.channels].reverse(),
    };

    const importRes = await dst.app.request('http://localhost/api/settings/import', {
      method: 'POST',
      headers: authHeaders(dst.adminCookie),
      body: JSON.stringify({
        mode: 'replace',
        bundle: reversedBundle,
      }),
    });
    expect(importRes.status).toBe(200);
    const importBody = (await importRes.json()) as {
      ok: boolean;
      summary: {
        created: number;
        restoredTeamGrants: number;
        restoredInvites: number;
        restoredInviteGrants: number;
      };
    };
    expect(importBody.ok).toBe(true);
    expect(importBody.summary).toMatchObject({
      created: 2,
      restoredTeamGrants: 1,
      restoredInvites: 1,
      restoredInviteGrants: 2,
    });

    // Verify vip_buyer on dst immediately sees qwen4-max via /v1/models thanks to restored invite + team resale chain!
    const dstKeyRes = await dst.app.request('http://localhost/api/me/keys', {
      method: 'POST',
      headers: authHeaders(dstBuyerU.cookie),
      body: JSON.stringify({ name: 'dst-vip-key' }),
    });
    const dstVipKey = ((await dstKeyRes.json()) as { plaintextKey: string }).plaintextKey;
    const modelsRes = await dst.app.request('http://localhost/v1/models', {
      headers: { authorization: `Bearer ${dstVipKey}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    expect(modelsJson.data.map((m) => m.id)).toContain('qwen4-max');
    void dstResellerU;

    // Hydrogen regression 1: multiHopResale=false blocks importing an enabled resale channel (403)
    await dst.app.request('http://localhost/api/settings', {
      method: 'PATCH',
      headers: authHeaders(dst.adminCookie),
      body: JSON.stringify({ featureFlags: { multiHopResale: false } }),
    });
    const blockedResaleImport = await dst.app.request(
      'http://localhost/api/settings/import',
      {
        method: 'POST',
        headers: authHeaders(dst.adminCookie),
        body: JSON.stringify({
          mode: 'merge',
          bundle: {
            schemaVersion: 4,
            channels: reversedBundle.channels,
          },
        }),
      },
    );
    expect(blockedResaleImport.status).toBe(403);
    await dst.app.request('http://localhost/api/settings', {
      method: 'PATCH',
      headers: authHeaders(dst.adminCookie),
      body: JSON.stringify({ featureFlags: { multiHopResale: true } }),
    });

    // Hydrogen regression 2: merge-mode invite collision across different channel/merchant is rejected 409 & rolled back atomically
    const hijackRes = await dst.app.request('http://localhost/api/settings/import', {
      method: 'POST',
      headers: authHeaders(dst.adminCookie),
      body: JSON.stringify({
        mode: 'merge',
        bundle: {
          schemaVersion: 4,
          channels: [
            {
              name: 'Supplier Team Root',
              providerPreset: 'custom',
              baseUrl: 'https://public-llm.example.com',
              protocols: ['openai-chat'],
              ownerMerchantId: srcSupplierM.id,
              visibility: 'invite',
            },
          ],
          channelInvites: [
            {
              channelName: 'Supplier Team Root',
              code: inviteCode,
              maxUses: 99,
              usedCount: 0,
              enabled: true,
            },
          ],
        },
      }),
    });
    expect(hijackRes.status).toBe(409);
    // Verify Supplier Team Root stayed `team` (entire transaction rolled back!)
    const rootOnDst = dst.repo
      .listChannels()
      .find((c) => c.name === 'Supplier Team Root')!;
    expect(rootOnDst.visibility).toBe('team');
  });
});
