/**
 * v0.12.0 对抗性回归测试（qwen4 adversarial）
 *
 * ① 转卖链「拼接超深攻击」与成环拦截：
 *    已存在下游转卖链 B -> A（2 跳）且另有转卖链 D -> C（2 跳）时，
 *    商家 PATCH 把 A 改挂到 D 下会拼接出 B -> A -> D -> C（4 跳）。
 *    validateChannelResaleMutation 必须同时做「候选链自检（≤3 跳）」与
 *    「全部下游链重放（拼接后总深度 ≤3、禁环、禁同商家重复）」，
 *    否则返回 max_depth_exceeded / cycle_detected / duplicate_merchant，
 *    且被拒绝的 PATCH 不得产生任何部分写入。
 * ② computeBillingChain 纯函数 property test：
 *    50 组随机 1/2/3 跳倍率 × 不同抽成比例（含 null/0/1/越界钳制）下，
 *    6 位微元（1e-6 CNY）口径严格零和：sum(entries) === 0，
 *    且逐跳 earning+commission === gross-cost、userCharge 恒等式成立。
 * ③ 渠道邀请码 maxUses 耗尽边界 + 删渠级联清理：
 *    邀请码名额用尽返回 410/code_gone、过期/停用/重复兑换拦截，
 *    DELETE 渠道后 channel_team_grants / channel_invites / channel_invite_grants
 *    三表全部级联清空，已解锁列表与兑换入口同步失效。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  computeBillingChain,
  withPayer,
  type BillingChainHopInput,
} from '../server/core/billing-chain.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  MerchantPortalConflictError,
  MerchantPortalGoneError,
  MerchantPortalNotFoundError,
  MerchantPortalRepository,
} from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const openDbs: FlashDatabase[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v012-adv-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface TestEnv {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  portal: MerchantPortalRepository;
  app: ReturnType<typeof createApp>;
  adminCookie: string;
  createLoggedInUser: (
    username: string,
  ) => Promise<{
    userId: string;
    username: string;
    walletId: string;
    cookie: string;
  }>;
}

async function setupEnv(): Promise<TestEnv> {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'v012-adv.db');
  const config = loadConfig({
    dataDir: dir,
    dbPath,
    secret: 'test-secret-v012-adv-0123456789abcdef',
    envAdminPassword: 'admin-password-123',
    allowInProcessLoopback: true,
    allowPrivateUpstreamForMerchants: false,
  });
  const db = new FlashDatabase(dbPath);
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
  const portal = new MerchantPortalRepository(db, identity);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    merchantPortal: portal,
    startedAt: Date.now(),
  });

  const loginRes = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'admin-password-123',
    }),
  });
  expect(loginRes.status).toBe(200);
  const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

  const createLoggedInUser: TestEnv['createLoggedInUser'] = async (username) => {
    const password = 'adv-pass-123';
    const user = await identity.createUser({
      username,
      displayName: `${username}-disp`,
      password,
      role: 'user',
    });
    const ensured = identity.ensureUserWallet(user.id);
    repo.invalidateCaches();
    const res = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
    return { userId: user.id, username, walletId: ensured.walletMemberId, cookie };
  };

  return { db, repo, identity, portal, app, adminCookie, createLoggedInUser };
}

function authHeaders(cookie: string) {
  return { cookie, 'content-type': 'application/json' };
}

// ---------------------------------------------------------------------------
// ① 转卖拓扑对抗夹具：B -> A（2 跳）+ D -> C（2 跳）两条独立转卖链
// ---------------------------------------------------------------------------

interface ResaleGraph {
  uA: { userId: string; username: string; cookie: string };
  uB: { userId: string; username: string; cookie: string };
  uC: { userId: string; username: string; cookie: string };
  uD: { userId: string; username: string; cookie: string };
  chA: string; // mA 的根渠道（被 B 转卖）
  chB: string; // mB 转卖 A => B -> A
  chC: string; // mC 的根渠道
  chD: string; // mD 转卖 C => D -> C
}

async function createRootChannel(
  env: TestEnv,
  cookie: string,
  name: string,
  visibility: 'public' | 'team' | 'invite' | 'private' = 'public',
): Promise<string> {
  const res = await env.app.request('http://127.0.0.1/api/merchant/channels', {
    method: 'POST',
    headers: authHeaders(cookie),
    body: JSON.stringify({
      name,
      baseUrl: `https://${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.example.com`,
      apiKey: 'sk-adv-root-secret',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      visibility,
      merchantMultiplier: 1.0,
      allowResale: true,
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { channel: { id: string } }).channel.id;
}

async function createResaleChannel(
  env: TestEnv,
  cookie: string,
  name: string,
  upstreamChannelId: string,
  merchantMultiplier: number,
): Promise<string> {
  const res = await env.app.request('http://127.0.0.1/api/merchant/channels', {
    method: 'POST',
    headers: authHeaders(cookie),
    body: JSON.stringify({
      name,
      upstreamChannelId,
      merchantMultiplier,
      visibility: 'public',
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { channel: { id: string } }).channel.id;
}

async function setupResaleGraph(env: TestEnv): Promise<ResaleGraph> {
  const uA = await env.createLoggedInUser('adv_a');
  const uB = await env.createLoggedInUser('adv_b');
  const uC = await env.createLoggedInUser('adv_c');
  const uD = await env.createLoggedInUser('adv_d');

  const mA = env.identity.createMerchant({
    ownerUserId: uA.userId,
    name: 'Adv Merchant A',
    requiredDepositCny: 0,
  });
  const mB = env.identity.createMerchant({
    ownerUserId: uB.userId,
    name: 'Adv Merchant B',
    requiredDepositCny: 0,
  });
  const mC = env.identity.createMerchant({
    ownerUserId: uC.userId,
    name: 'Adv Merchant C',
    requiredDepositCny: 0,
  });
  const mD = env.identity.createMerchant({
    ownerUserId: uD.userId,
    name: 'Adv Merchant D',
    requiredDepositCny: 0,
  });
  env.repo.invalidateCaches();

  const chA = await createRootChannel(env, uA.cookie, 'Adv Root A');
  const chB = await createResaleChannel(env, uB.cookie, 'Adv Resale B', chA, 1.2);
  const chC = await createRootChannel(env, uC.cookie, 'Adv Root C');
  const chD = await createResaleChannel(env, uD.cookie, 'Adv Resale D', chC, 1.3);

  return { uA, uB, uC, uD, chA, chB, chC, chD };
}

/** 解析渠道转卖链并要求成功，失败时抛出可读错误（便于断言深度）。 */
function resolveChainOk(env: TestEnv, channelId: string) {
  const res = env.portal.resolveChannelChain(
    env.repo.getChannelById(channelId)!,
    new Map(env.repo.listChannels().map((ch) => [ch.id, ch])),
    env.repo,
  );
  if (!res.ok) {
    throw new Error(`expected resale chain ok, got ${res.code}: ${res.message}`);
  }
  return res;
}

