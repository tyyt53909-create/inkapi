import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveKeyScopedChannelEntries } from '../server/core/quota-billing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { activateUserSubscriptionFromOrder } from '../server/core/subscriptions/dual-track-billing.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const MASTER_SECRET = 'test-p2d-m1-slots-tier-gate-master-secret-32!!';
const tmpDirs: string[] = [];

async function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2d-m1-'));
  tmpDirs.push(dir);
  const db = new FlashDatabase(path.join(dir, 'flash.db'));
  const repo = new FlashRepository(db, MASTER_SECRET);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState();
  const now = Date.now();

  const stdCh = repo.createChannel({
    name: 'L4-Standard',
    providerPreset: 'vllm',
    baseUrl: 'http://127.0.0.1:18001/v1',
    apiKey: 'local',
    protocols: ['openai'],
    ownerMerchantId: PLATFORM_MERCHANT_ID,
    channelGroup: 'standard_pool',
    upstreamModel: 'qwen-35b-std',
    modelPatterns: ['qwen-35b-std'],
    enabled: true,
    visibility: 'public',
    allowPrivateTarget: true,
    speedTier: 'standard',
    maxActiveUsers: 4,
    activeUserIdleSec: 600,
    allowedPlanCodes: [],
    allowPaygAccess: true,
  });

  const ultraCh = repo.createChannel({
    name: 'PRO6000-Ultra',
    providerPreset: 'vllm',
    baseUrl: 'http://127.0.0.1:18002/v1',
    apiKey: 'local',
    protocols: ['openai'],
    ownerMerchantId: PLATFORM_MERCHANT_ID,
    channelGroup: 'ultra_fast_pool',
    upstreamModel: 'qwen-35b-ultra',
    modelPatterns: ['qwen-35b-ultra'],
    enabled: true,
    visibility: 'public',
    allowPrivateTarget: true,
    speedTier: 'ultra_fast',
    maxActiveUsers: 4,
    activeUserIdleSec: 600,
    allowedPlanCodes: ['plan_coding_pro', 'plan_coding_max'],
    allowPaygAccess: false,
  });

  // Lite subscriber
  const liteWallet = repo.createMember({
    name: 'lite-wallet',
    totalCostLimitCny: 0,
  });
  const liteUser = await identity.createUser({
    username: 'lite_user',
    password: 'Password123!',
    role: 'user',
    walletMemberId: liteWallet.id,
  });
  const liteKey = repo.createApiKey({
    name: 'lite-key',
    memberId: liteWallet.id,
    ownerUserId: liteUser.id,
  });
  activateUserSubscriptionFromOrder(db, {
    userId: liteUser.id,
    walletMemberId: liteWallet.id,
    planCode: 'plan_coding_lite',
    sourceOrderId: 'ord_lite_1',
    now,
  });

  // Pro subscriber
  const proWallet = repo.createMember({
    name: 'pro-wallet',
    totalCostLimitCny: 0,
  });
  const proUser = await identity.createUser({
    username: 'pro_user',
    password: 'Password123!',
    role: 'user',
    walletMemberId: proWallet.id,
  });
  const proKey = repo.createApiKey({
    name: 'pro-key',
    memberId: proWallet.id,
    ownerUserId: proUser.id,
  });
  activateUserSubscriptionFromOrder(db, {
    userId: proUser.id,
    walletMemberId: proWallet.id,
    planCode: 'plan_coding_pro',
    sourceOrderId: 'ord_pro_1',
    now,
  });

  return {
    db,
    repo,
    runtime,
    stdCh,
    ultraCh,
    liteWallet,
    liteUser,
    liteKey,
    proWallet,
    proUser,
    proKey,
    now,
  };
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

