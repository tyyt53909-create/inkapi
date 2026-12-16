import type { ChannelRecord } from '../db/repositories.js';
import { MAX_COMPOUND_CHAIN_MULTIPLIER } from './billing-chain.js';

export const MAX_BILLING_CHAIN_HOPS = 3;
export { MAX_COMPOUND_CHAIN_MULTIPLIER };

export interface ResaleChainMerchantInfo {
  id: string;
  ownerUserId: string;
  ownerWalletId: string | null;
  ownerAllowedGroups?: readonly string[];
  active: boolean;
  publicDepositEligible?: boolean;
}

export type ResaleChainAccessChecker = (
  channel: ChannelRecord,
  userId: string,
  walletMemberId: string | null,
) => boolean;

export type ResaleChainErrorCode =
  | 'upstream_not_found'
  | 'cycle_detected'
  | 'duplicate_merchant'
  | 'max_depth_exceeded'
  | 'compound_multiplier_exceeded'
  | 'resale_multiplier_too_low'
  | 'resale_not_allowed'
  | 'upstream_disabled'
  | 'upstream_quarantined'
  | 'merchant_inactive'
  | 'deposit_insufficient'
  | 'upstream_not_accessible'
  | 'upstream_group_not_allowed';

export type ResaleChainResult =
  | {
      ok: true;
      chain: ChannelRecord[]; // [entry, ..., root]
      root: ChannelRecord;
      depth: number;
      compoundMultiplier: number;
    }
  | {
      ok: false;
      code: ResaleChainErrorCode;
      message: string;
    };

/**
 * Pure graph resolver for 1..3-hop resale chains (`entry -> parent -> ... -> root`).
 * Shared by both mutation validators (M1) and runtime routing (M2/M3) so cycle, depth,
 * multiplier, active-status, deposit, group, and visibility checks stay 100% identical.
 */
