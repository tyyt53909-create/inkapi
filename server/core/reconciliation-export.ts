import { roundMicroCny } from './billing-chain.js';
import { DAY_MS, getBeijingDateKey, getBeijingDayStartMs } from './time.js';
import { maskId, maskUsername } from '../db/merchant-portal-repo.js';
import type { BillingHopLogRecord } from '../db/repositories.js';
import { toPlainArray, type FlashDatabase } from '../db/sqlite.js';

const MICRO = 1_000_000;
const FORMULA_START_RE = /^[=+\-@\t\r]/;
const PLAIN_NEGATIVE_NUM_RE = /^-\d+(?:\.\d+)?$/;

const toMicro = (v: number): number => {
  if (!Number.isFinite(v)) return 0;
  const m = Math.round(v * MICRO);
  return Object.is(m, -0) ? 0 : m;
};
const fromMicro = (m: number): number => (m === 0 ? 0 : m / MICRO);
const fmtCny = (v: number): string => (Object.is(v, -0) ? 0 : roundMicroCny(v)).toFixed(6);

function safeParseHops(raw: unknown): BillingHopLogRecord[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as BillingHopLogRecord[]) : [];
  } catch {
    return [];
  }
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  let s = String(value);
  const needsGuard =
    (FORMULA_START_RE.test(s) || FORMULA_START_RE.test(s.trimStart())) &&
    !(PLAIN_NEGATIVE_NUM_RE.test(s) && Number.isFinite(Number(s)));
  if (needsGuard) s = `'${s}`;
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function toCsvWithBom(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): string {
  const lines = [headers.map((h) => escapeCsvCell(h)).join(',')];
  for (const row of rows) lines.push(row.map((c) => escapeCsvCell(c)).join(','));
  return `\uFEFF${lines.join('\r\n')}`;
}

export interface ReconciliationWindowParams {
  days?: number;
  startAt?: number;
  endAt?: number;
  now?: number;
}

export function resolveReconciliationWindow(params: ReconciliationWindowParams) {
  const now = typeof params.now === 'number' && Number.isFinite(params.now) ? Math.floor(params.now) : Date.now();
  const days = Math.max(1, Math.min(365, Math.floor(params.days ?? 30)));
  const endAt = typeof params.endAt === 'number' && Number.isFinite(params.endAt) ? Math.floor(params.endAt) : now;
  const startAt =
    typeof params.startAt === 'number' && Number.isFinite(params.startAt)
      ? Math.floor(params.startAt)
      : getBeijingDayStartMs(endAt) - (days - 1) * DAY_MS;
  return { days, startAt: Math.min(startAt, endAt), endAt };
}

export interface MerchantReconciliationDayRow {
  date: string;
  requestCount: number;
  grossEarningCny: number;
  complaintReversalCny: number;
  netEarningCny: number;
  platformCommissionCny: number;
}

export interface MerchantReconciliationChannelRow {
  channelId: string;
  channelName: string;
  requestCount: number;
  grossEarningCny: number;
  complaintReversalCny: number;
  netEarningCny: number;
  platformCommissionCny: number;
}

export interface MerchantReconciliationEntry {
  id: string;
  requestId: string | null;
  createdAt: number;
  createdAtIso: string;
  kind: string;
  accountType: string;
  hop: number;
  channelId: string | null;
  channelName: string;
  amountCny: number;
  creditsAmount: number;
  holdStatus: string | null;
  deliverAtIso: string | null;
  maskedBuyer: string;
  note: string;
}

export interface MerchantReconciliationStatement {
  merchantId: string;
  merchantName: string;
  window: { days: number; startAt: number; endAt: number; startAtIso: string; endAtIso: string };
  credits: { unitName: string; perCny: number };
  summary: {
    grossEarningCny: number;
    complaintReversalCny: number;
    netEarningCny: number;
    platformCommissionCny: number;
    settledToWalletCny: number;
    pendingHoldCny: number;
    frozenHoldCny: number;
    depositBalanceCny: number;
    depositSlashedCny: number;
    requestCount: number;
  };
  byDay: MerchantReconciliationDayRow[];
  byChannel: MerchantReconciliationChannelRow[];
  entries: MerchantReconciliationEntry[];
}

