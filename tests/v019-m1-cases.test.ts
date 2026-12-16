import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { registerTestLoopbackOrigin } from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { ScopedPromoRepository } from '../server/db/scoped-promo-repo.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';

const MODEL = 'qwen-35b-ultra';
const OTHER_MODEL = 'qwen-35b-other';
const GROUP = 'ultra_fast_pool';
const LITE = 'plan_coding_lite';
const LEGACY_CAP = 120_000_000;

describe('v0.19 M1: single-operator gateway regressions', () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  const attempts: string[] = [];
  let publishedCap: number;
  let exposedModels: string[];
  let debits: { promoMicro: number; walletCny: number };
  let slots: number[];

  async function upstream(name: string, status: number) {
    const server = http.createServer((req, res) => {
      req.resume();
      attempts.push(name);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status !== 200 ? { error: { message: 'Primary down' } } : {
        id: 'chatcmpl-m1',
        object: 'chat.completion',
        model: MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10_000, completion_tokens: 5_000, total_tokens: 15_000 },
      }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    cleanup.push(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No mock upstream port');
    const url = `http://127.0.0.1:${address.port}`;
    cleanup.push(registerTestLoopbackOrigin(url));
    return url;
  }

  // Keep all setup and transport checks outside expected failures. A broken fixture,
  // denied request, empty catalog, or skipped failover must fail the entire suite.
  beforeAll(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v019-m1-cases-'));
    cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const config = loadConfig({
      dataDir,
      secret: 'flash-v019-m1-regression-test-secret',
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath, { singleMerchant: true });
    cleanup.push(() => db.close());
    db.updateSystemSettings({
      modelPricing: [{
        pattern: '*', label: 'Fixed test rate', inputPerM: 1,
        cacheReadPerM: 0.02, outputPerM: 4, offPeakDiscount: false,
      }],
      verification: { ...db.getSystemSettings().verification, tokenAuditEnabled: false },
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    const app = createApp({ config, db, repo, identity, runtime, startedAt: Date.now() });

    const plans = getSubscriptionRepository(db);
    const lite = plans.getPlanByCode(LITE)!;
    plans.upsertPlan({ ...lite, monthlyLimitMicroCny: LEGACY_CAP });
    expect(plans.getPlanByCode(LITE)?.monthlyLimitMicroCny).toBe(LEGACY_CAP);
    const pricing = await app.request('/api/public/pricing');
    expect(pricing.status).toBe(200);
    const { codingMonthlyPlans } = await pricing.json() as {
      codingMonthlyPlans: { plans: Array<{ id: string; quotas: { monthlyCapMicroCny: number } }> };
    };
    publishedCap = codingMonthlyPlans.plans.find((p) => p.id === LITE)!.quotas.monthlyCapMicroCny;
    expect(publishedCap).toBeGreaterThan(0);

    const member = repo.createMember({ name: 'Wallet', totalCostLimitCny: 100 });
    const user = await identity.createUser({
      username: 'm1_user', role: 'user', walletMemberId: member.id,
    });
    const key = repo.createApiKey({ name: 'Key', memberId: member.id, ownerUserId: user.id });
    const headers = { authorization: `Bearer ${key.plaintextKey}` };
    const primary = await upstream('primary', 502);
    const backup = await upstream('backup', 200);

    function channel(name: string, baseUrl: string, tier: number, model: string) {
      return repo.createChannel({
        name, baseUrl, tier, providerPreset: 'vllm', apiKey: 'local',
        protocols: ['openai-chat'], upstreamModel: model, modelPatterns: [model],
        channelGroup: GROUP, ownerMerchantId: PLATFORM_MERCHANT_ID,
        sourceType: 'self_hosted', maxActiveUsers: 4, enabled: true,
        visibility: 'public', allowPrivateTarget: true, allowPaygAccess: false,
        allowedPlanCodes: ['plan_coding_pro'],
      });
    }
    const first = channel('primary', primary, 1, MODEL);
    const second = channel('backup', backup, 2, MODEL);
    channel('same-group-other-model', backup, 1, OTHER_MODEL);

    async function models(): Promise<string[]> {
      const response = await app.request('/v1/models', { headers });
      expect(response.status).toBe(200);
      const { data } = await response.json() as { data: Array<{ id: string }> };
      return data.map((model) => model.id);
    }
    const before = await models();
    expect(before).not.toContain(MODEL);
    expect(before).not.toContain(OTHER_MODEL);
    const promos = new ScopedPromoRepository(db);
    const grant = promos.createGrant({
      label: 'Ultra trial', userId: user.id, walletMemberId: member.id,
      totalMicroCny: 10_000_000, allowedModels: [MODEL],
      allowedChannelGroups: [GROUP], bypassPlanGate: true,
    });
    exposedModels = await models();
    expect(exposedModels).toContain(MODEL);

    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL, messages: [{ role: 'user', content: 'hello' }], max_tokens: 5_000,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ choices: [{ message: { content: 'ok' } }] });
    expect(attempts).toEqual(['primary', 'backup']);
    db.flushGroupCommit({ rethrow: true });
    const logs = repo.queryRequestLogs({ limit: 10 });
    expect(logs.total).toBe(1);
    expect(logs.items[0]).toMatchObject({ channelId: second.id, attempts: 2, costCny: 0.03 });
    debits = {
      promoMicro: promos.getById(grant.id)!.usedMicroCny,
      walletCny: repo.getMemberById(member.id)!.usedCostCny,
    };
    slots = [first, second].map((ch) => runtime.activeUserSlots.getSnapshot(ch.id, 4).activeUsers);
  });

  afterAll(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
  });

  // M2 cases fixed in v0.19 M2; M4 cases fixed in v0.19 M4.
  it('M2: publishes the active database plan cap on the public pricing page', () => {
    expect(publishedCap).toBe(LEGACY_CAP);
  });

  it('M2: a model-specific trial only unlocks that model in the shared group', () => {
    expect(exposedModels).not.toContain(OTHER_MODEL);
  });

  it('M4: the matching trial covers the entire request before the permanent wallet', () => {
    expect(debits).toEqual({ promoMicro: 30_000, walletCny: 0 });
  });

  it('M4: only the GPU serving the successful response keeps the active user', () => {
    expect(slots).toEqual([0, 1]);
  });
});