describe('P2D M1: Hard Plan Tier Gate & Single-Node Active User Slot Cap (4 users/GPU)', () => {
  it('hides Pro/Max Ultra Fast models from Lite subscribers in /v1/models and unlocks them via Pro plan or bypass scoped promo grant', async () => {
    const env = await createEnv();
    const settings = env.db.getSystemSettings();

    // 1. Lite subscriber CANNOT see qwen-35b-ultra
    const liteScope = resolveKeyScopedChannelEntries({
      db: env.db,
      repo: env.repo,
      runtime: env.runtime,
      apiKey: env.liteKey.record,
      member: env.liteWallet,
      settings,
      now: env.now,
    });
    expect(liteScope.exposedModels).toContain('qwen-35b-std');
    expect(liteScope.exposedModels).not.toContain('qwen-35b-ultra');
    expect(
      liteScope.eligibleEntries.some((e) => e.entryChannel.id === env.ultraCh.id),
    ).toBe(false);

    // 2. Pro subscriber CAN see qwen-35b-ultra
    const proScope = resolveKeyScopedChannelEntries({
      db: env.db,
      repo: env.repo,
      runtime: env.runtime,
      apiKey: env.proKey.record,
      member: env.proWallet,
      settings,
      now: env.now,
    });
    expect(proScope.exposedModels).toContain('qwen-35b-std');
    expect(proScope.exposedModels).toContain('qwen-35b-ultra');

    // 3. Granting Lite user a bypass scoped promo for ultra_fast_pool unlocks it temporarily
    env.db.raw
      .prepare(
        `INSERT INTO scoped_promo_grants (
          id, issuer_merchant_id, user_id, wallet_member_id, label, source_kind,
          total_micro_cny, used_micro_cny, allowed_models_json, allowed_channel_groups_json,
          bypass_plan_gate, expires_at, status, created_by_user_id, created_at, updated_at
        ) VALUES ('spg_test_1', 'mch_platform', ?, ?, 'Ultra 尝鲜金', 'plan_bonus',
          15000000, 0, '[]', '["ultra_fast_pool"]', 1, ?, 'active', NULL, ?, ?)`,
      )
      .run(
        env.liteUser.id,
        env.liteWallet.id,
        env.now + 7 * 24 * 60 * 60 * 1000,
        env.now,
        env.now,
      );

    const liteWithPromo = resolveKeyScopedChannelEntries({
      db: env.db,
      repo: env.repo,
      runtime: env.runtime,
      apiKey: env.liteKey.record,
      member: env.liteWallet,
      settings,
      now: env.now,
    });
    expect(liteWithPromo.exposedModels).toContain('qwen-35b-ultra');
    env.db.close();
  });

  it('enforces maxActiveUsers = 4 per GPU node, keeps bound users sticky, rejects 5th user for overflow, and frees slots after idle TTL', async () => {
    const env = await createEnv();
    const t0 = env.now;
    const slots = env.runtime.activeUserSlots;

    // Users 1..4 acquire slots on PRO6000-Ultra
    for (let i = 1; i <= 4; i++) {
      const res = slots.touchUserSlot({
        channelId: env.ultraCh.id,
        userKey: `user_${i}`,
        maxActiveUsers: 4,
        idleSec: 600,
        now: t0,
      });
      expect(res.allowed).toBe(true);
      expect(res.activeCount).toBe(i);
    }

    // Existing user_2 remains allowed (no self-eviction)
    const repeat = slots.canAcceptUser({
      channelId: env.ultraCh.id,
      userKey: 'user_2',
      maxActiveUsers: 4,
      idleSec: 600,
      now: t0 + 30_000,
    });
    expect(repeat.allowed).toBe(true);
    expect(repeat.alreadyBound).toBe(true);

    // 5th distinct user is blocked so router overflows to backup node / main pool
    const fifth = slots.canAcceptUser({
      channelId: env.ultraCh.id,
      userKey: 'user_5',
      maxActiveUsers: 4,
      idleSec: 600,
      now: t0 + 30_000,
    });
    expect(fifth.allowed).toBe(false);
    expect(fifth.activeCount).toBe(4);

    // After idleSec (600s) passes, expired slots clear and user_5 is accepted
    const afterIdle = slots.canAcceptUser({
      channelId: env.ultraCh.id,
      userKey: 'user_5',
      maxActiveUsers: 4,
      idleSec: 600,
      now: t0 + 601_000,
    });
    expect(afterIdle.allowed).toBe(true);
    expect(afterIdle.activeCount).toBe(0);
    env.db.close();
  });

  it('cascades routing across same-tier sibling GPU -> backup tier GPU -> 429 active_user_slots_full when all nodes are full', async () => {
    const env = await createEnv();
    const t0 = env.now;
    const slots = env.runtime.activeUserSlots;

    // Create 3 single-user (cap=1) nodes: GPU-A (tier 1), GPU-B (tier 1 sibling), GPU-Backup (tier 2)
    const gpuA = env.repo.createChannel({
      name: 'PRO6000-A',
      providerPreset: 'vllm',
      baseUrl: 'http://127.0.0.1:18101/v1',
      apiKey: 'local',
      protocols: ['openai'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      tier: 1,
      upstreamModel: 'qwen-cascade',
      modelPatterns: ['qwen-cascade'],
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      maxActiveUsers: 1,
      activeUserIdleSec: 600,
    });
    const gpuB = env.repo.createChannel({
      name: 'PRO6000-B',
      providerPreset: 'vllm',
      baseUrl: 'http://127.0.0.1:18102/v1',
      apiKey: 'local',
      protocols: ['openai'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      tier: 1,
      upstreamModel: 'qwen-cascade',
      modelPatterns: ['qwen-cascade'],
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      maxActiveUsers: 1,
      activeUserIdleSec: 600,
    });
    const gpuBackup = env.repo.createChannel({
      name: 'L4-Backup',
      providerPreset: 'vllm',
      baseUrl: 'http://127.0.0.1:18103/v1',
      apiKey: 'local',
      protocols: ['openai'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      tier: 2,
      upstreamModel: 'qwen-cascade',
      modelPatterns: ['qwen-cascade'],
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      maxActiveUsers: 1,
      activeUserIdleSec: 600,
    });

    const nodes = [gpuA, gpuB, gpuBackup];
    const pickForUser = (userKey: string) => {
      const avail = nodes
        .filter(
          (n) =>
            slots.canAcceptUser({
              channelId: n.id,
              userKey,
              maxActiveUsers: n.maxActiveUsers,
              idleSec: n.activeUserIdleSec,
              now: t0,
            }).allowed,
        )
        .sort((a, b) => a.tier - b.tier);
      const chosen = avail[0] ?? null;
      if (chosen) {
        slots.touchUserSlot({
          channelId: chosen.id,
          userKey,
          maxActiveUsers: chosen.maxActiveUsers,
          idleSec: chosen.activeUserIdleSec,
          now: t0,
        });
      }
      return chosen;
    };

    // User 1 -> Tier-1 PRO6000-A
    expect(pickForUser('u1')?.id).toBe(gpuA.id);
    // User 2 -> Tier-1 sibling PRO6000-B (same spec!)
    expect(pickForUser('u2')?.id).toBe(gpuB.id);
    // User 3 -> Tier-2 L4-Backup (fallback!)
    expect(pickForUser('u3')?.id).toBe(gpuBackup.id);
    // User 4 -> All 3 full -> null (triggers 429 active_user_slots_full!)
    expect(pickForUser('u4')).toBeNull();
    // User 1 repeating still hits PRO6000-A cleanly
    expect(pickForUser('u1')?.id).toBe(gpuA.id);
    env.db.close();
  });
});