export interface OperatorReconciliationMerchantRow {
  merchantId: string;
  merchantName: string;
  requestCount: number;
  grossEarningCny: number;
  complaintReversalCny: number;
  netEarningCny: number;
  platformCommissionCny: number;
  depositSlashedCny: number;
  depositBalanceCny: number;
  pendingHoldCny: number;
  frozenHoldCny: number;
}

export interface OperatorReconciliationEntry {
  id: string;
  createdAt: number;
  createdAtIso: string;
  requestId: string | null;
  merchantId: string | null;
  merchantName: string;
  accountType: string;
  accountId: string;
  kind: string;
  hop: number;
  amountCny: number;
  creditsAmount: number;
  note: string;
}

export interface OperatorReconciliationStatement {
  merchantIdFilter: string | null;
  window: { days: number; startAt: number; endAt: number; startAtIso: string; endAtIso: string };
  credits: { unitName: string; perCny: number };
  summary: {
    totalUserChargesCny: number;
    grossUserChargesCny: number;
    totalComplaintRefundsCny: number;
    totalMerchantNetEarningsCny: number;
    totalPlatformCommissionCny: number;
    totalPlatformAdjustCny: number;
    totalFraudSlashesCny: number;
    ledgerZeroSumDeltaCny: number;
    entryCount: number;
    requestCount: number;
  };
  byMerchant: OperatorReconciliationMerchantRow[];
  entries: OperatorReconciliationEntry[];
}

