import {
  MAX_COMPOUND_CHAIN_MULTIPLIER,
  roundMicroCny,
} from '../../core/billing-chain.js';
import {
  MAX_BILLING_CHAIN_HOPS,
  resolveResaleChain,
  type ResaleChainMerchantInfo,
  type ResaleChainResult,
} from '../../core/resale-chain.js';
import { getBeijingDateKey, getBeijingDayStartMs } from '../../core/time.js';
import type { IdentityRepository } from '../identity-repo.js';
import type {
  BillingHopLogRecord,
  ChannelRecord,
  FlashRepository,
} from '../repositories.js';
import { toPlainArray, type FlashDatabase } from '../sqlite.js';
import type { ChannelAccessInvitesRepo } from './access-invites-repo.js';
import {
  normalizeZero,
  safeParseJson,
  type MerchantAnalyticsByChannelItem,
  type MerchantAnalyticsByModelItem,
  type MerchantAnalyticsTrendPoint,
  type MerchantLeaderboardItemView,
  type MerchantOverviewAnalytics,
  type ResaleCatalogItemView,
} from './types.js';

export class MerchantAnalyticsResaleRepo {
  constructor(
    private readonly db: FlashDatabase,
    private readonly identity: IdentityRepository,
    private readonly accessRepo: ChannelAccessInvitesRepo,
  ) {}

  public buildMerchantLookupFn(
    repo: FlashRepository,
  ): (merchantId: string) => ResaleChainMerchantInfo | undefined {
    return (merchantId: string) => {
      const m = repo.getMerchantLookupById(merchantId);
      if (!m) return undefined;
      const ownerWallet = m.ownerWalletId
        ? repo.getMemberById(m.ownerWalletId)
        : undefined;
      return {
        id: m.id,
        ownerUserId: m.ownerUserId,
        ownerWalletId: m.ownerWalletId,
        ownerAllowedGroups: ownerWallet ? ownerWallet.allowedGroups : [],
        active: repo.isMerchantActive(merchantId),
        publicDepositEligible: repo.isMerchantPublicDepositEligible(merchantId),
      };
    };
  }

  public resolveChannelChain(
    entryChannel: ChannelRecord,
    channelsById: ReadonlyMap<string, ChannelRecord>,
    repo: FlashRepository,
    opts?: {
      skipEntryEnabledCheck?: boolean;
      skipEntryActiveCheck?: boolean;
    },
  ): ResaleChainResult {
    return resolveResaleChain(
      entryChannel,
      channelsById,
      (parent, userId, walletId) =>
        this.accessRepo.hasChannelVisibilityAccessForResale(
          parent,
          userId,
          walletId,
        ),
      this.buildMerchantLookupFn(repo),
      opts,
    );
  }

  public validateChannelResaleMutation(params: {
    candidateChannel: ChannelRecord;
    repo: FlashRepository;
  }): ResaleChainResult {
    const { candidateChannel, repo } = params;
    const allChannels = repo.listChannels();
    const channelsById = new Map<string, ChannelRecord>(
      allChannels.map((ch) => [ch.id, ch]),
    );
    channelsById.set(candidateChannel.id, candidateChannel);

    const selfCheck = this.resolveChannelChain(
      candidateChannel,
      channelsById,
      repo,
      { skipEntryEnabledCheck: true },
    );
    if (!selfCheck.ok) {
      return selfCheck;
    }

    for (const other of allChannels) {
      if (other.id === candidateChannel.id || !other.upstreamChannelId) {
        continue;
      }
      const seenIds = new Set<string>([other.id]);
      const seenMerchants = new Set<string>([other.ownerMerchantId]);
      let cur: ChannelRecord | undefined = other;
      let passesThroughCandidate = false;
      let depth = 1;
      let compoundMult =
        typeof other.merchantMultiplier === 'number' &&
        Number.isFinite(other.merchantMultiplier)
          ? other.merchantMultiplier
          : 1;
      while (cur?.upstreamChannelId) {
        const next = channelsById.get(cur.upstreamChannelId);
        if (!next) break;
        if (next.id === candidateChannel.id) {
          passesThroughCandidate = true;
        }
        if (seenIds.has(next.id)) {
          if (passesThroughCandidate) {
            return {
              ok: false,
              code: 'cycle_detected',
              message: '修改渠道配置会导致下游转卖链成环，已拒绝',
            };
          }
          break;
        }
        if (seenMerchants.has(next.ownerMerchantId) && passesThroughCandidate) {
          return {
            ok: false,
            code: 'duplicate_merchant',
            message: '修改渠道配置会导致同一商家在下游转卖链中重复出现，已拒绝',
          };
        }
        depth += 1;
        if (depth > MAX_BILLING_CHAIN_HOPS && passesThroughCandidate) {
          return {
            ok: false,
            code: 'max_depth_exceeded',
            message: `修改渠道配置会导致下游转卖链超过最大 ${MAX_BILLING_CHAIN_HOPS} 跳限制，已拒绝`,
          };
        }
        compoundMult *=
          typeof next.merchantMultiplier === 'number' &&
          Number.isFinite(next.merchantMultiplier)
            ? next.merchantMultiplier
            : 1;
        const roundedMult = Math.round(compoundMult * 10_000) / 10_000;
        if (
          passesThroughCandidate &&
          roundedMult > MAX_COMPOUND_CHAIN_MULTIPLIER
        ) {
          return {
            ok: false,
            code: 'compound_multiplier_exceeded',
            message: `修改渠道配置会导致下游转卖链复合倍率 (${roundedMult}×) 超过平台上限 ${MAX_COMPOUND_CHAIN_MULTIPLIER}×，已拒绝`,
          };
        }
        seenIds.add(next.id);
        seenMerchants.add(next.ownerMerchantId);
        cur = next;
      }
    }

    return selfCheck;
  }

