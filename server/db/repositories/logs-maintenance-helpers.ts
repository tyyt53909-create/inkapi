import { isOrgByokChannelId } from '../../core/orgs/types.js';
import { randomHex } from '../crypto.js';
import type { RepositoryContext } from './context.js';

export function executeRecordTokenInflationStrike(
  ctx: RepositoryContext,
  opts: {
    channelId: string;
    merchantId: string;
    requestId: string;
    now?: number;
  },
): { struck: boolean; hourlyCount: number; alreadyPenalized: boolean } {
  if (isOrgByokChannelId(opts.channelId)) {
    return { struck: false, hourlyCount: 0, alreadyPenalized: false };
  }
  const now = opts.now ?? Date.now();
  const settings = ctx.db.getSystemSettingsReadonly();
  const limit = settings.verification.inflationHourlyStrikeLimit;
  const windowStart = now - 60 * 60 * 1000;

  const countRow = ctx.db.raw
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM request_logs
       WHERE COALESCE(served_channel_id, channel_id) = ?
         AND usage_audit_status = 'inflation_flagged'
         AND created_at >= ?`,
    )
    .get(opts.channelId, windowStart) as { cnt?: number } | undefined;
  const hourlyCount = Number(countRow?.cnt ?? 0);
  if (hourlyCount < limit) {
    return { struck: false, hourlyCount, alreadyPenalized: false };
  }

  const recentPenalty = ctx.db.raw
    .prepare(
      `SELECT id FROM reputation_events
       WHERE channel_id = ?
         AND event_type = 'usage_inflation'
         AND created_at >= ?
       LIMIT 1`,
    )
    .get(opts.channelId, windowStart) as { id?: string } | undefined;
  if (recentPenalty) {
    return { struck: false, hourlyCount, alreadyPenalized: true };
  }

  const eventId = `rep_${randomHex(6)}`;
  const penaltyPoints = 30;
  const summary = `1 小时内累计 ${hourlyCount} 笔 Token 严重虚报（> +${settings.verification.inflationFraudThresholdPct}%），自动停用渠道并扣信誉分 -${penaltyPoints}`;

  ctx.db.withSavepoint('sp_usage_inflation_strike', () => {
    ctx.db.raw
      .prepare(
        `INSERT INTO reputation_events (
          id, created_at, merchant_id, channel_id, event_type,
          penalty_points, ref_id, summary
        ) VALUES (?, ?, ?, ?, 'usage_inflation', ?, ?, ?)`,
      )
      .run(
        eventId,
        now,
        opts.merchantId,
        opts.channelId,
        penaltyPoints,
        opts.requestId,
        summary,
      );

    ctx.db.raw
      .prepare(
        `UPDATE channels
         SET enabled = 0,
             verification_status = 'failed',
             reputation_score = MAX(0, reputation_score - ?),
             updated_at = ?
         WHERE id = ?`,
      )
      .run(penaltyPoints, now, opts.channelId);

    ctx.db.raw
      .prepare(
        `UPDATE merchants
         SET reputation_score = MAX(0, reputation_score - ?),
             updated_at = ?
         WHERE id = ?`,
      )
      .run(penaltyPoints, now, opts.merchantId);
  });

  ctx.cachedChannels = null;
  ctx.cachedChannelsById = null;
  ctx.cachedMerchantsById = null;
  ctx.db.invalidateMerchantCache();
  ctx.logRevision += 1;
  return { struck: true, hourlyCount, alreadyPenalized: false };
}

export function executePruneLogsOlderThan(
  ctx: RepositoryContext,
  days: number,
): number {
  ctx.todayUsageCache.clear();
  ctx.memberTodayUsageCache.clear();
  if (days <= 0) {
    const result = ctx.db.raw
      .prepare(
        "DELETE FROM request_logs WHERE id NOT IN (SELECT request_id FROM complaints WHERE status = 'open')",
      )
      .run();
    const deleted = Number(result.changes);
    if (deleted > 0) ctx.logRevision += 1;
    return deleted;
  }
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const result = ctx.db.raw
    .prepare(
      "DELETE FROM request_logs WHERE created_at < ? AND id NOT IN (SELECT request_id FROM complaints WHERE status = 'open')",
    )
    .run(cutoff);
  const deleted = Number(result.changes);
  if (deleted > 0) ctx.logRevision += 1;
  return deleted;
}

export async function executePruneLogsOlderThanBatched(
  ctx: RepositoryContext,
  retentionDays: number,
  now = Date.now(),
  batchSize = 2000,
): Promise<number> {
  const safeBatchSize = Math.max(
    100,
    Math.min(20_000, Math.floor(batchSize || 2000)),
  );
  let totalDeleted = 0;

  if (retentionDays <= 0) {
    const stmt = ctx.db.raw.prepare(
      "DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs WHERE id NOT IN (SELECT request_id FROM complaints WHERE status = 'open') LIMIT ?)",
    );
    while (true) {
      const result = stmt.run(safeBatchSize);
      const changes = Number(result.changes);
      totalDeleted += changes;
      if (changes < safeBatchSize) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } else {
    const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
    const stmt = ctx.db.raw.prepare(
      "DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs WHERE created_at < ? AND id NOT IN (SELECT request_id FROM complaints WHERE status = 'open') LIMIT ?)",
    );
    while (true) {
      const result = stmt.run(cutoff, safeBatchSize);
      const changes = Number(result.changes);
      totalDeleted += changes;
      if (changes < safeBatchSize) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  if (totalDeleted > 0) {
    ctx.todayUsageCache.clear();
    ctx.memberTodayUsageCache.clear();
    ctx.logRevision += 1;
    try {
      ctx.db.flushGroupCommit();
      ctx.db.raw.exec('PRAGMA wal_checkpoint(PASSIVE);');
      ctx.db.raw.exec('PRAGMA optimize;');
    } catch {
      // Ignore checkpoint/optimize errors on :memory: or transient busy state
    }
  }

  return totalDeleted;
}
