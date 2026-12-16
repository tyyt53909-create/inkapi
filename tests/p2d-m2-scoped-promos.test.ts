import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { activateUserSubscriptionFromOrder } from '../server/core/subscriptions/dual-track-billing.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { ScopedPromoRepository } from '../server/db/scoped-promo-repo.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const MASTER_SECRET = 'test-p2d-m2-scoped-promos-master-secret-32chars!!';
const tmpDirs: string[] = [];

async function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2d-m2-'));
  tmpDirs.push(dir);
  const db = new FlashDatabase(path.join(dir, 'flash.db'));
  const repo = new FlashRepository(db, MASTER_SECRET);
  const identity = new IdentityRepository(db);
  const promoRepo = new ScopedPromoRepository(db);
  const now = Date.now();

  const w1 = repo.createMember({ name: 'w1', totalCostLimitCny: 0 });
  const u1 = await identity.createUser({
    username: 'lite_u1',
    password: 'Password123!',
    role: 'user',
    walletMemberId: w1.id,
  });
  activateUserSubscriptionFromOrder(db, {
    userId: u1.id,
    walletMemberId: w1.id,
    planCode: 'plan_coding_lite',
    sourceOrderId: 'ord_l1',
    now,
  });

  const w2 = repo.createMember({ name: 'w2', totalCostLimitCny: 0 });
  const u2 = await identity.createUser({
    username: 'pro_u2',
    password: 'Password123!',
    role: 'user',
    walletMemberId: w2.id,
  });
  activateUserSubscriptionFromOrder(db, {
    userId: u2.id,
    walletMemberId: w2.id,
    planCode: 'plan_coding_pro',
    sourceOrderId: 'ord_p2',
    now,
  });

  return { db, promoRepo, w1, u1, w2, u2, now };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('P2D M2: Scoped Model / Clearance Promo Grants', () => {
  it('enforces issuer isolation, model/group matching, earliest-expiry priority, exhaustion & revocation', async () => {
    const env = await createEnv();
    const { promoRepo, u1, w1, now } = env;

    // 1. Issue two grants: one expiring in 3 days (¥5), one in 30 days (¥15)
    const gShort = promoRepo.createGrant({
      userId: u1.id,
      walletMemberId: w1.id,
      label: '月底清仓 3 天福利',
      sourceKind: 'clearance_airdrop',
      totalMicroCny: 5_000_000,
      allowedModels: ['*qwen*'],
      allowedChannelGroups: ['ultra_fast_pool'],
      bypassPlanGate: true,
      expiresAt: now + 3 * 86_400_000,
      now,
    });
    const gLong = promoRepo.createGrant({
      userId: u1.id,
      walletMemberId: w1.id,
      label: '入门卡附赠 1500 积分尝鲜金',
      sourceKind: 'plan_bonus',
      totalMicroCny: 15_000_000,
      allowedModels: ['*qwen*'],
      allowedChannelGroups: ['ultra_fast_pool'],
      bypassPlanGate: true,
      expiresAt: now + 30 * 86_400_000,
      now,
    });

    // 2. Third-party merchant channel MUST NOT consume platform-issued grant!
    const thirdParty = promoRepo.consumeMatchingGrantInTransaction({
      userId: u1.id,
      walletMemberId: w1.id,
      channelMerchantId: 'mch_third_party_999',
      channelGroup: 'ultra_fast_pool',
      model: 'qwen-35b-ultra',
      amountMicroCny: 2_000_000,
      now,
    });
    expect(thirdParty.consumedMicroCny).toBe(0);

    // 3. Non-matching model MUST NOT consume grant
    const wrongModel = promoRepo.consumeMatchingGrantInTransaction({
      userId: u1.id,
      walletMemberId: w1.id,
      channelMerchantId: PLATFORM_MERCHANT_ID,
      channelGroup: 'ultra_fast_pool',
      model: 'claude-sonnet-4',
      amountMicroCny: 2_000_000,
      now,
    });
    expect(wrongModel.consumedMicroCny).toBe(0);

    // 4. Matching platform channel consumes earliest-expiring grant FIRST (gShort)
    const c1 = promoRepo.consumeMatchingGrantInTransaction({
      userId: u1.id,
      walletMemberId: w1.id,
      channelMerchantId: PLATFORM_MERCHANT_ID,
      channelGroup: 'ultra_fast_pool',
      model: 'qwen-35b-ultra',
      amountMicroCny: 5_000_000,
      now,
    });
    expect(c1.consumedMicroCny).toBe(5_000_000);
    expect(c1.grantId).toBe(gShort.id);
    expect(promoRepo.getById(gShort.id, now)!.status).toBe('exhausted');

    // 5. Next matching spend falls through to gLong
    const c2 = promoRepo.consumeMatchingGrantInTransaction({
      userId: u1.id,
      walletMemberId: w1.id,
      channelMerchantId: PLATFORM_MERCHANT_ID,
      channelGroup: 'ultra_fast_pool',
      model: 'qwen-35b-ultra',
      amountMicroCny: 3_000_000,
      now,
    });
    expect(c2.grantId).toBe(gLong.id);
    expect(promoRepo.getById(gLong.id, now)!.remainingMicroCny).toBe(12_000_000);

    // 6. Revoke gLong -> no further consumption
    expect(promoRepo.revokeGrant(gLong.id, now)).toBe(true);
    const afterRevoke = promoRepo.consumeMatchingGrantInTransaction({
      userId: u1.id,
      walletMemberId: w1.id,
      channelMerchantId: PLATFORM_MERCHANT_ID,
      channelGroup: 'ultra_fast_pool',
      model: 'qwen-35b-ultra',
      amountMicroCny: 1_000_000,
      now,
    });
    expect(afterRevoke.consumedMicroCny).toBe(0);
    env.db.close();
  });

  it('supports one-click clearance airdrop targeting specific plan subscribers', async () => {
    const env = await createEnv();
    const res = env.promoRepo.airdropToActiveSubscribers({
      planCodes: ['plan_coding_lite'],
      label: '12 月底 OpenCode Go 剩余额度清仓福利',
      totalMicroCny: 10_000_000,
      allowedModels: ['*flash*'],
      bypassPlanGate: true,
      expiresAt: env.now + 5 * 86_400_000,
      now: env.now,
    });
    expect(res.grantedCount).toBe(1);
    expect(env.promoRepo.listForUser(env.u1.id, env.w1.id, env.now)).toHaveLength(1);
    expect(env.promoRepo.listForUser(env.u2.id, env.w2.id, env.now)).toHaveLength(0);
    env.db.close();
  });
});