describe('v0.12.0 adversarial ①: PATCH 拼接超深(>3跳)与成环拦截', () => {
  it('1a. 拦截 B->A + D->C 拼接成 B->A->D->C 的 4 跳 PATCH（HTTP 层 400 且零写入）', async () => {
    const env = await setupEnv();
    const g = await setupResaleGraph(env);

    // 攻击前置状态确认：B -> A（2 跳）、D -> C（2 跳）
    expect(resolveChainOk(env, g.chB).depth).toBe(2);
    expect(resolveChainOk(env, g.chD).depth).toBe(2);

    // 攻击：商家 A 把渠道 A PATCH 为转卖 D => 拼接出 4 跳链
    const patchRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${g.chA}`,
      {
        method: 'PATCH',
        headers: authHeaders(g.uA.cookie),
        body: JSON.stringify({ upstreamChannelId: g.chD, merchantMultiplier: 1.1 }),
      },
    );
    expect(patchRes.status).toBe(400);
    const patchBody = (await patchRes.json()) as { error: string; message: string };
    expect(patchBody.error).toBe('max_depth_exceeded');

    // 被拒绝的 PATCH 不得留下部分写入：A 仍是根渠道，B 仍挂在 A 上
    const aAfter = env.repo.getChannelById(g.chA)!;
    const bAfter = env.repo.getChannelById(g.chB)!;
    expect(aAfter.upstreamChannelId).toBeNull();
    expect(bAfter.upstreamChannelId).toBe(g.chA);

    // 原 2 跳链仍可正常解析（攻击未污染拓扑）
    expect(resolveChainOk(env, g.chB).depth).toBe(2);
  });

  it('1b. 拦截 PATCH 成环：A 改挂自己的直接下游 B / 改挂自己 / 经 X3->B 三节点环', async () => {
    const env = await setupEnv();
    const g = await setupResaleGraph(env);

    // 环 1：A 改挂直接下游 B（B -> A 已存在）=> A <-> B 双向环
    const cycleRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${g.chA}`,
      {
        method: 'PATCH',
        headers: authHeaders(g.uA.cookie),
        body: JSON.stringify({ upstreamChannelId: g.chB, merchantMultiplier: 1.1 }),
      },
    );
    expect(cycleRes.status).toBe(400);
    expect(((await cycleRes.json()) as { error: string }).error).toBe('cycle_detected');

    const candidateBase = env.repo.getChannelById(g.chA)!;

    // 环 2：自转卖 A -> A
    const selfRes = env.portal.validateChannelResaleMutation({
      candidateChannel: { ...candidateBase, upstreamChannelId: g.chA, merchantMultiplier: 1.1 },
      repo: env.repo,
    });
    expect(selfRes.ok).toBe(false);
    expect(!selfRes.ok && selfRes.code).toBe('cycle_detected');

    // 环 3：三节点环 —— mC 新建 X3 转卖 B（X3 -> B -> A，3 跳合法），
    // 随后 A 改挂 X3 => A -> X3 -> B -> A 成环
    const chX3 = await createResaleChannel(env, g.uC.cookie, 'Adv X3', g.chB, 1.1);
    expect(resolveChainOk(env, chX3).depth).toBe(3);

    const loopRes = env.portal.validateChannelResaleMutation({
      candidateChannel: { ...candidateBase, upstreamChannelId: chX3, merchantMultiplier: 1.1 },
      repo: env.repo,
    });
    expect(loopRes.ok).toBe(false);
    expect(!loopRes.ok && loopRes.code).toBe('cycle_detected');

    // 数据库未被任何被拒变更污染
    expect(env.repo.getChannelById(g.chA)!.upstreamChannelId).toBeNull();
  });

  it('1c. 拦截拼接超深全部变体（4跳/5跳/下游已 3 跳）与同商家重复入链，合法 3 跳放行', async () => {
    const env = await setupEnv();
    const g = await setupResaleGraph(env);
    const candidateBase = env.repo.getChannelById(g.chA)!;

    // 变体 1：B -> A（2 跳）+ A -> D -> C（2 跳）= 4 跳拼接。
    // 候选链自检只见 A -> D -> C = 3 跳，必须靠下游链重放拦截
    const splice4 = env.portal.validateChannelResaleMutation({
      candidateChannel: { ...candidateBase, upstreamChannelId: g.chD, merchantMultiplier: 1.1 },
      repo: env.repo,
    });
    expect(splice4.ok).toBe(false);
    expect(!splice4.ok && splice4.code).toBe('max_depth_exceeded');

    // 合法对照：仅 B -> A 下游时，A 改挂根渠道 C => B -> A -> C 恰 3 跳，必须放行
    const legitRes = env.portal.validateChannelResaleMutation({
      candidateChannel: { ...candidateBase, upstreamChannelId: g.chC, merchantMultiplier: 1.1 },
      repo: env.repo,
    });
    expect(legitRes.ok).toBe(true);

    // 变体 2：第 5 个商家 mE 新建 X3 转卖 B => X3 -> B -> A（下游已 3 跳）。
    // 同样的 A -> C 拼接变成 X3 -> B -> A -> C = 4 跳，必须拦截（对照上一步的合法）。
    // 注意 X3 必须挂在独立商家下，避免与根渠道 C 同商家而先触发 duplicate_merchant。
    const uE = await env.createLoggedInUser('adv_e');
    env.identity.createMerchant({
      ownerUserId: uE.userId,
      name: 'Adv Merchant E',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();
    const chX3 = await createResaleChannel(env, uE.cookie, 'Adv X3 Deep', g.chB, 1.1);
    expect(resolveChainOk(env, chX3).depth).toBe(3);
    const spliceDeep = env.portal.validateChannelResaleMutation({
      candidateChannel: { ...candidateBase, upstreamChannelId: g.chC, merchantMultiplier: 1.1 },
      repo: env.repo,
    });
    expect(spliceDeep.ok).toBe(false);
    expect(!spliceDeep.ok && spliceDeep.code).toBe('max_depth_exceeded');

    // 变体 3：5 跳拼接 —— X3 -> B -> A（3 跳）+ A -> D -> C（2 跳）= 5 跳
    const splice5 = env.portal.validateChannelResaleMutation({
      candidateChannel: { ...candidateBase, upstreamChannelId: g.chD, merchantMultiplier: 1.1 },
      repo: env.repo,
    });
    expect(splice5.ok).toBe(false);
    expect(!splice5.ok && splice5.code).toBe('max_depth_exceeded');

    // 变体 4：同商家重复入链 —— mB 另建根渠道 E2，A 改挂 E2 => B -> A -> E2 中 mB 出现两次
    const chE2 = await createRootChannel(env, g.uB.cookie, 'Adv Root E2');
    const dupRes = env.portal.validateChannelResaleMutation({
      candidateChannel: { ...candidateBase, upstreamChannelId: chE2, merchantMultiplier: 1.1 },
      repo: env.repo,
    });
    expect(dupRes.ok).toBe(false);
    expect(!dupRes.ok && dupRes.code).toBe('duplicate_merchant');

    // 所有被拒变更都不得落库
    expect(env.repo.getChannelById(g.chA)!.upstreamChannelId).toBeNull();
  });

  it('1d. 合法 3 跳拼接（B->A->C）经 HTTP PATCH 放行并落库，且总深度仍受 3 跳约束', async () => {
    const env = await setupEnv();
    const g = await setupResaleGraph(env);

    const patchRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${g.chA}`,
      {
        method: 'PATCH',
        headers: authHeaders(g.uA.cookie),
        body: JSON.stringify({ upstreamChannelId: g.chC, merchantMultiplier: 1.1 }),
      },
    );
    expect(patchRes.status).toBe(200);

    const aAfter = env.repo.getChannelById(g.chA)!;
    expect(aAfter.upstreamChannelId).toBe(g.chC);

    // 拼接后的 B -> A -> C 总深度恰为 3（允许的上限）
    expect(resolveChainOk(env, g.chB).depth).toBe(3);

    // 上限约束仍然生效：再给 A 找一个更深上游（D -> C 已是 2 跳）拼接 => 4 跳必须拒绝
    const againRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${g.chA}`,
      {
        method: 'PATCH',
        headers: authHeaders(g.uA.cookie),
        body: JSON.stringify({ upstreamChannelId: g.chD, merchantMultiplier: 1.1 }),
      },
    );
    expect(againRes.status).toBe(400);
    expect(((await againRes.json()) as { error: string }).error).toBe(
      'max_depth_exceeded',
    );
    // 状态保持：A 仍挂 C
    expect(env.repo.getChannelById(g.chA)!.upstreamChannelId).toBe(g.chC);
  });
});