export function resolveResaleChain(
  entryChannel: ChannelRecord,
  channelsById: ReadonlyMap<string, ChannelRecord>,
  accessChecker: ResaleChainAccessChecker,
  merchantLookup: (merchantId: string) => ResaleChainMerchantInfo | undefined,
  opts?: {
    skipEntryEnabledCheck?: boolean;
    skipEntryActiveCheck?: boolean;
  },
): ResaleChainResult {
  const entryMerchant = merchantLookup(entryChannel.ownerMerchantId);
  if (!opts?.skipEntryActiveCheck && !entryMerchant?.active) {
    return {
      ok: false,
      code: 'merchant_inactive',
      message: '当前渠道所属商家未处于活跃状态',
    };
  }
  if (!opts?.skipEntryEnabledCheck) {
    if (!entryChannel.enabled) {
      return {
        ok: false,
        code: 'upstream_disabled',
        message: '渠道已停用',
      };
    }
    if (entryChannel.healthStatus === 'quarantined') {
      return {
        ok: false,
        code: 'upstream_quarantined',
        message: '渠道已隔离',
      };
    }
  }

  const visitedChannelIds = new Set<string>([entryChannel.id]);
  const visitedMerchantIds = new Set<string>([entryChannel.ownerMerchantId]);
  const chain: ChannelRecord[] = [entryChannel];
  let current = entryChannel;
  let currentMerchant = entryMerchant;

  while (current.upstreamChannelId) {
    if (
      typeof current.merchantMultiplier !== 'number' ||
      !Number.isFinite(current.merchantMultiplier) ||
      current.merchantMultiplier < 1.0 ||
      current.merchantMultiplier > 100
    ) {
      return {
        ok: false,
        code: 'resale_multiplier_too_low',
        message: '转卖渠道的商家倍率必须在 1.0 ~ 100 之间（禁止低于成本倒挂）',
      };
    }

    const parent = channelsById.get(current.upstreamChannelId);
    if (!parent) {
      return {
        ok: false,
        code: 'upstream_not_found',
        message: '指定的上游渠道不存在',
      };
    }

    if (visitedChannelIds.has(parent.id)) {
      return {
        ok: false,
        code: 'cycle_detected',
        message: '检测到循环转卖链，已拒绝',
      };
    }

    if (!currentMerchant) {
      return {
        ok: false,
        code: 'merchant_inactive',
        message: '当前渠道所属商家不存在',
      };
    }

    if (parent.ownerMerchantId === currentMerchant.id) {
      return {
        ok: false,
        code: 'duplicate_merchant',
        message: '不能转卖自己名下的渠道，且同一商家不可在转卖链中重复出现',
      };
    }

    // Check caller visibility access FIRST so inaccessible channels never leak
    // allowResale, enabled, quarantined, merchant_inactive, or deposit status.
    const hasAccess =
      parent.visibility === 'public'
        ? true
        : parent.visibility === 'private'
          ? false
          : accessChecker(
              parent,
              currentMerchant.ownerUserId,
              currentMerchant.ownerWalletId,
            );
    if (!hasAccess) {
      return {
        ok: false,
        code: 'upstream_not_accessible',
        message: '指定的上游渠道不存在或无权访问',
      };
    }

    if (
      currentMerchant.ownerAllowedGroups &&
      currentMerchant.ownerAllowedGroups.length > 0
    ) {
      const allowedLower = new Set(
        currentMerchant.ownerAllowedGroups
          .map((g) => g.trim().toLowerCase())
          .filter(Boolean),
      );
      if (allowedLower.size > 0) {
        const parentGroup = (parent.channelGroup || 'default')
          .trim()
          .toLowerCase();
        if (!allowedLower.has(parentGroup)) {
          return {
            ok: false,
            code: 'upstream_group_not_allowed',
            message: '当前商家所属钱包分组权限未包含该上游渠道分组，不可转卖',
          };
        }
      }
    }

    if (visitedMerchantIds.has(parent.ownerMerchantId)) {
      return {
        ok: false,
        code: 'duplicate_merchant',
        message: '不能转卖自己名下的渠道，且同一商家不可在转卖链中重复出现',
      };
    }

    if (chain.length + 1 > MAX_BILLING_CHAIN_HOPS) {
      return {
        ok: false,
        code: 'max_depth_exceeded',
        message: `转卖链最多支持 ${MAX_BILLING_CHAIN_HOPS} 跳（二级转卖 -> 一级转卖 -> 原始供给）`,
      };
    }

    if (!parent.allowResale) {
      return {
        ok: false,
        code: 'resale_not_allowed',
        message: '上游渠道已关闭允许转卖开关',
      };
    }

    if (!parent.enabled) {
      return {
        ok: false,
        code: 'upstream_disabled',
        message: '上游渠道已停用',
      };
    }

    if (parent.healthStatus === 'quarantined') {
      return {
        ok: false,
        code: 'upstream_quarantined',
        message: '上游渠道当前处于隔离状态',
      };
    }

    const parentMerchant = merchantLookup(parent.ownerMerchantId);
    if (!parentMerchant?.active) {
      return {
        ok: false,
        code: 'merchant_inactive',
        message: '上游渠道所属商家已停用',
      };
    }

    if (
      parent.visibility === 'public' &&
      parentMerchant.publicDepositEligible === false
    ) {
      return {
        ok: false,
        code: 'deposit_insufficient',
        message: '上游公开渠道所属商家保证金不足',
      };
    }

    visitedChannelIds.add(parent.id);
    visitedMerchantIds.add(parent.ownerMerchantId);
    chain.push(parent);
    current = parent;
    currentMerchant = parentMerchant;
  }

  let compoundMultiplier = 1;
  for (const ch of chain) {
    compoundMultiplier *= ch.merchantMultiplier;
  }
  compoundMultiplier = Math.round(compoundMultiplier * 10_000) / 10_000;

  if (compoundMultiplier > MAX_COMPOUND_CHAIN_MULTIPLIER) {
    return {
      ok: false,
      code: 'compound_multiplier_exceeded',
      message: `转卖链复合倍率 (${compoundMultiplier}×) 超过平台上限 ${MAX_COMPOUND_CHAIN_MULTIPLIER}×，已拒绝`,
    };
  }

  const root = chain[chain.length - 1]!;
  const hasEnabledPublicHop = chain.some(
    (hop) => hop.visibility === 'public' && hop.enabled,
  );
  if (hasEnabledPublicHop) {
    const rootMerchant = merchantLookup(root.ownerMerchantId);
    if (rootMerchant?.publicDepositEligible === false) {
      return {
        ok: false,
        code: 'deposit_insufficient',
        message: '底层根渠道所属商家保证金不足，暂不可作为公开转卖链对外提供服务',
      };
    }
  }

  return {
    ok: true,
    chain,
    root,
    depth: chain.length,
    compoundMultiplier,
  };
}
