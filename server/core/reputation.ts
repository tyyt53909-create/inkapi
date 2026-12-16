import type {
  ChannelSourceType,
  ChannelVerificationStatus,
  FlashRepository,
} from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';

function toPlainArray<T>(rows: T[]): T[] {
  return rows.map((row) => ({ ...(row as Record<string, unknown>) }) as T);
}

const HALF_LIFE_14D_MS = 14 * 24 * 60 * 60 * 1000;
const HALF_LIFE_30D_MS = 30 * 24 * 60 * 60 * 1000;
const WINDOW_30D_MS = 30 * 24 * 60 * 60 * 1000;
const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
const PRIOR_REPUTATION = 80.0;
const MARKET_REPUTATION_CACHE_TTL_MS = 5_000;

interface MarketReputationCacheEntry {
  cachedAt: number;
  version: number;
  items: PublicMarketReputationItem[];
}

const marketReputationCache = new WeakMap<
  FlashDatabase,
  MarketReputationCacheEntry
>();
const marketReputationInvalidationVersion = new WeakMap<
  FlashDatabase,
  number
>();
const marketReputationListenerAttached = new WeakSet<FlashDatabase>();

export function invalidateReputationCache(db: FlashDatabase): void {
  const nextVersion = (marketReputationInvalidationVersion.get(db) ?? 0) + 1;
  marketReputationInvalidationVersion.set(db, nextVersion);
  marketReputationCache.delete(db);
}

function ensureReputationCacheSubscription(db: FlashDatabase): void {
  if (marketReputationListenerAttached.has(db)) return;
  marketReputationListenerAttached.add(db);
  if (typeof db.onInvalidateCache === 'function') {
    db.onInvalidateCache(() => {
      invalidateReputationCache(db);
    });
  }
}

export interface ChannelReputationBreakdown {
  channelId: string;
  merchantId: string;
  score: number;
  stabilityScore: number;
  probeScore: number;
  complaintScore: number;
  latencyScore: number;
  violationPenalty: number;
  routeFactor: number;
}

export interface PublicMarketChannelCard {
  isResale: boolean;
  sourceType: ChannelSourceType;
  reputationScore: number;
  verificationStatus: ChannelVerificationStatus;
}

