import { toMicroCnyInt, type ApiKeyRecord, type MemberRecord } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { DAY_MS, getBeijingDateKey, getBeijingDayStartMs } from './time.js';

// ---------------------------------------------------------------------------
// v0.18 M5: monthly cost hard caps (Beijing calendar month, hourly_stats based)
// ---------------------------------------------------------------------------

/**
 * Returns the Beijing `YYYY-MM-01` date key for the month containing `now`.
 * Monthly usage always sums `hourly_stats.cost_cny WHERE date_key >= monthStart`
 * so request_logs pruning never shrinks the billed month total.
 */
export function getBeijingMonthStartDateKey(now = Date.now()): string {
  return `${getBeijingDateKey(now).slice(0, 7)}-01`;
}

/** Month-to-date settled cost for one sub-key (hourly_stats, survives log pruning). */
export function getApiKeyMonthlyCostCny(
  db: FlashDatabase,
  apiKeyId: string,
  now = Date.now(),
): number {
  const monthStart = getBeijingMonthStartDateKey(now);
  const row = db.raw
    .prepare(
      `SELECT COALESCE(SUM(cost_cny), 0) AS cost
       FROM hourly_stats
       WHERE api_key_id = ? AND date_key >= ?`,
    )
    .get(apiKeyId, monthStart) as { cost?: number } | undefined;
  return Math.max(0, Number(row?.cost ?? 0));
}

/** Beijing start-of-month instant (Beijing days are fixed 24h, no DST). */
function getBeijingMonthStartMs(now = Date.now()): number {
  const todayStart = getBeijingDayStartMs(now);
  const dayOfMonth = Number(getBeijingDateKey(now).slice(8, 10)) || 1;
  return todayStart - (dayOfMonth - 1) * DAY_MS;
}

/**
 * Month-to-date settled cost across all sub-keys bound to a member wallet.
 *
 * `hourly_stats` is joined through `api_keys`, so a buyer who deletes a
 * maxed-out sub-key (`DELETE /api/me/keys/:id` hard-deletes the row) would
 * otherwise reset the member cap to zero and bypass it by recreating a key.
 * Ledger `usage_charge` entries are keyed by the paying wallet/member and
 * survive key deletion, so the effective month-to-date spend is the larger
 * of the two sources (the ledger is authoritative; hourly stats remain as a
 * fallback for rows written before the ledger existed).
 */
export function getMemberMonthlyCostCny(
  db: FlashDatabase,
  memberId: string,
  now = Date.now(),
): number {
  const monthStart = getBeijingMonthStartDateKey(now);
  const hourlyRow = db.raw
    .prepare(
      `SELECT COALESCE(SUM(h.cost_cny), 0) AS cost
       FROM hourly_stats h
       INNER JOIN api_keys k ON k.id = h.api_key_id
       WHERE k.member_id = ? AND h.date_key >= ?`,
    )
    .get(memberId, monthStart) as { cost?: number } | undefined;
  const hourlyCost = Math.max(0, Number(hourlyRow?.cost ?? 0));

  const ledgerRow = db.raw
    .prepare(
      `SELECT COALESCE(
                SUM(CASE WHEN amount_cny < 0 THEN -amount_cny ELSE 0 END), 0
              ) AS cost
       FROM ledger_entries
       WHERE account_type = 'wallet'
         AND account_id = ?
         AND kind = 'usage_charge'
         AND created_at >= ?`,
    )
    .get(memberId, getBeijingMonthStartMs(now)) as
    | { cost?: number }
    | undefined;
  const ledgerCost = Math.max(0, Number(ledgerRow?.cost ?? 0));

  return Math.max(hourlyCost, ledgerCost);
}

export interface MonthlyCapBreach {
  scope: 'key' | 'member';
  usedCny: number;
  limitCny: number;
  message: string;
}

export interface MonthlyCapDecision {
  /** True when at least one monthly cap is enforced (drives reservePendingCost). */
  enforced: boolean;
  /** Min remaining micro-CNY across enforced caps (for output-token capping). */
  remainingMicro: number;
  /** Non-null when the request must be rejected before touching upstreams. */
  breach: MonthlyCapBreach | null;
}