// ---------------------------------------------------------------------------
// ② computeBillingChain 6 位微元严格零和 property test
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function microSum(entries: ReadonlyArray<{ amountCny: number }>): number {
  return entries.reduce((acc, e) => acc + Math.round(e.amountCny * 1e6), 0);
}

describe('v0.12.0 adversarial ②: computeBillingChain 微元零和 property', () => {
  it('2a. 50 组随机 1/2/3 跳倍率 × 不同抽成比例：entries 微元求和严格为 0', () => {
    const rnd = mulberry32(0x51234abd);
    // 随机用例的取值范围保证乘积不触发溢出（溢出路径由 2b 确定性覆盖），
    // 从而 50 组全部进入零和断言而不被 throw 短路。
    const multiplierPool = [0.01, 1, 1.000001, 1.234567, 2.5, 3.5];
    const ratePool: Array<number | null> = [
      null,
      0,
      1,
      0.5,
      0.123456,
      0.999999,
      1.5, // > 1 必须被钳制
      -0.25, // < 0 必须被钳制
    ];
    const keyMultiplierPool = [0, -1, 0.01, 1, 1.5, 3.333333, 100];
    const defaultRatePool = [0, 0.06, 0.5, 0.123456];

    for (let i = 0; i < 50; i++) {
      const hopCount = 1 + Math.floor(rnd() * 3); // 1 / 2 / 3 跳
      const hops: BillingChainHopInput[] = Array.from(
        { length: hopCount },
        (_, h) => ({
          merchantId: `m_adv_${i}_${h}`,
          ownerWalletId: rnd() < 0.5 ? `w_adv_${i}_${h}` : null,
          multiplier:
            rnd() < 0.4
              ? multiplierPool[Math.floor(rnd() * multiplierPool.length)]!
              : Math.round((0.01 + rnd() * 3.49) * 1e6) / 1e6,
          commissionRate:
            rnd() < 0.35
              ? ratePool[Math.floor(rnd() * ratePool.length)]
              : Math.round(rnd() * 1e6) / 1e6,
        }),
      );
      const baseCny =
        rnd() < 0.3
          ? Math.floor(rnd() * 1000) / 1000 // 毫级小数
          : Math.floor(rnd() * 1_000_000) / 100; // 分级金额 0 ~ 1 万
      const keyMultiplier =
        keyMultiplierPool[Math.floor(rnd() * keyMultiplierPool.length)]!;
      const defaultCommissionRate =
        defaultRatePool[Math.floor(rnd() * defaultRatePool.length)]!;

      const res = computeBillingChain({
        baseCny,
        hops,
        keyMultiplier,
        defaultCommissionRate,
      });

      // 不变量 1：全账本微元求和严格为 0（6 位小数零和）
      expect(microSum(res.entries)).toBe(0);
      // 不变量 2：不允许出现 -0 金额
      for (const e of res.entries) {
        expect(Object.is(e.amountCny, -0)).toBe(false);
        expect(Number.isFinite(e.amountCny)).toBe(true);
      }
      // 不变量 3：逐跳 earning + commission === gross - cost（微元精确）
      for (const h of res.hops) {
        expect(
          Math.round(h.merchantEarningCny * 1e6) +
            Math.round(h.platformCommissionCny * 1e6),
        ).toBe(Math.round(h.grossCny * 1e6) - Math.round(h.costCny * 1e6));
      }
      // 不变量 4：userCharge === Σ(earning + commission) + platformAdjust
      const distributed = res.hops.reduce(
        (acc, h) =>
          acc +
          Math.round(h.merchantEarningCny * 1e6) +
          Math.round(h.platformCommissionCny * 1e6),
        0,
      );
      expect(Math.round(res.userChargeCny * 1e6)).toBe(
        distributed + Math.round(res.platformAdjustCny * 1e6),
      );
      // 不变量 5：withPayer 只换付款方账户，不破坏零和
      const paid = withPayer(res, { accountType: 'wallet', accountId: 'w_payer_adv' });
      expect(microSum(paid.entries)).toBe(0);
      expect(paid.entries[0]!.accountType).toBe('wallet');
      expect(paid.entries[0]!.kind).toBe('usage_charge');
    }
  });

  it('2b. 极端与非法输入：溢出抛错、边界钳制、非法参数拒绝', () => {
    // 大额溢出必须抛错（1e11 CNY × 100 × 100 × 100 远超 1e15 微元安全上限）
    expect(() =>
      computeBillingChain({
        baseCny: 1e11,
        hops: [
          { merchantId: 'a', ownerWalletId: null, multiplier: 100, commissionRate: 0.1 },
          { merchantId: 'b', ownerWalletId: null, multiplier: 100, commissionRate: 0.1 },
          { merchantId: 'c', ownerWalletId: null, multiplier: 100, commissionRate: 0.1 },
        ],
        keyMultiplier: 100,
        defaultCommissionRate: 0.1,
      }),
    ).toThrow(/overflow/i);

    // 抽成比例越界钳制：rate>1 => 商家收益 0、平台全拿；rate<0 => 商家全拿
    const clampedHigh = computeBillingChain({
      baseCny: 100,
      hops: [{ merchantId: 'a', ownerWalletId: null, multiplier: 1, commissionRate: 5 }],
      keyMultiplier: 1,
      defaultCommissionRate: 0,
    });
    expect(clampedHigh.hops[0]!.merchantEarningCny).toBe(0);
    expect(clampedHigh.hops[0]!.platformCommissionCny).toBe(100);
    expect(microSum(clampedHigh.entries)).toBe(0);

    const clampedLow = computeBillingChain({
      baseCny: 100,
      hops: [{ merchantId: 'a', ownerWalletId: null, multiplier: 1, commissionRate: -3 }],
      keyMultiplier: 1,
      defaultCommissionRate: 0.5,
    });
    expect(clampedLow.hops[0]!.merchantEarningCny).toBe(100);
    expect(clampedLow.hops[0]!.platformCommissionCny).toBe(0);
    expect(microSum(clampedLow.entries)).toBe(0);

    // 非法输入拒绝
    expect(() =>
      computeBillingChain({
        baseCny: 1,
        hops: [],
        keyMultiplier: 1,
        defaultCommissionRate: 0,
      }),
    ).toThrow();
    expect(() =>
      computeBillingChain({
        baseCny: -1,
        hops: [{ merchantId: 'a', ownerWalletId: null, multiplier: 1, commissionRate: null }],
        keyMultiplier: 1,
        defaultCommissionRate: 0,
      }),
    ).toThrow();
    expect(() =>
      computeBillingChain({
        baseCny: 1,
        hops: [{ merchantId: 'a', ownerWalletId: null, multiplier: 0.001, commissionRate: null }],
        keyMultiplier: 1,
        defaultCommissionRate: 0,
      }),
    ).toThrow();
    expect(() =>
      computeBillingChain({
        baseCny: 1,
        hops: [{ merchantId: '', ownerWalletId: null, multiplier: 1, commissionRate: null }],
        keyMultiplier: 1,
        defaultCommissionRate: 0,
      }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// ③ 渠道邀请码 maxUses 耗尽边界 + 删渠级联清理
// ---------------------------------------------------------------------------

describe('v0.12.0 adversarial ③: 邀请码 maxUses 边界与删渠级联', () => {
  it('3a. maxUses 耗尽边界：名额内 200、耗尽后 410/code_gone，计数精确', async () => {
    const env = await setupEnv();
    const owner = await env.createLoggedInUser('inv_owner');
    const merchant = env.identity.createMerchant({
      ownerUserId: owner.userId,
      name: 'Invite Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const chId = await createRootChannel(env, owner.cookie, 'Invite Channel One');
    // 渠道可见性切换为 invite 语义不影响邀请码本身，这里直接用仓库层建邀请码
    const invites = env.portal.createChannelInvites(chId, merchant.id, {
      count: 1,
      maxUses: 2,
      now: Date.now(),
    });
    const code = invites[0]!.code;
    expect(invites[0]!.maxUses).toBe(2);

    const u1 = await env.createLoggedInUser('inv_u1');
    const u2 = await env.createLoggedInUser('inv_u2');
    const u3 = await env.createLoggedInUser('inv_u3');

    const r1 = await env.app.request('http://127.0.0.1/api/me/channel-invites/redeem', {
      method: 'POST',
      headers: authHeaders(u1.cookie),
      body: JSON.stringify({ code }),
    });
    expect(r1.status).toBe(200);

    const r2 = await env.app.request('http://127.0.0.1/api/me/channel-invites/redeem', {
      method: 'POST',
      headers: authHeaders(u2.cookie),
      body: JSON.stringify({ code }),
    });
    expect(r2.status).toBe(200);

    // 名额耗尽（usedCount === maxUses）：第三个用户必须 410
    const r3 = await env.app.request('http://127.0.0.1/api/me/channel-invites/redeem', {
      method: 'POST',
      headers: authHeaders(u3.cookie),
      body: JSON.stringify({ code }),
    });
    expect(r3.status).toBe(410);
    expect(((await r3.json()) as { error: string }).error).toBe('code_gone');

    // 计数精确：usedCount === maxUses === 2
    const access = env.portal.listChannelAccess(chId);
    expect(access.invites).toHaveLength(1);
    expect(access.invites[0]!.usedCount).toBe(2);
    expect(access.invites[0]!.maxUses).toBe(2);

    // maxUses=1 边界：首个用户成功、次个用户立即 410
    const soloInvites = env.portal.createChannelInvites(chId, merchant.id, {
      count: 1,
      maxUses: 1,
      now: Date.now(),
    });
    const u4 = await env.createLoggedInUser('inv_u4');
    const u5 = await env.createLoggedInUser('inv_u5');
    const s1 = await env.app.request('http://127.0.0.1/api/me/channel-invites/redeem', {
      method: 'POST',
      headers: authHeaders(u4.cookie),
      body: JSON.stringify({ code: soloInvites[0]!.code }),
    });
    expect(s1.status).toBe(200);
    const s2 = await env.app.request('http://127.0.0.1/api/me/channel-invites/redeem', {
      method: 'POST',
      headers: authHeaders(u5.cookie),
      body: JSON.stringify({ code: soloInvites[0]!.code }),
    });
    expect(s2.status).toBe(410);
  });

  it('3b. 仓库层边界：过期/停用/重复兑换/无效码全部拦截', async () => {
    const env = await setupEnv();
    const owner = await env.createLoggedInUser('inv_repo_owner');
    const merchant = env.identity.createMerchant({
      ownerUserId: owner.userId,
      name: 'Invite Repo Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();
    const chId = await createRootChannel(env, owner.cookie, 'Invite Repo Channel');
    const now = Date.now();

    const uA = await env.createLoggedInUser('inv_repo_a');
    const uB = await env.createLoggedInUser('inv_repo_b');

    // 过期邀请码
    const expired = env.portal.createChannelInvites(chId, merchant.id, {
      count: 1,
      maxUses: 5,
      expiresAt: now - 1000,
      now,
    });
    expect(() =>
      env.portal.redeemChannelInvite(expired[0]!.code, uA.userId, null, env.repo, now + 1),
    ).toThrow(MerchantPortalGoneError);

    // 停用邀请码
    const disabled = env.portal.createChannelInvites(chId, merchant.id, {
      count: 1,
      maxUses: 5,
      now,
    });
    env.portal.updateChannelInvite(chId, disabled[0]!.id, { enabled: false });
    expect(() =>
      env.portal.redeemChannelInvite(disabled[0]!.code, uA.userId, null, env.repo, now + 1),
    ).toThrow(MerchantPortalGoneError);

    // 重复兑换（同用户二次解锁同渠道）-> Conflict
    const fresh = env.portal.createChannelInvites(chId, merchant.id, {
      count: 1,
      maxUses: 5,
      now,
    });
    env.portal.redeemChannelInvite(fresh[0]!.code, uA.userId, null, env.repo, now + 1);
    expect(() =>
      env.portal.redeemChannelInvite(fresh[0]!.code, uA.userId, null, env.repo, now + 2),
    ).toThrow(MerchantPortalConflictError);

    // 不同用户仍可消耗剩余名额
    expect(() =>
      env.portal.redeemChannelInvite(fresh[0]!.code, uB.userId, null, env.repo, now + 3),
    ).not.toThrow();

    // 无效邀请码
    expect(() =>
      env.portal.redeemChannelInvite('CH-XXXX-XXXX', uB.userId, null, env.repo, now + 4),
    ).toThrow(MerchantPortalNotFoundError);
  });

  it('3c. 删渠级联清理：DELETE 渠道后三张授权/邀请表清零，解锁列表与兑换同步失效', async () => {
    const env = await setupEnv();
    const owner = await env.createLoggedInUser('cascade_owner');
    const merchant = env.identity.createMerchant({
      ownerUserId: owner.userId,
      name: 'Cascade Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();
    // 渠道设为 invite 可见性：已核销用户才会出现在 /api/me/channel-access 解锁列表
    const chId = await createRootChannel(env, owner.cookie, 'Cascade Channel', 'invite');

    // 种下团队授权 + 邀请码 + 已核销授权
    env.portal.addTeamGrant(chId, owner.username, owner.userId, 'team seed', Date.now());
    const invites = env.portal.createChannelInvites(chId, merchant.id, {
      count: 1,
      maxUses: 3,
      now: Date.now(),
    });
    const u1 = await env.createLoggedInUser('cascade_u1');
    env.portal.redeemChannelInvite(invites[0]!.code, u1.userId, null, env.repo, Date.now());

    expect(
      env.portal.listChannelAccess(chId).teamGrants.length,
    ).toBeGreaterThan(0);
    expect(
      env.portal.listChannelAccess(chId).invites.length,
    ).toBeGreaterThan(0);

    // 删渠前：u1 的已解锁列表包含该渠道
    const beforeAccess = await env.app.request('http://127.0.0.1/api/me/channel-access', {
      headers: { cookie: u1.cookie },
    });
    expect(beforeAccess.status).toBe(200);
    const beforeBody = (await beforeAccess.json()) as {
      channels: Array<{ channelId: string }>;
    };
    expect(beforeBody.channels.some((ch) => ch.channelId === chId)).toBe(true);

    // 商家删除自己的渠道
    const delRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chId}`,
      { method: 'DELETE', headers: authHeaders(owner.cookie) },
    );
    expect(delRes.status).toBe(200);

    // 三表级联清零
    const countOf = (table: string) =>
      (
        env.db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE channel_id = ?`)
          .get(chId) as { cnt: number }
      ).cnt;
    expect(countOf('channel_team_grants')).toBe(0);
    expect(countOf('channel_invites')).toBe(0);
    expect(countOf('channel_invite_grants')).toBe(0);

    // 访问视图与解锁列表同步失效
    const accessAfter = env.portal.listChannelAccess(chId);
    expect(accessAfter.teamGrants).toHaveLength(0);
    expect(accessAfter.invites).toHaveLength(0);

    const afterAccess = await env.app.request('http://127.0.0.1/api/me/channel-access', {
      headers: { cookie: u1.cookie },
    });
    const afterBody = (await afterAccess.json()) as {
      channels: Array<{ channelId: string }>;
    };
    expect(afterBody.channels.some((ch) => ch.channelId === chId)).toBe(false);

    // 已删除渠道的邀请码再兑换 -> 404（码已不存在）
    const redeemAfter = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(u1.cookie),
        body: JSON.stringify({ code: invites[0]!.code }),
      },
    );
    expect(redeemAfter.status).toBe(404);
  });
});
