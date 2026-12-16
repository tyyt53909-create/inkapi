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
import { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import {
  computeReputationRouteFactor,
  recalculateChannelAndMerchantReputation,
} from '../server/core/reputation.js';
import { buildRoutePlan } from '../server/core/router.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v0100-m3-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get mock server address');
  }
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
}

function solveP1FromPrompt(prompt: string): string | null {
  const seedMatch = prompt.match(/let \w+ = (\d+);\s*\n\s*let \w+ = (\d+);/);
  const loopMatch = prompt.match(/\+ (\d+) \* i\) % (\d+);/);
  const tagMatch = prompt.match(/`(RES_[A-F0-9]+)=<integer>`/);
  if (!seedMatch || !loopMatch || !tagMatch) return null;
  let acc = Number(seedMatch[1]);
  let mul = Number(seedMatch[2]);
  const addK = Number(loopMatch[1]);
  const modN = Number(loopMatch[2]);
  for (let i = 1; i <= 3; i++) {
    acc = (acc * mul + addK * i) % modN;
    mul = ((mul + i) % 5) + 2;
  }
  return `${tagMatch[1]}=${acc}`;
}

function getLedgerGlobalSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare('SELECT COALESCE(SUM(amount_cny), 0) AS total FROM ledger_entries')
    .get() as { total: number };
  return Math.round(Number(row.total) * 1_000_000) / 1_000_000;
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