/**
 * Mirrors the total/daily hard circuit-breakers for Beijing-month spend.
 * Closed (unenforced) when `enforceMonthlyCostLimit` is false or the limit is
 * null — behaviour then matches v0.17 exactly (remainingMicro = +Infinity).
 */
export function checkMonthlyCap(opts: {
  db: FlashDatabase;
  apiKey: Pick<
    ApiKeyRecord,
    'id' | 'monthlyCostLimitCny' | 'enforceMonthlyCostLimit'
  >;
  member: Pick<
    MemberRecord,
    'id' | 'name' | 'monthlyCostLimitCny' | 'enforceMonthlyCostLimit'
  > | null;
  keyPendingCny?: number;
  memberPendingCny?: number;
  reserveCostCny?: number;
  minGuaranteedInputCny?: number;
  now?: number;
}): MonthlyCapDecision {
  const now = opts.now ?? Date.now();
  const keyPendingMicro = toMicroCnyInt(opts.keyPendingCny ?? 0);
  const memberPendingMicro = toMicroCnyInt(opts.memberPendingCny ?? 0);
  const reserveMicro = toMicroCnyInt(opts.reserveCostCny ?? 0);
  const minGuaranteedMicro = toMicroCnyInt(opts.minGuaranteedInputCny ?? 0);

  let remainingMicro = Number.POSITIVE_INFINITY;
  let enforced = false;
  let breach: MonthlyCapBreach | null = null;

  const checkBreach = (
    usedCny: number,
    pendingMicro: number,
    limitCny: number,
  ): boolean =>
    toMicroCnyInt(usedCny) + pendingMicro >= toMicroCnyInt(limitCny) ||
    toMicroCnyInt(usedCny) + pendingMicro + minGuaranteedMicro >
      toMicroCnyInt(limitCny) ||
    toMicroCnyInt(usedCny) + pendingMicro + reserveMicro >
      toMicroCnyInt(limitCny);

  if (
    opts.apiKey.enforceMonthlyCostLimit &&
    opts.apiKey.monthlyCostLimitCny !== null &&
    opts.apiKey.monthlyCostLimitCny !== undefined
  ) {
    enforced = true;
    const limitCny = Number(opts.apiKey.monthlyCostLimitCny);
    const usedCny = getApiKeyMonthlyCostCny(opts.db, opts.apiKey.id, now);
    remainingMicro = Math.min(
      remainingMicro,
      toMicroCnyInt(limitCny) - toMicroCnyInt(usedCny) - keyPendingMicro,
    );
    if (checkBreach(usedCny, keyPendingMicro, limitCny)) {
      const effectiveUsed = usedCny + (opts.keyPendingCny ?? 0);
      breach = {
        scope: 'key',
        usedCny: effectiveUsed,
        limitCny,
        message: `Monthly cost budget limit reached for this API key (¥${effectiveUsed.toFixed(2)}/¥${limitCny.toFixed(2)}).`,
      };
    }
  }

  if (
    !breach &&
    opts.member &&
    opts.member.enforceMonthlyCostLimit &&
    opts.member.monthlyCostLimitCny !== null &&
    opts.member.monthlyCostLimitCny !== undefined
  ) {
    enforced = true;
    const limitCny = Number(opts.member.monthlyCostLimitCny);
    const usedCny = getMemberMonthlyCostCny(opts.db, opts.member.id, now);
    remainingMicro = Math.min(
      remainingMicro,
      toMicroCnyInt(limitCny) - toMicroCnyInt(usedCny) - memberPendingMicro,
    );
    if (checkBreach(usedCny, memberPendingMicro, limitCny)) {
      const effectiveUsed = usedCny + (opts.memberPendingCny ?? 0);
      breach = {
        scope: 'member',
        usedCny: effectiveUsed,
        limitCny,
        message: `Monthly cost budget limit reached for member "${opts.member.name}" (¥${effectiveUsed.toFixed(2)}/¥${limitCny.toFixed(2)}).`,
      };
    }
  }

  return { enforced, remainingMicro, breach };
}