export function buildMerchantReconciliationStatement(
  params: ReconciliationWindowParams & { db: FlashDatabase; merchantId: string; maxEntries?: number },
): MerchantReconciliationStatement {
  const { db, merchantId } = params;
  const win = resolveReconciliationWindow(params);
  const maxEntries = Math.max(1, Math.min(20_000, Math.floor(params.maxEntries ?? 10_000)));
  const credits = db.getSystemSettings().credits;

  const merchantRow = db.raw
    .prepare('SELECT id, name, deposit_balance_cny FROM merchants WHERE id = ? LIMIT 1')
    .get(merchantId) as { id: string; name: string; deposit_balance_cny: number } | undefined;

  const holdTotals = db.raw
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN status = 'pending' THEN ROUND(amount_cny * 1000000) ELSE 0 END), 0) AS pending_micro,
        COALESCE(SUM(CASE WHEN status = 'frozen' THEN ROUND(amount_cny * 1000000) ELSE 0 END), 0) AS frozen_micro
       FROM settlement_holds WHERE merchant_id = ?`,
    )
    .get(merchantId) as { pending_micro?: number; frozen_micro?: number } | undefined;

  const channelMetaById = new Map(
    toPlainArray(db.raw.prepare('SELECT id, name, owner_merchant_id FROM channels').all() as Array<{ id: string; name: string; owner_merchant_id: string }>)
      .map((c) => [String(c.id), { name: String(c.name), ownerMerchantId: String(c.owner_merchant_id ?? '') }]),
  );

  const rows = toPlainArray(
    db.raw
      .prepare(
        `SELECT l.id, l.created_at, l.request_id, l.account_type, l.account_id,
                l.kind, l.amount_cny, l.hop, l.note,
                rl.channel_id, rl.served_channel_id, rl.billing_hops_json, rl.api_key_id,
                ak.owner_user_id AS buyer_user_id, u.username AS buyer_username,
                sh.status AS hold_status, sh.matures_at AS hold_matures_at
         FROM ledger_entries l
         LEFT JOIN request_logs rl ON rl.id = l.request_id
         LEFT JOIN api_keys ak ON ak.id = rl.api_key_id
         LEFT JOIN users u ON u.id = ak.owner_user_id
         LEFT JOIN settlement_holds sh ON sh.ledger_entry_id = l.id
         WHERE l.merchant_id = ? AND l.created_at >= ? AND l.created_at <= ?
         ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`,
      )
      .all(merchantId, win.startAt, win.endAt, maxEntries) as Array<Record<string, unknown>>,
  );

  let grossMicro = 0, reversalMicro = 0, commissionMicro = 0;
  let settledWalletMicro = 0, settledPendingOutMicro = 0, slashedMicro = 0;
  const reqKeys = new Set<string>();
  const dayMap = new Map<string, { reqs: Set<string>; gross: number; rev: number; comm: number }>();
  const chMap = new Map<string, { reqs: Set<string>; gross: number; rev: number; comm: number }>();
  const entries: MerchantReconciliationEntry[] = [];

  for (const r of rows) {
    const kind = String(r.kind);
    const accountType = String(r.account_type);
    const amountMicro = toMicro(Number(r.amount_cny ?? 0));
    const amountCny = fromMicro(amountMicro);
    const createdAt = Number(r.created_at ?? 0);
    const hop = Number(r.hop ?? 0);
    const requestId = r.request_id ? String(r.request_id) : null;
    const reqKey = requestId ? `${requestId}:${hop}` : `e:${String(r.id)}`;

    const hopsArr = safeParseHops(r.billing_hops_json);
    const matchedHop = hopsArr.find((h) => h.merchantId === merchantId && h.hop === hop) ?? hopsArr.find((h) => h.merchantId === merchantId);
    const fallbackCandidate = hop === 0
      ? (r.channel_id ? String(r.channel_id) : null)
      : (r.served_channel_id ? String(r.served_channel_id) : r.channel_id ? String(r.channel_id) : null);
    const ownedFallback = fallbackCandidate && channelMetaById.get(fallbackCandidate)?.ownerMerchantId === merchantId ? fallbackCandidate : null;
    const channelId = matchedHop?.channelId || ownedFallback;
    const chMeta = channelId ? channelMetaById.get(channelId) : undefined;
    const channelName = channelId ? (chMeta && chMeta.ownerMerchantId === merchantId ? chMeta.name : matchedHop ? channelId : '-') : '-';

    const maskedBuyer = r.buyer_username
      ? maskUsername(String(r.buyer_username))
      : r.buyer_user_id
        ? maskId(String(r.buyer_user_id))
        : r.api_key_id
          ? maskId(String(r.api_key_id))
          : '-';

    if (kind === 'merchant_earning') { grossMicro += amountMicro; reqKeys.add(reqKey); }
    else if (kind === 'complaint_reversal') reversalMicro += -amountMicro;
    else if (kind === 'platform_commission' || kind === 'complaint_commission_reversal') commissionMicro += amountMicro;
    else if (kind === 'pending_settle') {
      if ((accountType === 'wallet' || accountType === 'merchant') && amountMicro > 0) settledWalletMicro += amountMicro;
      else if (accountType === 'merchant_pending' && amountMicro < 0) settledPendingOutMicro += -amountMicro;
    } else if (kind === 'deposit_slash') slashedMicro += -amountMicro;

    if (
      kind === 'merchant_earning' || kind === 'complaint_reversal' ||
      kind === 'platform_commission' || kind === 'complaint_commission_reversal'
    ) {
      const dateKey = getBeijingDateKey(createdAt);
      const dBucket = dayMap.get(dateKey) ?? { reqs: new Set(), gross: 0, rev: 0, comm: 0 };
      dayMap.set(dateKey, dBucket);
      const chKey = channelId ?? 'unknown';
      const cBucket = chMap.get(chKey) ?? { reqs: new Set(), gross: 0, rev: 0, comm: 0 };
      chMap.set(chKey, cBucket);
      for (const b of [dBucket, cBucket]) {
        if (kind === 'merchant_earning') { b.gross += amountMicro; b.reqs.add(reqKey); }
        else if (kind === 'complaint_reversal') b.rev += -amountMicro;
        else b.comm += amountMicro;
      }
    }

    const maturesAt = r.hold_matures_at !== null && r.hold_matures_at !== undefined ? Number(r.hold_matures_at) : null;
    entries.push({
      id: String(r.id), requestId, createdAt, createdAtIso: new Date(createdAt).toISOString(),
      kind, accountType, hop, channelId, channelName, amountCny,
      creditsAmount: roundMicroCny(amountCny * credits.perCny),
      holdStatus: r.hold_status ? String(r.hold_status) : null,
      deliverAtIso: maturesAt !== null ? new Date(maturesAt).toISOString() : null,
      maskedBuyer, note: String(r.note ?? ''),
    });
  }

  return {
    merchantId,
    merchantName: merchantRow ? String(merchantRow.name) : merchantId,
    window: { ...win, startAtIso: new Date(win.startAt).toISOString(), endAtIso: new Date(win.endAt).toISOString() },
    credits: { unitName: credits.unitName, perCny: credits.perCny },
    summary: {
      grossEarningCny: fromMicro(grossMicro),
      complaintReversalCny: fromMicro(reversalMicro),
      netEarningCny: fromMicro(grossMicro - reversalMicro),
      platformCommissionCny: fromMicro(commissionMicro),
      settledToWalletCny: fromMicro(settledWalletMicro > 0 ? settledWalletMicro : settledPendingOutMicro),
      pendingHoldCny: fromMicro(Number(holdTotals?.pending_micro ?? 0)),
      frozenHoldCny: fromMicro(Number(holdTotals?.frozen_micro ?? 0)),
      depositBalanceCny: fromMicro(toMicro(Number(merchantRow?.deposit_balance_cny ?? 0))),
      depositSlashedCny: fromMicro(slashedMicro),
      requestCount: reqKeys.size,
    },
    byDay: Array.from(dayMap.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([date, b]) => ({
      date, requestCount: b.reqs.size, grossEarningCny: fromMicro(b.gross),
      complaintReversalCny: fromMicro(b.rev), netEarningCny: fromMicro(b.gross - b.rev),
      platformCommissionCny: fromMicro(b.comm),
    })),
    byChannel: Array.from(chMap.entries()).map(([chId, b]) => {
      const chMeta = channelMetaById.get(chId);
      const safeName = chId === 'unknown' ? '已删除渠道' : (chMeta && chMeta.ownerMerchantId === merchantId ? chMeta.name : chId);
      return {
        channelId: chId, channelName: safeName,
        requestCount: b.reqs.size, grossEarningCny: fromMicro(b.gross),
        complaintReversalCny: fromMicro(b.rev), netEarningCny: fromMicro(b.gross - b.rev),
        platformCommissionCny: fromMicro(b.comm),
      };
    }).sort((a, b) => b.netEarningCny - a.netEarningCny || b.requestCount - a.requestCount),
    entries,
  };
}

export function formatMerchantReconciliationCsv(stmt: MerchantReconciliationStatement): string {
  return toCsvWithBom(
    ['账目ID', '时间(ISO)', '请求ID', '类型', '账户类型', '跳数(hop)', '渠道名称', '金额(CNY)', `积分(${stmt.credits.unitName})`, '结算状态', '预计解冻时间(ISO)', '脱敏买家', '备注'],
    stmt.entries.map((e) => [
      e.id, e.createdAtIso, e.requestId ?? '', e.kind, e.accountType, e.hop,
      e.channelName, fmtCny(e.amountCny), e.creditsAmount, e.holdStatus ?? '',
      e.deliverAtIso ?? '', e.maskedBuyer, e.note,
    ]),
  );
}

export function buildOperatorReconciliationStatement(
  params: ReconciliationWindowParams & { db: FlashDatabase; merchantId?: string; maxEntries?: number },
): OperatorReconciliationStatement {
  const { db } = params;
  const merchantIdFilter = params.merchantId?.trim() || null;
  const win = resolveReconciliationWindow(params);
  const maxEntries = Math.max(1, Math.min(50_000, Math.floor(params.maxEntries ?? 20_000)));
  const credits = db.getSystemSettings().credits;

  const globalSumRow = db.raw
    .prepare('SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS micro_sum FROM ledger_entries')
    .get() as { micro_sum?: number } | undefined;
  const ledgerZeroSumDeltaCny = fromMicro(Math.round(Number(globalSumRow?.micro_sum ?? 0)));

  const merchantMeta = new Map(
    toPlainArray(db.raw.prepare('SELECT id, name, deposit_balance_cny FROM merchants').all() as Array<{ id: string; name: string; deposit_balance_cny: number }>)
      .map((m) => [String(m.id), { name: String(m.name), depositBalanceCny: fromMicro(toMicro(Number(m.deposit_balance_cny ?? 0))) }]),
  );

  const holdByMerchant = new Map(
    toPlainArray(
      db.raw
        .prepare(
          `SELECT merchant_id,
            COALESCE(SUM(CASE WHEN status = 'pending' THEN ROUND(amount_cny * 1000000) ELSE 0 END), 0) AS pending_micro,
            COALESCE(SUM(CASE WHEN status = 'frozen' THEN ROUND(amount_cny * 1000000) ELSE 0 END), 0) AS frozen_micro
           FROM settlement_holds GROUP BY merchant_id`,
        )
        .all() as Array<{ merchant_id: string; pending_micro: number; frozen_micro: number }>,
    ).map((h) => [String(h.merchant_id), { pending: fromMicro(Number(h.pending_micro ?? 0)), frozen: fromMicro(Number(h.frozen_micro ?? 0)) }]),
  );

  const where = ['l.created_at >= ?', 'l.created_at <= ?'];
  const sqlParams: Array<string | number> = [win.startAt, win.endAt];
  if (merchantIdFilter) { where.push('l.merchant_id = ?'); sqlParams.push(merchantIdFilter); }

  const rows = toPlainArray(
    db.raw
      .prepare(
        `SELECT l.id, l.created_at, l.request_id, l.account_type, l.account_id,
                l.kind, l.amount_cny, l.merchant_id, l.hop, l.note
         FROM ledger_entries l WHERE ${where.join(' AND ')}
         ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`,
      )
      .all(...sqlParams, maxEntries) as Array<Record<string, unknown>>,
  );

  let usageChargeMicro = 0, complaintRefundMicro = 0, merchantNetMicro = 0;
  let platformCommissionMicro = 0, platformAdjustMicro = 0, fraudSlashMicro = 0;
  const allReqs = new Set<string>();
  const mAgg = new Map<string, { reqs: Set<string>; gross: number; rev: number; comm: number; slashed: number }>();
  const entries: OperatorReconciliationEntry[] = [];

  for (const r of rows) {
    const kind = String(r.kind);
    const amountMicro = toMicro(Number(r.amount_cny ?? 0));
    const amountCny = fromMicro(amountMicro);
    const createdAt = Number(r.created_at ?? 0);
    const requestId = r.request_id ? String(r.request_id) : null;
    const merchantId = r.merchant_id ? String(r.merchant_id) : null;
    const hop = Number(r.hop ?? 0);

    if (requestId) allReqs.add(requestId);
    if (kind === 'usage_charge') usageChargeMicro += -amountMicro;
    else if (kind === 'complaint_refund') complaintRefundMicro += amountMicro;
    else if (kind === 'merchant_earning' || kind === 'complaint_reversal') merchantNetMicro += amountMicro;
    else if (kind === 'platform_commission' || kind === 'complaint_commission_reversal') platformCommissionMicro += amountMicro;
    else if (kind === 'platform_adjust') platformAdjustMicro += amountMicro;
    else if (kind === 'deposit_slash') fraudSlashMicro += -amountMicro;

    if (merchantId) {
      const mb = mAgg.get(merchantId) ?? { reqs: new Set(), gross: 0, rev: 0, comm: 0, slashed: 0 };
      mAgg.set(merchantId, mb);
      if (kind === 'merchant_earning') { mb.gross += amountMicro; mb.reqs.add(requestId ? `${requestId}:${hop}` : `e:${String(r.id)}`); }
      else if (kind === 'complaint_reversal') mb.rev += -amountMicro;
      else if (kind === 'platform_commission' || kind === 'complaint_commission_reversal') mb.comm += amountMicro;
      else if (kind === 'deposit_slash') mb.slashed += -amountMicro;
    }

    entries.push({
      id: String(r.id), createdAt, createdAtIso: new Date(createdAt).toISOString(), requestId,
      merchantId, merchantName: merchantId ? (merchantMeta.get(merchantId)?.name ?? merchantId) : '',
      accountType: String(r.account_type), accountId: String(r.account_id),
      kind, hop, amountCny, creditsAmount: roundMicroCny(amountCny * credits.perCny), note: String(r.note ?? ''),
    });
  }

  return {
    merchantIdFilter,
    window: { ...win, startAtIso: new Date(win.startAt).toISOString(), endAtIso: new Date(win.endAt).toISOString() },
    credits: { unitName: credits.unitName, perCny: credits.perCny },
    summary: {
      totalUserChargesCny: fromMicro(usageChargeMicro - complaintRefundMicro),
      grossUserChargesCny: fromMicro(usageChargeMicro),
      totalComplaintRefundsCny: fromMicro(complaintRefundMicro),
      totalMerchantNetEarningsCny: fromMicro(merchantNetMicro),
      totalPlatformCommissionCny: fromMicro(platformCommissionMicro),
      totalPlatformAdjustCny: fromMicro(platformAdjustMicro),
      totalFraudSlashesCny: fromMicro(fraudSlashMicro),
      ledgerZeroSumDeltaCny,
      entryCount: entries.length,
      requestCount: allReqs.size,
    },
    byMerchant: Array.from(mAgg.entries()).map(([mId, b]) => {
      const meta = merchantMeta.get(mId);
      const holds = holdByMerchant.get(mId) ?? { pending: 0, frozen: 0 };
      return {
        merchantId: mId, merchantName: meta?.name ?? mId, requestCount: b.reqs.size,
        grossEarningCny: fromMicro(b.gross), complaintReversalCny: fromMicro(b.rev),
        netEarningCny: fromMicro(b.gross - b.rev), platformCommissionCny: fromMicro(b.comm),
        depositSlashedCny: fromMicro(b.slashed), depositBalanceCny: meta?.depositBalanceCny ?? 0,
        pendingHoldCny: holds.pending, frozenHoldCny: holds.frozen,
      };
    }).sort((a, b) => b.netEarningCny - a.netEarningCny || b.requestCount - a.requestCount),
    entries,
  };
}

export function formatOperatorReconciliationCsv(stmt: OperatorReconciliationStatement): string {
  return toCsvWithBom(
    ['账目ID', '时间(ISO)', '请求ID', '商家ID', '商家名称', '账户类型', '账户ID', '类型', '跳数(hop)', '金额(CNY)', `积分(${stmt.credits.unitName})`, '备注'],
    stmt.entries.map((e) => [
      e.id, e.createdAtIso, e.requestId ?? '', e.merchantId ?? '', e.merchantName,
      e.accountType, e.accountId, e.kind, e.hop, fmtCny(e.amountCny), e.creditsAmount, e.note,
    ]),
  );
}