export interface PublicMarketReputationItem {
  merchantId: string;
  merchantName: string;
  reputationScore: number;
  routeFactor: number;
  activeChannelCount: number;
  verifiedChannelCount: number;
  isResale: boolean;
  resaleChannelCount: number;
  channels: PublicMarketChannelCard[];
  sourceTypes: ChannelSourceType[];
  probePassRate7d: number | null;
  probeCount7d: number;
  avgTtftMs7d: number | null;
  upheldComplaintCount30d: number;
  depositProtected: boolean;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function decayWeight(ageMs: number, halfLifeMs: number): number {
  if (ageMs <= 0) return 1;
  return Math.pow(2, -ageMs / halfLifeMs);
}

/**
 * Converts reputation score (0..100) into a routing weight multiplier:
 * - score < 60 -> 0 (excluded from default public matching pool)
 * - score = 80 -> 1.00x (baseline)
 * - score = 95 -> 1.41x
 * - score = 100 -> 1.56x
 */
export function computeReputationRouteFactor(score: number): number {
  if (!Number.isFinite(score)) return 1;
  if (score < 60) return 0;
  const clamped = clamp(score, 60, 100);
  return Math.round(((clamped / 80) ** 2) * 100) / 100;
}

export function computeChannelReputation(
  db: FlashDatabase,
  channelId: string,
  now = Date.now(),
): ChannelReputationBreakdown | null {
  const chRow = db.raw
    .prepare(
      'SELECT id, owner_merchant_id, verification_status, upstream_model FROM channels WHERE id = ?',
    )
    .get(channelId) as
    | {
        id: string;
        owner_merchant_id: string;
        verification_status: string;
        upstream_model: string;
      }
    | undefined;
  if (!chRow) return null;

  const merchantId = String(chRow.owner_merchant_id || 'mch_platform');
  const verifStatus = String(
    chRow.verification_status || 'unverified',
  ) as ChannelVerificationStatus;
  const since30d = now - WINDOW_30D_MS;
  const since7d = now - WINDOW_7D_MS;

  // 1. Stability (35%): exclude client 400 and 499 aborts, Bayesian prior K0=20 @ 98%
  const logRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT created_at, outcome, status_code
         FROM request_logs
         WHERE COALESCE(served_channel_id, channel_id) = ?
           AND created_at >= ?
           AND status_code NOT IN (400, 499)
         ORDER BY created_at DESC
         LIMIT 2000`,
      )
      .all(channelId, since30d) as Array<{
      created_at: number;
      outcome: string;
      status_code: number;
    }>,
  );
  let weightedOk = 20 * 0.98;
  let weightedTotal = 20;
  for (const r of logRows) {
    const w = decayWeight(now - Number(r.created_at), HALF_LIFE_14D_MS);
    const isOk =
      r.outcome === 'success' || r.outcome === 'failover_success' ? 1 : 0;
    weightedOk += w * isOk;
    weightedTotal += w;
  }
  const rOk = weightedOk / weightedTotal;
  const stabilityScore = clamp(((rOk - 0.85) / 0.15) * 100, 0, 100);

  // 2. Probe score (35%): last 15 non-network-error probes, prior 3 * 80; failed -> 0
  let probeScore = PRIOR_REPUTATION;
  if (verifStatus === 'failed') {
    probeScore = 0;
  } else {
    const probeRows = toPlainArray(
      db.raw
        .prepare(
          `SELECT created_at, score
           FROM verification_probes
           WHERE channel_id = ?
             AND verdict != 'network_error'
           ORDER BY created_at DESC
           LIMIT 15`,
        )
        .all(channelId) as Array<{ created_at: number; score: number }>,
    );
    let wScoreSum = 3 * PRIOR_REPUTATION;
    let wSum = 3;
    for (const p of probeRows) {
      const w = decayWeight(now - Number(p.created_at), HALF_LIFE_14D_MS);
      wScoreSum += w * clamp(Number(p.score ?? 80), 0, 100);
      wSum += w;
    }
    probeScore = clamp(wScoreSum / wSum, 0, 100);
  }

  // 3. Upheld complaints (20%): ONLY upheld complaints count; dedup per user per hour
  const compRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT created_at, complainant_user_id
         FROM complaints
         WHERE channel_id = ?
           AND status IN ('upheld_refund_1x', 'upheld_fraud_4x')
           AND created_at >= ?`,
      )
      .all(channelId, since30d) as Array<{
      created_at: number;
      complainant_user_id: string;
    }>,
  );
  const dedupBuckets = new Set<string>();
  let weightedUpheld = 0;
  for (const c of compRows) {
    const hourBucket = Math.floor(Number(c.created_at) / 3_600_000);
    const key = `${c.complainant_user_id}:${hourBucket}`;
    if (dedupBuckets.has(key)) continue;
    dedupBuckets.add(key);
    weightedUpheld += decayWeight(now - Number(c.created_at), HALF_LIFE_14D_MS);
  }
  const effectiveDenom = Math.max(50, weightedTotal - 20);
  const rComp = weightedUpheld / effectiveDenom;
  const complaintScore = clamp(100 - rComp * 5000, 0, 100);

  // 4. Relative latency (10%): compare 7d avg TTFT against same request_model peers
  let latencyScore = PRIOR_REPUTATION;
  const chLatencyRow = db.raw
    .prepare(
      `SELECT request_model, AVG(ttft_ms) AS avg_ttft, COUNT(*) AS cnt
       FROM request_logs
       WHERE COALESCE(served_channel_id, channel_id) = ?
         AND created_at >= ?
         AND ttft_ms IS NOT NULL
         AND outcome IN ('success', 'failover_success')
       GROUP BY request_model
       ORDER BY cnt DESC
       LIMIT 1`,
    )
    .get(channelId, since7d) as
    | { request_model: string; avg_ttft: number; cnt: number }
    | undefined;

  if (chLatencyRow && Number(chLatencyRow.cnt) >= 3) {
    const peerRows = toPlainArray(
      db.raw
        .prepare(
          `SELECT COALESCE(served_channel_id, channel_id) AS channel_id, AVG(ttft_ms) AS avg_ttft
           FROM request_logs
           WHERE request_model = ?
             AND COALESCE(served_channel_id, channel_id) IS NOT NULL
             AND created_at >= ?
             AND ttft_ms IS NOT NULL
             AND outcome IN ('success', 'failover_success')
           GROUP BY COALESCE(served_channel_id, channel_id)
           HAVING COUNT(*) >= 3`,
        )
        .all(chLatencyRow.request_model, since7d) as Array<{
        channel_id: string;
        avg_ttft: number;
      }>,
    );
    if (peerRows.length >= 2) {
      const sorted = peerRows
        .map((r) => Number(r.avg_ttft))
        .sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)]!;
      const myAvg = Number(chLatencyRow.avg_ttft);
      const ratio = myAvg / Math.max(1, median);
      if (ratio <= 0.75) latencyScore = 98;
      else if (ratio <= 1.0) latencyScore = 90;
      else if (ratio <= 1.5) latencyScore = 80;
      else if (ratio <= 2.5) latencyScore = 60;
      else latencyScore = 40;
    }
  }

  // 5. Violation penalties (30d half-life decay) on this channel AND merchant-wide history
  // Inheriting merchant-wide decayed penalties prevents a bad merchant from washing reputation
  // by deleting an old channel and spinning up a brand new channel.
  const violRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT channel_id, created_at, penalty_points
         FROM reputation_events
         WHERE merchant_id = ?
           AND created_at >= ?`,
      )
      .all(merchantId, now - 90 * 24 * 60 * 60 * 1000) as Array<{
      channel_id: string | null;
      created_at: number;
      penalty_points: number;
    }>,
  );
  let channelPenalty = 0;
  let merchantTotalPenalty = 0;
  for (const v of violRows) {
    const w = decayWeight(now - Number(v.created_at), HALF_LIFE_30D_MS);
    const pts = Number(v.penalty_points ?? 0) * w;
    merchantTotalPenalty += pts;
    if (v.channel_id === channelId || v.channel_id === null) {
      channelPenalty += pts;
    }
  }
  // Apply at least the merchant-level decayed violation penalty (capped at 100) so new channels
  // under a penalized merchant cannot jump back above the 60-point public pool cutoff.
  const violationPenalty = Math.min(
    100,
    Math.max(channelPenalty, merchantTotalPenalty),
  );

  const rawScore =
    0.35 * stabilityScore +
    0.35 * probeScore +
    0.2 * complaintScore +
    0.1 * latencyScore -
    violationPenalty;
  const score = round1(clamp(rawScore, 0, 100));

  return {
    channelId,
    merchantId,
    score,
    stabilityScore: round1(stabilityScore),
    probeScore: round1(probeScore),
    complaintScore: round1(complaintScore),
    latencyScore: round1(latencyScore),
    violationPenalty: round1(violationPenalty),
    routeFactor: computeReputationRouteFactor(score),
  };
}

export function recalculateChannelAndMerchantReputation(
  db: FlashDatabase,
  repo: FlashRepository | undefined,
  channelId: string,
  now = Date.now(),
): { channelScore: number; merchantScore: number } | null {
  const breakdown = computeChannelReputation(db, channelId, now);
  if (!breakdown) return null;

  db.raw
    .prepare(
      'UPDATE channels SET reputation_score = ?, updated_at = ? WHERE id = ?',
    )
    .run(breakdown.score, now, channelId);

  // Auto-disable severely degraded channels (< 40)
  if (breakdown.score < 40) {
    db.raw
      .prepare('UPDATE channels SET enabled = 0, updated_at = ? WHERE id = ?')
      .run(now, channelId);
  }

  const merchantScore = recalculateMerchantReputation(
    db,
    breakdown.merchantId,
    now,
  );

  db.invalidateMerchantCache();
  invalidateReputationCache(db);
  repo?.invalidateCaches();

  return {
    channelScore: breakdown.score,
    merchantScore,
  };
}

export function recalculateMerchantReputation(
  db: FlashDatabase,
  merchantId: string,
  now = Date.now(),
): number {
  const since30d = now - WINDOW_30D_MS;
  const chRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          c.id,
          c.reputation_score,
          (
            SELECT COUNT(*) FROM request_logs l
            WHERE COALESCE(l.served_channel_id, l.channel_id) = c.id AND l.created_at >= ?
          ) AS req_cnt
         FROM channels c
         WHERE c.owner_merchant_id = ?
           AND c.upstream_channel_id IS NULL`,
      )
      .all(since30d, merchantId) as Array<{
      id: string;
      reputation_score: number;
      req_cnt: number;
    }>,
  );

  // Merchant-level decayed violations (persists even if bad channels are deleted!)
  const violRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT created_at, penalty_points
         FROM reputation_events
         WHERE merchant_id = ?
           AND created_at >= ?`,
      )
      .all(merchantId, now - 90 * 24 * 60 * 60 * 1000) as Array<{
      created_at: number;
      penalty_points: number;
    }>,
  );
  let totalMerchantViol = 0;
  for (const v of violRows) {
    totalMerchantViol +=
      Number(v.penalty_points ?? 0) *
      decayWeight(now - Number(v.created_at), HALF_LIFE_30D_MS);
  }

  let merchantScore: number;
  if (chRows.length === 0) {
    merchantScore = round1(clamp(PRIOR_REPUTATION - totalMerchantViol, 0, 100));
  } else {
    let weightedSum = 0;
    let weightTotal = 0;
    for (const c of chRows) {
      const w = Math.max(1, Number(c.req_cnt ?? 0));
      weightedSum += Number(c.reputation_score ?? PRIOR_REPUTATION) * w;
      weightTotal += w;
    }
    const avgChScore = weightedSum / weightTotal;
    // Ensure deleting a penalized channel can never lift merchant above (80 - totalMerchantViol)
    const ceilingFromViolations = clamp(100 - totalMerchantViol, 0, 100);
    merchantScore = round1(
      clamp(Math.min(avgChScore, ceilingFromViolations), 0, 100),
    );
  }

  db.raw
    .prepare(
      'UPDATE merchants SET reputation_score = ?, updated_at = ? WHERE id = ?',
    )
    .run(merchantScore, now, merchantId);

  invalidateReputationCache(db);

  return merchantScore;
}

export function getPublicMarketReputation(
  db: FlashDatabase,
  now = Date.now(),
): PublicMarketReputationItem[] {
  ensureReputationCacheSubscription(db);
  const currentVersion = marketReputationInvalidationVersion.get(db) ?? 0;
  const cached = marketReputationCache.get(db);
  if (
    cached &&
    cached.version === currentVersion &&
    Math.abs(now - cached.cachedAt) < MARKET_REPUTATION_CACHE_TTL_MS
  ) {
    return cached.items;
  }

  const since7d = now - WINDOW_7D_MS;
  const since30d = now - WINDOW_30D_MS;

  const merchants = toPlainArray(
    db.raw
      .prepare(
        `SELECT m.id, m.owner_user_id, m.name, m.reputation_score,
                m.deposit_balance_cny, m.required_deposit_cny,
                u.wallet_member_id AS owner_wallet_id
         FROM merchants m
         LEFT JOIN users u ON u.id = m.owner_user_id
         WHERE m.status = 'active'
         ORDER BY m.reputation_score DESC, m.created_at ASC`,
      )
      .all() as Array<{
      id: string;
      owner_user_id: string;
      name: string;
      reputation_score: number;
      deposit_balance_cny: number;
      required_deposit_cny: number;
      owner_wallet_id: string | null;
    }>,
  );

  const allChannelRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT id, owner_merchant_id, source_type, verification_status,
                reputation_score, upstream_channel_id, allow_resale,
                merchant_multiplier, enabled, health_status, visibility
         FROM channels`,
      )
      .all() as Array<{
      id: string;
      owner_merchant_id: string;
      source_type: string;
      verification_status: string;
      reputation_score: number;
      upstream_channel_id: string | null;
      allow_resale: number | null;
      merchant_multiplier: number | null;
      enabled: number;
      health_status: string | null;
      visibility: string;
    }>,
  );
  const teamGrantRows = toPlainArray(
    db.raw
      .prepare(
        'SELECT channel_id, target_type, target_id FROM channel_team_grants',
      )
      .all() as Array<{
      channel_id: string;
      target_type: string;
      target_id: string;
    }>,
  );
  const teamGrantsByChannel = new Map<
    string,
    { users: Set<string>; wallets: Set<string> }
  >();
  for (const r of teamGrantRows) {
    const chId = String(r.channel_id);
    let bucket = teamGrantsByChannel.get(chId);
    if (!bucket) {
      bucket = { users: new Set<string>(), wallets: new Set<string>() };
      teamGrantsByChannel.set(chId, bucket);
    }
    if (r.target_type === 'wallet') {
      bucket.wallets.add(String(r.target_id));
    } else {
      bucket.users.add(String(r.target_id));
    }
  }

  const inviteGrantRows = toPlainArray(
    db.raw
      .prepare(
        'SELECT channel_id, user_id, wallet_member_id FROM channel_invite_grants',
      )
      .all() as Array<{
      channel_id: string;
      user_id: string;
      wallet_member_id: string | null;
    }>,
  );
  const inviteGrantsByChannel = new Map<
    string,
    { users: Set<string>; wallets: Set<string> }
  >();
  for (const r of inviteGrantRows) {
    const chId = String(r.channel_id);
    let bucket = inviteGrantsByChannel.get(chId);
    if (!bucket) {
      bucket = { users: new Set<string>(), wallets: new Set<string>() };
      inviteGrantsByChannel.set(chId, bucket);
    }
    bucket.users.add(String(r.user_id));
    if (r.wallet_member_id) {
      bucket.wallets.add(String(r.wallet_member_id));
    }
  }

  // Bulk-fetch per-merchant 7d probes, 7d public-channel TTFT, and 30d upheld complaints (O(1) SQL queries)
  const probeAggRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          merchant_id,
          COUNT(*) AS total,
          SUM(CASE WHEN verdict = 'pass' THEN 1 ELSE 0 END) AS passed
         FROM verification_probes
         WHERE created_at >= ?
           AND verdict != 'network_error'
         GROUP BY merchant_id`,
      )
      .all(since7d) as Array<{
      merchant_id: string;
      total: number;
      passed: number;
    }>,
  );
  const probeAggByMerchant = new Map<
    string,
    { total: number; passed: number }
  >();
  for (const r of probeAggRows) {
    probeAggByMerchant.set(String(r.merchant_id), {
      total: Number(r.total ?? 0),
      passed: Number(r.passed ?? 0),
    });
  }

  const ttftAggRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          c.owner_merchant_id AS merchant_id,
          AVG(l.ttft_ms) AS avg_ttft
         FROM request_logs l
         INNER JOIN channels c ON c.id = l.channel_id
         WHERE c.visibility = 'public'
           AND l.created_at >= ?
           AND l.ttft_ms IS NOT NULL
           AND l.outcome IN ('success', 'failover_success')
         GROUP BY c.owner_merchant_id`,
      )
      .all(since7d) as Array<{
      merchant_id: string;
      avg_ttft: number | null;
    }>,
  );
  const ttftAvgByMerchant = new Map<string, number>();
  for (const r of ttftAggRows) {
    if (r.avg_ttft !== null && r.avg_ttft !== undefined) {
      ttftAvgByMerchant.set(String(r.merchant_id), Math.round(Number(r.avg_ttft)));
    }
  }

  const compAggRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          merchant_id,
          COUNT(*) AS cnt
         FROM complaints
         WHERE status IN ('upheld_refund_1x', 'upheld_fraud_4x')
           AND created_at >= ?
         GROUP BY merchant_id`,
      )
      .all(since30d) as Array<{
      merchant_id: string;
      cnt: number;
    }>,
  );
  const upheldCompByMerchant = new Map<string, number>();
  for (const r of compAggRows) {
    upheldCompByMerchant.set(String(r.merchant_id), Number(r.cnt ?? 0));
  }

  const channelById = new Map(allChannelRows.map((c) => [String(c.id), c]));
  const merchantById = new Map(merchants.map((m) => [String(m.id), m]));
  const publicChannelsByMerchant = new Map<
    string,
    Array<(typeof allChannelRows)[number]>
  >();
  for (const c of allChannelRows) {
    if (
      String(c.visibility) === 'public' &&
      Number(c.enabled ?? 0) === 1 &&
      String(c.health_status ?? 'healthy') !== 'quarantined'
    ) {
      const mId = String(c.owner_merchant_id);
      let list = publicChannelsByMerchant.get(mId);
      if (!list) {
        list = [];
        publicChannelsByMerchant.set(mId, list);
      }
      list.push(c);
    }
  }

  const multiHopResaleEnabled =
    db.getSystemSettings().featureFlags.multiHopResale;

  const resolveRootRow = (ch: (typeof allChannelRows)[number]) => {
    if (ch.upstream_channel_id && !multiHopResaleEnabled) {
      return null;
    }
    const visited = new Set<string>([String(ch.id)]);
    const visitedMerchants = new Set<string>([String(ch.owner_merchant_id)]);
    let cur = ch;
    let curMerchant = merchantById.get(String(cur.owner_merchant_id));
    if (!curMerchant) return null;
    let depth = 1;
    while (cur.upstream_channel_id) {
      if (depth >= 3) return null;
      const mult = Number(cur.merchant_multiplier ?? 1);
      if (!Number.isFinite(mult) || mult < 1.0 || mult > 100) return null;
      const parentId = String(cur.upstream_channel_id);
      if (visited.has(parentId)) return null;
      const parent = channelById.get(parentId);
      if (!parent) return null;
      const parentMerchantId = String(parent.owner_merchant_id);
      if (visitedMerchants.has(parentMerchantId)) return null;
      if (Number(parent.enabled ?? 0) !== 1) return null;
      if (String(parent.health_status ?? 'healthy') === 'quarantined') return null;
      if (parent.allow_resale !== null && Number(parent.allow_resale) === 0) return null;
      const parentMerchant = merchantById.get(parentMerchantId);
      if (!parentMerchant) return null;
      const parentVis = String(parent.visibility || 'public');
      if (parentVis === 'private') return null;
      if (parentVis === 'public') {
        const reqDep = Number(parentMerchant.required_deposit_cny ?? 0);
        const balDep = Number(parentMerchant.deposit_balance_cny ?? 0);
        if (
          parentMerchantId !== 'mch_platform' &&
          reqDep > 0 &&
          balDep + 1e-9 < reqDep
        ) {
          return null;
        }
      } else if (parentVis === 'team') {
        const tg = teamGrantsByChannel.get(parentId);
        const ig = inviteGrantsByChannel.get(parentId);
        const hasTeam = Boolean(
          tg &&
            ((curMerchant.owner_user_id &&
              tg.users.has(String(curMerchant.owner_user_id))) ||
              (curMerchant.owner_wallet_id &&
                tg.wallets.has(String(curMerchant.owner_wallet_id)))),
        );
        const hasInvite = Boolean(
          ig &&
            ((curMerchant.owner_user_id &&
              ig.users.has(String(curMerchant.owner_user_id))) ||
              (curMerchant.owner_wallet_id &&
                ig.wallets.has(String(curMerchant.owner_wallet_id)))),
        );
        if (!hasTeam && !hasInvite) return null;
      } else if (parentVis === 'invite') {
        const ig = inviteGrantsByChannel.get(parentId);
        const hasInvite = Boolean(
          ig &&
            ((curMerchant.owner_user_id &&
              ig.users.has(String(curMerchant.owner_user_id))) ||
              (curMerchant.owner_wallet_id &&
                ig.wallets.has(String(curMerchant.owner_wallet_id)))),
        );
        if (!hasInvite) return null;
      } else {
        return null;
      }
      visited.add(parentId);
      visitedMerchants.add(parentMerchantId);
      cur = parent;
      curMerchant = parentMerchant;
      depth += 1;
    }
    if (String(ch.visibility) === 'public' && Number(ch.enabled ?? 0) === 1) {
      const rootMerchantId = String(cur.owner_merchant_id);
      const reqDep = Number(curMerchant.required_deposit_cny ?? 0);
      const balDep = Number(curMerchant.deposit_balance_cny ?? 0);
      if (
        rootMerchantId !== 'mch_platform' &&
        reqDep > 0 &&
        balDep + 1e-9 < reqDep
      ) {
        return null;
      }
    }
    return cur;
  };

  const items: PublicMarketReputationItem[] = [];
  for (const m of merchants) {
    const rawPublicChannels = publicChannelsByMerchant.get(String(m.id)) ?? [];
    const resolvedCards: PublicMarketChannelCard[] = [];
    for (const ch of rawPublicChannels) {
      const root = resolveRootRow(ch);
      if (!root) continue;
      resolvedCards.push({
        isResale: Boolean(ch.upstream_channel_id),
        sourceType: String(root.source_type || 'official_payg') as ChannelSourceType,
        reputationScore: round1(Number(root.reputation_score ?? 80)),
        verificationStatus: String(
          root.verification_status || 'unverified',
        ) as ChannelVerificationStatus,
      });
    }
    if (resolvedCards.length === 0) continue;

    const sourceTypes = Array.from(
      new Set(resolvedCards.map((c) => c.sourceType)),
    );
    const verifiedChannelCount = resolvedCards.filter(
      (c) => c.verificationStatus === 'verified',
    ).length;
    const resaleChannelCount = resolvedCards.filter((c) => c.isResale).length;
    const isResale = resaleChannelCount > 0;
    const allResale = resaleChannelCount === resolvedCards.length;

    const probeAgg = probeAggByMerchant.get(String(m.id));
    const probeCount7d = probeAgg?.total ?? 0;
    const probePassRate7d =
      probeCount7d > 0
        ? Math.round(((probeAgg?.passed ?? 0) / probeCount7d) * 1000) / 10
        : null;

    const avgTtftMs7d = ttftAvgByMerchant.get(String(m.id)) ?? null;
    const upheldComplaintCount30d = upheldCompByMerchant.get(String(m.id)) ?? 0;

    // For resale-only public cards, surface the underlying physical root's real reputation score
    const score = allResale
      ? round1(
          resolvedCards.reduce((sum, c) => sum + c.reputationScore, 0) /
            resolvedCards.length,
        )
      : round1(Number(m.reputation_score ?? 80));
    items.push({
      merchantId: m.id,
      merchantName: m.name,
      reputationScore: score,
      routeFactor: computeReputationRouteFactor(score),
      activeChannelCount: resolvedCards.length,
      verifiedChannelCount,
      isResale,
      resaleChannelCount,
      channels: resolvedCards,
      sourceTypes,
      probePassRate7d,
      probeCount7d,
      avgTtftMs7d,
      upheldComplaintCount30d,
      depositProtected:
        m.id === 'mch_platform' ||
        Number(m.deposit_balance_cny ?? 0) >= Number(m.required_deposit_cny ?? 0),
    });
  }

  marketReputationCache.set(db, {
    cachedAt: now,
    version: currentVersion,
    items,
  });

  return items;
}