describe('v0.10.0 M3: mystery-shopper sequential probing, S4-D2 probe budget/settlement & reputation-weighted routing', () => {
  it('walks verified -> suspect (no premature ban on 1 fail) -> failed_confirmed (auto-disable + freeze T+7 + -40 rep) and pays probe_expense only on pass', async () => {
    let cheatMode = false;
    const mockUpstream = await startMockServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stream?: boolean;
        messages?: Array<{ role: string; content: string }>;
      };
      const lastUserMsg =
        body.messages?.filter((m) => m.role === 'user').pop()?.content ?? '';
      const solved = solveP1FromPrompt(lastUserMsg);
      const reply = cheatMode ? 'I think the answer is 999999.' : (solved ?? 'OK');

      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-prb',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: reply } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-prb',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-prb',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: reply },
                finish_reason: 'stop',
              },
            ],
          }),
        );
      }
    });

    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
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
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const shopper = new MysteryShopperEngine(db, repo);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      mysteryShopper: shopper,
      startedAt: Date.now(),
    });

    const sellerWallet = repo.createMember({
      name: 'Probe Seller Wallet',
      totalCostLimitCny: 200,
    });
    const sellerUser = await identity.createUser({
      username: 'probe_seller',
      password: 'password123',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Bait And Switch Shop',
    });

    const ch = repo.createChannel({
      name: 'Suspect Relay',
      providerPreset: 'custom',
      baseUrl: mockUpstream.baseUrl,
      apiKey: 'sk-test-probe',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: merchant.id,
      visibility: 'public',
    });

    // 1. First 2 honest probes pass -> channel verified, platform pays probe_expense (zero-sum!)
    const r1 = await shopper.runProbe({
      channelId: ch.id,
      triggerType: 'scheduled',
      suite: 'P1',
    });
    expect(r1.skipped).toBe(false);
    expect(r1.probe?.verdict).toBe('pass');
    expect(r1.probe?.score).toBeGreaterThanOrEqual(80);
    expect(r1.probe?.probeCostCny).toBeGreaterThan(0);
    expect(r1.newVerificationStatus).toBe('verified');
    expect(getLedgerGlobalSum(db)).toBe(0);

    const r2 = await shopper.runProbe({
      channelId: ch.id,
      triggerType: 'scheduled',
      suite: 'P1',
    });
    expect(r2.probe?.verdict).toBe('pass');
    expect(r2.newVerificationStatus).toBe('verified');
    expect(getLedgerGlobalSum(db)).toBe(0);

    const merchantAfterPass = identity.getMerchantById(merchant.id)!;
    expect(merchantAfterPass.pendingEarningCny).toBeGreaterThan(0);
    const earningAfterHonest = merchantAfterPass.pendingEarningCny;

    // 2. Upstream starts cheating (substitutes dummy cheap model)
    cheatMode = true;

    // 1st failure -> moves to 'suspect', NOT disabled yet (protects honest merchants from 1 glitch)
    const f1 = await shopper.runProbe({
      channelId: ch.id,
      triggerType: 'scheduled',
      suite: 'P1',
    });
    expect(f1.probe?.verdict).toBe('fail');
    expect(f1.probe?.probeCostCny).toBe(0); // S4-D2: failed probe pays merchant ZERO
    expect(f1.newVerificationStatus).toBe('suspect');
    expect(f1.confirmedFailed).toBe(false);
    expect(repo.getChannelById(ch.id)!.enabled).toBe(true);
    expect(identity.getMerchantById(merchant.id)!.pendingEarningCny).toBe(
      earningAfterHonest,
    );

    // 2nd failure -> still suspect, not yet banned
    const f2 = await shopper.runProbe({
      channelId: ch.id,
      triggerType: 'suspect_recheck',
      suite: 'P1',
    });
    expect(f2.probe?.verdict).toBe('fail');
    expect(f2.confirmedFailed).toBe(false);
    expect(repo.getChannelById(ch.id)!.enabled).toBe(true);

    // 3rd failure (3 of last 5 fail, avg < 55) -> CONFIRMED FAILED!
    const f3 = await shopper.runProbe({
      channelId: ch.id,
      triggerType: 'suspect_recheck',
      suite: 'P1',
    });
    expect(f3.probe?.verdict).toBe('fail');
    expect(f3.confirmedFailed).toBe(true);
    expect(f3.newVerificationStatus).toBe('failed');

    const failedCh = repo.getChannelById(ch.id)!;
    expect(failedCh.enabled).toBe(false);
    expect(failedCh.verificationStatus).toBe('failed');
    expect(failedCh.reputationScore).toBeLessThan(40);

    const frozenMerchant = identity.getMerchantById(merchant.id)!;
    expect(frozenMerchant.settlementFrozen).toBe(true);
    expect(frozenMerchant.reputationScore).toBeLessThan(60);

    // Anti-wash-reputation: creating a fresh channel under this merchant inherits penalized score (< 80)
    const chNew = repo.createChannel({
      name: 'Fresh Channel Attempt',
      providerPreset: 'custom',
      baseUrl: mockUpstream.baseUrl,
      apiKey: 'sk-fresh',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: merchant.id,
      visibility: 'private',
    });
    expect(chNew.reputationScore).toBeLessThan(60);

    // Operator verification probes endpoint returns full report + summary
    const probesApi = await app.request('/api/verification/probes');
    expect(probesApi.status).toBe(200);
    const probesJson = (await probesApi.json()) as {
      total: number;
      summary: { probeFailed7d: number; todayBudgetSpentCny: number };
      recentEvents: Array<{ eventType: string; penaltyPoints: number }>;
    };
    expect(probesJson.total).toBe(5);
    expect(probesJson.summary.probeFailed7d).toBe(3);
    expect(probesJson.summary.todayBudgetSpentCny).toBeGreaterThan(0);
    expect(
      probesJson.recentEvents.some(
        (e) => e.eventType === 'probe_failed' && e.penaltyPoints === 40,
      ),
    ).toBe(true);
  });

  it('enforces S4-D2 daily probe budget cap and reputation-weighted routing (95 vs 70 vs <60 excluded)', async () => {
    const mockUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-ok',
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
        }),
      );
    });

    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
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
    });
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const shopper = new MysteryShopperEngine(db, repo);
    const app = createApp({
      config,
      db,
      repo,
      runtime,
      mysteryShopper: shopper,
      startedAt: Date.now(),
    });

    // Reputation factor checks
    expect(computeReputationRouteFactor(100)).toBe(1.56);
    expect(computeReputationRouteFactor(95)).toBe(1.41);
    expect(computeReputationRouteFactor(80)).toBe(1.0);
    expect(computeReputationRouteFactor(70)).toBe(0.77);
    expect(computeReputationRouteFactor(60)).toBe(0.56);
    expect(computeReputationRouteFactor(59.9)).toBe(0);

    const chLow = repo.createChannel({
      name: 'Ch-70',
      providerPreset: 'custom',
      baseUrl: mockUpstream.baseUrl,
      apiKey: 'sk-1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      weight: 100,
      visibility: 'public',
    });
    const chHigh = repo.createChannel({
      name: 'Ch-95',
      providerPreset: 'custom',
      baseUrl: mockUpstream.baseUrl,
      apiKey: 'sk-2',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      weight: 100,
      visibility: 'public',
    });
    const chBannedPublic = repo.createChannel({
      name: 'Ch-55-Public',
      providerPreset: 'custom',
      baseUrl: mockUpstream.baseUrl,
      apiKey: 'sk-3',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      weight: 200,
      visibility: 'public',
    });
    const chLowPrivate = repo.createChannel({
      name: 'Ch-55-Private',
      providerPreset: 'custom',
      baseUrl: mockUpstream.baseUrl,
      apiKey: 'sk-4',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      weight: 100,
      visibility: 'private',
    });

    db.raw
      .prepare('UPDATE channels SET reputation_score = 70 WHERE id = ?')
      .run(chLow.id);
    db.raw
      .prepare('UPDATE channels SET reputation_score = 95 WHERE id = ?')
      .run(chHigh.id);
    db.raw
      .prepare('UPDATE channels SET reputation_score = 55 WHERE id = ?')
      .run(chBannedPublic.id);
    db.raw
      .prepare('UPDATE channels SET reputation_score = 55 WHERE id = ?')
      .run(chLowPrivate.id);
    repo.invalidateCaches();

    const plan = buildRoutePlan({
      channels: repo.listChannels(),
      clientProtocol: 'openai-chat',
      runtime,
      fingerprint: 'fp_rep_test',
      requestModel: 'deepseek-v4.1-flash',
      settings: db.getSystemSettings(),
    });
    const orderedIds = plan.candidates.map((c) => c.channel.id);
    expect(orderedIds[0]).toBe(chHigh.id); // 95 score beats 70 score even though Ch-70 was created earlier
    expect(orderedIds[1]).toBe(chLow.id);
    expect(orderedIds).not.toContain(chBannedPublic.id); // <60 public channel excluded!
    expect(orderedIds).toContain(chLowPrivate.id); // private channel still allowed for owner

    // Daily budget guardrail: set dailyBudgetCny = 0 -> routine scheduled probe skipped, manual still runs
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        dailyBudgetCny: 0,
      },
    });
    const skipped = await shopper.runProbe({
      channelId: chHigh.id,
      triggerType: 'scheduled',
    });
    expect(skipped.skipped).toBe(true);

    const manualRes = await app.request(`/api/channels/${chHigh.id}/probe-now`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ suite: 'P1', stream: false }),
    });
    expect(manualRes.status).toBe(200);
    const manualJson = (await manualRes.json()) as {
      ok: boolean;
      probe?: { id: string };
    };
    expect(manualJson.ok).toBe(true);
    expect(manualJson.probe?.id).toMatch(/^prb_/);

    // Public market reputation endpoint works and exposes sanitized merchant reputation
    recalculateChannelAndMerchantReputation(db, repo, chHigh.id);
    const marketRes = await app.request('/api/market/reputation');
    expect(marketRes.status).toBe(200);
    const marketJson = (await marketRes.json()) as {
      items: Array<{ merchantId: string; reputationScore: number }>;
    };
    expect(marketJson.items.length).toBeGreaterThanOrEqual(1);
    expect(marketJson.items[0]!.reputationScore).toBeGreaterThan(0);
  });
});
