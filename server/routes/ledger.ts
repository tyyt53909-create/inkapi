import { Hono } from 'hono';
import { roundMicroCny } from '../core/billing-chain.js';
import {
  InvalidLedgerEntryError,
  LedgerRepository,
  VALID_LEDGER_ACCOUNT_TYPES,
  VALID_LEDGER_ENTRY_KINDS,
  type LedgerAccountType,
  type LedgerEntryKind,
} from '../db/ledger-repo.js';
import type { FlashDatabase } from '../db/sqlite.js';

export interface LedgerRouteDeps {
  db: FlashDatabase;
  ledgerRepo?: LedgerRepository;
}

function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

function parseTimestampParam(
  raw: string | undefined,
): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) {
    return { ok: true, value: Math.floor(asNum) };
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return { ok: true, value: Math.floor(parsedDate) };
  }
  return { ok: false };
}

export function createLedgerRoutes(deps: LedgerRouteDeps): Hono {
  const router = new Hono();
  const ledgerRepo = deps.ledgerRepo ?? new LedgerRepository(deps.db);

  if (deps.db.singleMerchant) {
    router.get('/legacy-holds', (c) => {
      const { raw } = deps.db;
      // Balances may overlap the pending entries. Report independently, never add them.
      return c.json({
        settlements: raw.prepare(`
          SELECT merchant_id AS merchantId, status, COUNT(*) AS entries,
                 SUM(ROUND(amount_cny * 1000000)) AS amountMicroCny
          FROM settlement_holds WHERE status IN ('pending', 'frozen')
          GROUP BY merchant_id, status ORDER BY merchant_id, status`).all(),
        wallets: raw.prepare(`
          SELECT id AS memberId, locked_cny AS lockedCny, withdrawal_locked_cny AS withdrawalLockedCny
          FROM members WHERE locked_cny <> 0 OR withdrawal_locked_cny <> 0 ORDER BY id`).all(),
        withdrawals: raw.prepare(`
          SELECT id, merchant_id AS merchantId, status, amount_micro_cny AS amountMicroCny
          FROM withdrawal_requests WHERE status IN ('pending_review', 'approved_processing')
          ORDER BY created_at, id`).all(),
        deposits: raw.prepare(`
          SELECT id AS merchantId, deposit_balance_cny AS depositCny
          FROM merchants WHERE deposit_balance_cny <> 0 ORDER BY id`).all(),
      });
    });
  }

  router.get('/', (c) => {
    const rawAccountType = c.req.query('account_type')?.trim();
    let accountType: LedgerAccountType | undefined;
    if (rawAccountType) {
      if (!VALID_LEDGER_ACCOUNT_TYPES.has(rawAccountType as LedgerAccountType)) {
        return c.json(
          { error: 'invalid_request', message: '无效的账户类型 account_type' },
          400,
        );
      }
      accountType = rawAccountType as LedgerAccountType;
    }

    const rawKind = c.req.query('kind')?.trim();
    let kind: LedgerEntryKind | undefined;
    if (rawKind) {
      if (!VALID_LEDGER_ENTRY_KINDS.has(rawKind as LedgerEntryKind)) {
        return c.json(
          { error: 'invalid_request', message: '无效的流水类型 kind' },
          400,
        );
      }
      kind = rawKind as LedgerEntryKind;
    }

    const accountId = c.req.query('account_id')?.trim() || undefined;
    const merchantId = c.req.query('merchant_id')?.trim() || undefined;
    const requestId = c.req.query('request_id')?.trim() || undefined;

    const fromParsed = parseTimestampParam(c.req.query('from'));
    if (!fromParsed.ok) {
      return c.json(
        { error: 'invalid_request', message: '无效的起始时间 from' },
        400,
      );
    }
    const toParsed = parseTimestampParam(c.req.query('to'));
    if (!toParsed.ok) {
      return c.json(
        { error: 'invalid_request', message: '无效的结束时间 to' },
        400,
      );
    }

    const rawPageSize = c.req.query('pageSize')?.trim();
    const rawLimit = c.req.query('limit')?.trim();
    let pageSize = 50;
    if (rawPageSize) {
      const n = Number(rawPageSize);
      if (!Number.isFinite(n) || n < 1) {
        return c.json(
          { error: 'invalid_request', message: '无效的分页大小 pageSize' },
          400,
        );
      }
      pageSize = Math.min(500, Math.max(1, Math.floor(n)));
    } else if (rawLimit) {
      const n = Number(rawLimit);
      if (!Number.isFinite(n) || n < 1) {
        return c.json(
          { error: 'invalid_request', message: '无效的分页大小 limit' },
          400,
        );
      }
      pageSize = Math.min(500, Math.max(1, Math.floor(n)));
    }

    const rawPage = c.req.query('page')?.trim();
    const rawOffset = c.req.query('offset')?.trim();
    let page = 1;
    let offset = 0;
    if (rawPage) {
      const n = Number(rawPage);
      if (!Number.isFinite(n) || n < 1) {
        return c.json(
          { error: 'invalid_request', message: '无效的页码 page' },
          400,
        );
      }
      page = Math.floor(n);
      offset = (page - 1) * pageSize;
    } else if (rawOffset) {
      const n = Number(rawOffset);
      if (!Number.isFinite(n) || n < 0) {
        return c.json(
          { error: 'invalid_request', message: '无效的偏移量 offset' },
          400,
        );
      }
      offset = Math.floor(n);
      page = Math.floor(offset / pageSize) + 1;
    }

    try {
      const result = ledgerRepo.queryEntries({
        accountType,
        accountId,
        merchantId,
        requestId,
        kind,
        fromMs: fromParsed.value,
        toMs: toParsed.value,
        limit: pageSize,
        offset,
      });

      return c.json({
        entries: result.items,
        total: result.total,
        page,
        pageSize: result.limit,
      });
    } catch (err) {
      if (err instanceof InvalidLedgerEntryError) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }
  });

  router.get('/summary', (c) => {
    const rawDays = c.req.query('days')?.trim();
    let days = 7;
    if (rawDays !== undefined && rawDays !== '') {
      const n = Number(rawDays);
      if (!Number.isFinite(n) || n <= 0) {
        return c.json(
          { error: 'invalid_request', message: '无效的天数 days' },
          400,
        );
      }
      days = Math.min(365, Math.max(1, Math.round(n)));
    }

    const summary = ledgerRepo.getSummary({ days });

    // Note: platform_adjust entries (key price_multiplier discounts/markups per D11)
    // are platform-level adjustments with merchant_id = NULL, so they are reported in
    // top-level platformAdjustCny and intentionally excluded from byMerchant rows.
    return c.json({
      days,
      userChargeCny: normalizeZero(
        roundMicroCny(-summary.totals.usageChargeCny),
      ),
      merchantEarningCny: summary.totals.merchantEarningCny,
      platformCommissionCny: summary.totals.platformCommissionCny,
      platformAdjustCny: summary.totals.platformAdjustCny,
      byMerchant: summary.byMerchant.map((m) => ({
        merchantId: m.merchantId,
        merchantName: m.merchantName ?? '',
        earningCny: m.merchantEarningCny,
        commissionCny: m.platformCommissionCny,
        requests: m.requestCount,
      })),
    });
  });

  return router;
}