  public listResaleCatalogForMerchant(
    merchantId: string,
    repo: FlashRepository,
  ): ResaleCatalogItemView[] {
    const myMerchant = repo.getMerchantLookupById(merchantId);
    if (!myMerchant || !repo.isMerchantActive(merchantId)) {
      return [];
    }

    const myWallet = myMerchant.ownerWalletId
      ? repo.getMemberById(myMerchant.ownerWalletId)
      : undefined;
    const allowedGroupsLower =
      myWallet && myWallet.allowedGroups.length > 0
        ? new Set(
            myWallet.allowedGroups
              .map((g) => g.trim().toLowerCase())
              .filter(Boolean),
          )
        : null;

    const allChannels = repo.listChannels();
    const channelsById = new Map<string, ChannelRecord>(
      allChannels.map((ch) => [ch.id, ch]),
    );
    const items: ResaleCatalogItemView[] = [];

    for (const ch of allChannels) {
      if (ch.ownerMerchantId === merchantId) continue;
      if (!ch.allowResale) continue;
      if (!ch.enabled || ch.healthStatus === 'quarantined') continue;
      if (!repo.isMerchantActive(ch.ownerMerchantId)) continue;
      if (
        allowedGroupsLower &&
        allowedGroupsLower.size > 0 &&
        !allowedGroupsLower.has(
          (ch.channelGroup || 'default').trim().toLowerCase(),
        )
      ) {
        continue;
      }
      if (
        ch.visibility === 'public' &&
        !repo.isMerchantPublicDepositEligible(ch.ownerMerchantId)
      ) {
        continue;
      }

      if (
        !this.accessRepo.hasChannelVisibilityAccessForResale(
          ch,
          myMerchant.ownerUserId,
          myMerchant.ownerWalletId,
        )
      ) {
        continue;
      }

      const chainRes = this.resolveChannelChain(ch, channelsById, repo);
      if (!chainRes.ok) continue;
      if (chainRes.depth >= MAX_BILLING_CHAIN_HOPS) continue;
      if (chainRes.chain.some((hop) => hop.ownerMerchantId === merchantId)) {
        continue;
      }

      const upstreamMerchant = repo.getMerchantLookupById(ch.ownerMerchantId);
      const root = chainRes.root;

      items.push({
        channelId: ch.id,
        channelName: ch.name,
        merchantId: ch.ownerMerchantId,
        merchantName: upstreamMerchant?.name ?? '',
        sourceType: root.sourceType,
        protocols: [...root.protocols],
        upstreamModel: ch.upstreamModel || root.upstreamModel,
        modelPatterns:
          ch.modelPatterns.length > 0
            ? [...ch.modelPatterns]
            : [...root.modelPatterns],
        currentHopDepth: chainRes.depth,
        compoundUpstreamMultiplier: chainRes.compoundMultiplier,
        reputationScore: root.reputationScore,
        verificationStatus: root.verificationStatus,
        visibility: ch.visibility,
      });
    }

    items.sort((a, b) => {
      if (b.reputationScore !== a.reputationScore) {
        return b.reputationScore - a.reputationScore;
      }
      return a.compoundUpstreamMultiplier - b.compoundUpstreamMultiplier;
    });

    return items;
  }

  public getMerchantOverviewAnalytics(
    merchantId: string,
    days: 7 | 30 = 7,
    now = Date.now(),
  ): MerchantOverviewAnalytics {
    const safeDays = days === 30 ? 30 : 7;
    const todayStart = getBeijingDayStartMs(now);
    const sinceMs = todayStart - (safeDays - 1) * 24 * 60 * 60 * 1000;

    const dateKeys: string[] = [];
    const trendMap = new Map<
      string,
      { reqKeys: Set<string>; netCny: number; commCny: number }
    >();
    for (let i = safeDays - 1; i >= 0; i -= 1) {
      const key = getBeijingDateKey(todayStart - i * 24 * 60 * 60 * 1000);
      dateKeys.push(key);
      trendMap.set(key, { reqKeys: new Set(), netCny: 0, commCny: 0 });
    }

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
            l.created_at,
            l.request_id,
            l.kind,
            l.amount_cny,
            l.hop,
            rl.channel_id,
            rl.served_channel_id,
            rl.request_model,
            rl.billing_hops_json,
            rl.input_tokens,
            rl.output_tokens
           FROM ledger_entries l
           LEFT JOIN request_logs rl ON rl.id = l.request_id
           WHERE l.merchant_id = ?
             AND l.kind IN ('merchant_earning', 'complaint_reversal', 'platform_commission', 'complaint_commission_reversal')
             AND l.created_at >= ?`,
        )
        .all(merchantId, sinceMs) as Array<{
        created_at: number;
        request_id: string | null;
        kind: string;
        amount_cny: number;
        hop: number;
        channel_id: string | null;
        served_channel_id: string | null;
        request_model: string | null;
        billing_hops_json: string | null;
        input_tokens: number | null;
        output_tokens: number | null;
      }>,
    );

    const channelRows = toPlainArray(
      this.db.raw
        .prepare('SELECT id, name, upstream_channel_id FROM channels')
        .all() as Array<{
        id: string;
        name: string;
        upstream_channel_id: string | null;
      }>,
    );
    const channelMetaById = new Map(
      channelRows.map((c) => [
        String(c.id),
        {
          name: String(c.name),
          isResale: Boolean(c.upstream_channel_id),
        },
      ]),
    );

    const totalReqKeys = new Set<string>();
    let totalTokens = 0;
    let totalNetCny = 0;
    let totalCommissionCny = 0;

    const byChannelMap = new Map<
      string,
      { reqKeys: Set<string>; tokens: number; netCny: number; commCny: number }
    >();
    const byModelMap = new Map<
      string,
      { reqKeys: Set<string>; tokens: number; netCny: number }
    >();

    for (const r of rows) {
      const amount = Number(r.amount_cny ?? 0);
      const hop = Number(r.hop ?? 0);
      const reqKey = r.request_id
        ? `${r.request_id}:${hop}`
        : `ts:${r.created_at}:${hop}`;
      const reqTokens =
        Math.max(0, Number(r.input_tokens ?? 0)) +
        Math.max(0, Number(r.output_tokens ?? 0));
      const isReversal =
        r.kind === 'complaint_reversal' ||
        r.kind === 'complaint_commission_reversal';
      const isEarning =
        r.kind === 'merchant_earning' || r.kind === 'complaint_reversal';
      const isCommission =
        r.kind === 'platform_commission' ||
        r.kind === 'complaint_commission_reversal';

      if (!isReversal && !totalReqKeys.has(reqKey)) {
        totalReqKeys.add(reqKey);
        totalTokens += reqTokens;
      }
      if (isEarning) totalNetCny += amount;
      if (isCommission) totalCommissionCny += amount;

      const dateKey = getBeijingDateKey(Number(r.created_at));
      const dayBucket = trendMap.get(dateKey);
      if (dayBucket) {
        if (!isReversal) {
          dayBucket.reqKeys.add(reqKey);
        }
        if (isEarning) dayBucket.netCny += amount;
        if (isCommission) dayBucket.commCny += amount;
      }

      const hopsArr = safeParseJson<BillingHopLogRecord[]>(
        r.billing_hops_json,
        [],
      );
      const hopMeta = hopsArr[hop];
      const attributedChannelId =
        hopMeta?.channelId ||
        (hop === 0 ? r.channel_id : r.served_channel_id ?? r.channel_id) ||
        'unknown';

      let chBucket = byChannelMap.get(attributedChannelId);
      if (!chBucket) {
        chBucket = { reqKeys: new Set(), tokens: 0, netCny: 0, commCny: 0 };
        byChannelMap.set(attributedChannelId, chBucket);
      }
      if (!isReversal && !chBucket.reqKeys.has(reqKey)) {
        chBucket.reqKeys.add(reqKey);
        chBucket.tokens += reqTokens;
      }
      if (isEarning) chBucket.netCny += amount;
      if (isCommission) chBucket.commCny += amount;

      const modelName = r.request_model?.trim() || 'unknown';
      let modelBucket = byModelMap.get(modelName);
      if (!modelBucket) {
        modelBucket = { reqKeys: new Set(), tokens: 0, netCny: 0 };
        byModelMap.set(modelName, modelBucket);
      }
      if (!isReversal && !modelBucket.reqKeys.has(reqKey)) {
        modelBucket.reqKeys.add(reqKey);
        modelBucket.tokens += reqTokens;
      }
      if (isEarning) modelBucket.netCny += amount;
    }

    const trend: MerchantAnalyticsTrendPoint[] = dateKeys.map((date) => {
      const b = trendMap.get(date)!;
      const net = normalizeZero(roundMicroCny(b.netCny));
      const gross = normalizeZero(roundMicroCny(b.netCny + b.commCny));
      return {
        date,
        requests: b.reqKeys.size,
        netEarningCny: net,
        grossCny: gross,
      };
    });

    const byChannel: MerchantAnalyticsByChannelItem[] = Array.from(
      byChannelMap.entries(),
    )
      .map(([channelId, b]) => {
        const meta = channelMetaById.get(channelId);
        return {
          channelId,
          channelName:
            meta?.name ?? (channelId === 'unknown' ? '已删除渠道' : channelId),
          isResale: meta?.isResale ?? false,
          requests: b.reqKeys.size,
          tokens: b.tokens,
          grossCny: normalizeZero(roundMicroCny(b.netCny + b.commCny)),
          netEarningCny: normalizeZero(roundMicroCny(b.netCny)),
          platformCommissionCny: normalizeZero(roundMicroCny(b.commCny)),
        };
      })
      .sort(
        (a, b) => b.netEarningCny - a.netEarningCny || b.requests - a.requests,
      );

    const byModel: MerchantAnalyticsByModelItem[] = Array.from(
      byModelMap.entries(),
    )
      .map(([model, b]) => ({
        model,
        requests: b.reqKeys.size,
        tokens: b.tokens,
        netEarningCny: normalizeZero(roundMicroCny(b.netCny)),
      }))
      .sort(
        (a, b) => b.netEarningCny - a.netEarningCny || b.requests - a.requests,
      );

    return {
      days: safeDays,
      totalRequests: totalReqKeys.size,
      totalTokens,
      grossCny: normalizeZero(roundMicroCny(totalNetCny + totalCommissionCny)),
      netEarningCny: normalizeZero(roundMicroCny(totalNetCny)),
      platformCommissionCny: normalizeZero(roundMicroCny(totalCommissionCny)),
      trend,
      byChannel,
      byModel,
    };
  }

  public getMerchantsLeaderboard(
    days: 7 | 30 = 7,
    now = Date.now(),
  ): MerchantLeaderboardItemView[] {
    const safeDays = days === 30 ? 30 : 7;
    const todayStart = getBeijingDayStartMs(now);
    const sinceMs = todayStart - (safeDays - 1) * 24 * 60 * 60 * 1000;

    const merchants = this.identity.listMerchants();
    const users = this.identity.listUsers();
    const usernameById = new Map(users.map((u) => [u.id, u.username]));

    const channelCountRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
            owner_merchant_id,
            SUM(CASE WHEN enabled = 1 AND health_status != 'quarantined' THEN 1 ELSE 0 END) AS active_cnt,
            SUM(CASE WHEN upstream_channel_id IS NOT NULL THEN 1 ELSE 0 END) AS resale_cnt
           FROM channels
           GROUP BY owner_merchant_id`,
        )
        .all() as Array<{
        owner_merchant_id: string;
        active_cnt: number;
        resale_cnt: number;
      }>,
    );
    const channelCountsByMerchant = new Map(
      channelCountRows.map((r) => [
        String(r.owner_merchant_id),
        {
          active: Number(r.active_cnt ?? 0),
          resale: Number(r.resale_cnt ?? 0),
        },
      ]),
    );

    const ledgerRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT l.merchant_id, l.request_id, l.hop, l.kind, l.amount_cny,
                  rl.input_tokens, rl.output_tokens
           FROM ledger_entries l
           LEFT JOIN request_logs rl ON rl.id = l.request_id
           WHERE l.merchant_id IS NOT NULL
             AND l.kind IN ('merchant_earning', 'complaint_reversal', 'platform_commission', 'complaint_commission_reversal')
             AND l.created_at >= ?`,
        )
        .all(sinceMs) as Array<{
        merchant_id: string;
        request_id: string | null;
        hop: number;
        kind: string;
        amount_cny: number;
        input_tokens: number | null;
        output_tokens: number | null;
      }>,
    );

    const aggByMerchant = new Map<
      string,
      { reqKeys: Set<string>; tokens: number; netCny: number; commCny: number }
    >();
    for (const r of ledgerRows) {
      const mId = String(r.merchant_id);
      let bucket = aggByMerchant.get(mId);
      if (!bucket) {
        bucket = { reqKeys: new Set(), tokens: 0, netCny: 0, commCny: 0 };
        aggByMerchant.set(mId, bucket);
      }
      const isReversal =
        r.kind === 'complaint_reversal' ||
        r.kind === 'complaint_commission_reversal';
      const reqKey = r.request_id
        ? `${r.request_id}:${Number(r.hop ?? 0)}`
        : `anon:${bucket.reqKeys.size}`;
      const reqTokens =
        Math.max(0, Number(r.input_tokens ?? 0)) +
        Math.max(0, Number(r.output_tokens ?? 0));
      if (!isReversal && !bucket.reqKeys.has(reqKey)) {
        bucket.reqKeys.add(reqKey);
        bucket.tokens += reqTokens;
      }
      const amt = Number(r.amount_cny ?? 0);
      if (r.kind === 'merchant_earning' || r.kind === 'complaint_reversal') {
        bucket.netCny += amt;
      }
      if (
        r.kind === 'platform_commission' ||
        r.kind === 'complaint_commission_reversal'
      ) {
        bucket.commCny += amt;
      }
    }

    const items: MerchantLeaderboardItemView[] = merchants.map((m) => {
      const counts = channelCountsByMerchant.get(m.id) ?? {
        active: 0,
        resale: 0,
      };
      const agg = aggByMerchant.get(m.id);
      const netEarningCny = normalizeZero(roundMicroCny(agg?.netCny ?? 0));
      const platformCommissionCny = normalizeZero(
        roundMicroCny(agg?.commCny ?? 0),
      );
      return {
        merchantId: m.id,
        merchantName: m.name,
        ownerUsername: usernameById.get(m.ownerUserId) ?? '',
        status: m.status,
        reputationScore: m.reputationScore,
        commissionRate: m.commissionRate,
        depositBalanceCny: normalizeZero(roundMicroCny(m.depositBalanceCny)),
        activeChannelCount: counts.active,
        resaleChannelCount: counts.resale,
        requests: agg?.reqKeys.size ?? 0,
        tokens: agg?.tokens ?? 0,
        netEarningCny,
        pendingEarningCny: normalizeZero(roundMicroCny(m.pendingEarningCny)),
        platformCommissionCny,
      };
    });

    items.sort((a, b) => {
      if (b.netEarningCny !== a.netEarningCny) {
        return b.netEarningCny - a.netEarningCny;
      }
      if (b.requests !== a.requests) {
        return b.requests - a.requests;
      }
      return b.reputationScore - a.reputationScore;
    });

    return items;
  }
}
