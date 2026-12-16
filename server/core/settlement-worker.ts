import { roundMicroCny } from './billing-chain.js';
import type { RuntimeState } from './runtime-state.js';
import { getBeijingDateKey } from './time.js';
import { IdentityRepository } from '../db/identity-repo.js';
import { LedgerRepository } from '../db/ledger-repo.js';
import {
  getWalletSpendable,
  getWalletSpendableMicro,
  type ChannelVisibility,
  type FlashRepository,
} from '../db/repositories.js';
import {
  PLATFORM_MERCHANT_ID,
  toPlainArray,
  type FlashDatabase,
} from '../db/sqlite.js';

export type SettlementHoldStatus = 'pending' | 'frozen' | 'settled' | 'reversed';

export interface SettlementHoldRecord {
  id: string;
  ledgerEntryId: string;
  requestId: string;
  merchantId: string;
  hop: number;
  amountCny: number;
  status: SettlementHoldStatus;
  createdAt: number;
  maturesAt: number;
  resolvedAt: number | null;
  resolutionNote: string;
}

export interface SettleDueHoldsResult {
  settledHolds: number;
  settledMerchants: number;
  totalSettledCny: number;
}

export interface MerchantSettlementCalendarItem {
  date: string;
  holdCount: number;
  amountCny: number;
}

export interface MerchantSettlementSummary {
  merchantId: string;
  merchantName: string;
  ownerUserId: string;
  ownerWalletId: string | null;
  walletSpendableCny: number | null;
  walletLockedCny: number;
  pendingEarningCny: number;
  frozenEarningCny: number;
  depositBalanceCny: number;
  requiredDepositCny: number;
  settlementDelayDays: number;
  settlementFrozen: boolean;
  reputationScore: number;
  enabledPublicChannelCount: number;
  openComplaintCount: number;
  upcomingCalendar: MerchantSettlementCalendarItem[];
  recentHolds: SettlementHoldRecord[];
}

export class SettlementError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'SettlementError';
  }
}

const MICRO_SCALE = 1_000_000;

function toMicro(val: number): number {
  const m = Math.round(val * MICRO_SCALE);
  return Object.is(m, -0) ? 0 : m;
}

function fromMicro(micro: number): number {
  return micro === 0 ? 0 : micro / MICRO_SCALE;
}

function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

interface HoldRow extends Record<string, unknown> {
  id: string;
  ledger_entry_id: string;
  request_id: string;
  merchant_id: string;
  hop: number;
  amount_cny: number;
  withdrawable_eligible?: number;
  withdrawable_amount_cny?: number;
  funding_source?: string;
  status: string;
  created_at: number;
  matures_at: number;
  resolved_at: number | null;
  resolution_note: string;
}

function mapHoldRow(row: HoldRow): SettlementHoldRecord {
  return {
    id: String(row.id),
    ledgerEntryId: String(row.ledger_entry_id),
    requestId: String(row.request_id),
    merchantId: String(row.merchant_id),
    hop: Number(row.hop ?? 0),
    amountCny: normalizeZero(roundMicroCny(Number(row.amount_cny ?? 0))),
    status:
      row.status === 'frozen' ||
      row.status === 'settled' ||
      row.status === 'reversed'
        ? row.status
        : 'pending',
    createdAt: Number(row.created_at),
    maturesAt: Number(row.matures_at),
    resolvedAt:
      row.resolved_at !== null && row.resolved_at !== undefined
        ? Number(row.resolved_at)
        : null,
    resolutionNote: String(row.resolution_note ?? ''),
  };
}

export class SettlementService {
  private readonly ledgerRepo: LedgerRepository;
  private readonly identityRepo: IdentityRepository;

  constructor(
    private readonly db: FlashDatabase,
    private readonly repo?: FlashRepository,
    identity?: IdentityRepository,
    private readonly runtime?: RuntimeState,
  ) {
    this.ledgerRepo = new LedgerRepository(db);
    this.identityRepo = identity ?? new IdentityRepository(db);
  }

  private invalidateSharedCaches(): void {
    this.db.bumpMembersVersion();
    this.db.invalidateMerchantCache();
    this.repo?.invalidateCaches();
  }

  /**
   * Checks S4-D4 public-channel deposit eligibility:
   * - `mch_platform` and non-public channels (`private`/`invite`/`team`) are exempt.
   * - Disabled channels are exempt until enabled.
   * - Third-party public enabled channels must satisfy `depositBalanceCny >= requiredDepositCny`.
   */
  public checkPublicChannelDeposit(opts: {
    merchantId: string;
    visibility: ChannelVisibility;
    enabled: boolean;
  }): { ok: true } | { ok: false; requiredCny: number; currentCny: number; message: string } {
    if (
      !opts.enabled ||
      opts.visibility !== 'public' ||
      opts.merchantId === PLATFORM_MERCHANT_ID
    ) {
      return { ok: true };
    }
    const merchant = this.identityRepo.getMerchantById(opts.merchantId);
    if (!merchant) {
      return { ok: true };
    }
    const required = normalizeZero(roundMicroCny(merchant.requiredDepositCny));
    const current = normalizeZero(roundMicroCny(merchant.depositBalanceCny));
    if (required <= 0 || current >= required) {
      return { ok: true };
    }
    const perCny = this.db.getSystemSettings().credits.perCny;
    const unitName = this.db.getSystemSettings().credits.unitName;
    const reqCredits = Math.round(required * perCny);
    const curCredits = Math.round(current * perCny);
    return {
      ok: false,
      requiredCny: required,
      currentCny: current,
      message: `上架公开渠道需先质押至少 ${reqCredits.toLocaleString()} ${unitName}保证金（当前已质押 ${curCredits.toLocaleString()} ${unitName}）`,
    };
  }

  /**
   * Batch-settles matured T+7 `pending` settlement holds into each merchant owner's
   * spendable wallet, skipping frozen merchants (`settlement_frozen = 1`).
   */
  public settleDueHolds(
    now = Date.now(),
    batchLimit = 500,
  ): SettleDueHoldsResult {
    if (this.db.singleMerchant) {
      return { settledHolds: 0, settledMerchants: 0, totalSettledCny: 0 };
    }
    const safeNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(batchLimit || 500)));

    const dueRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT h.*, m.owner_user_id, u.wallet_member_id AS owner_wallet_id
           FROM settlement_holds h
           INNER JOIN merchants m ON m.id = h.merchant_id
           LEFT JOIN users u ON u.id = m.owner_user_id
           WHERE h.status = 'pending'
             AND h.matures_at <= ?
             AND m.settlement_frozen = 0
           ORDER BY h.matures_at ASC, h.id ASC
           LIMIT ?`,
        )
        .all(safeNow, safeLimit) as Array<
        HoldRow & { owner_user_id: string; owner_wallet_id: string | null }
      >,
    );

    if (dueRows.length === 0) {
      return { settledHolds: 0, settledMerchants: 0, totalSettledCny: 0 };
    }

    const grouped = new Map<
      string,
      {
        merchantId: string;
        ownerWalletId: string | null;
        holds: Array<{ id: string; micro: number; withdrawableMicro: number }>;
      }
    >();

    for (const row of dueRows) {
      const mId = String(row.merchant_id);
      const micro = toMicro(Number(row.amount_cny ?? 0));
      const withdrawableMicro =
        Number(row.withdrawable_eligible ?? 0) === 1
          ? Math.min(
              micro,
              Math.max(0, toMicro(Number(row.withdrawable_amount_cny ?? 0))),
            )
          : 0;
      let bucket = grouped.get(mId);
      if (!bucket) {
        bucket = {
          merchantId: mId,
          ownerWalletId: row.owner_wallet_id ? String(row.owner_wallet_id) : null,
          holds: [],
        };
        grouped.set(mId, bucket);
      }
      bucket.holds.push({ id: String(row.id), micro, withdrawableMicro });
    }

    let settledHolds = 0;
    let settledMerchants = 0;
    let totalSettledMicro = 0;

    const stmtMarkSettled = this.db.raw.prepare(
      `UPDATE settlement_holds
       SET status = 'settled',
           resolved_at = ?,
           resolution_note = 'T+7 到期自动解冻'
       WHERE id = ? AND status = 'pending'`,
    );
    const stmtDecMerchantPending = this.db.raw.prepare(
      `UPDATE merchants
       SET pending_earning_cny = MAX(0, ROUND(pending_earning_cny - ?, 6)),
           updated_at = ?
       WHERE id = ?`,
    );
    const stmtCheckMember = this.db.raw.prepare(
      'SELECT 1 FROM members WHERE id = ? LIMIT 1',
    );
    const stmtIncMemberEarned = this.db.raw.prepare(
      `UPDATE members
       SET earned_cny = ROUND(earned_cny + ?, 6),
           withdrawable_earned_cny = ROUND(withdrawable_earned_cny + ?, 6),
           updated_at = ?
       WHERE id = ?`,
    );

    this.db.withSavepoint('sp_settle_due_holds', () => {
      for (const bucket of grouped.values()) {
        const actuallySettledIds: string[] = [];
        let settledBucketMicro = 0;
        let settledWithdrawableMicro = 0;
        for (const hold of bucket.holds) {
          const res = stmtMarkSettled.run(safeNow, hold.id);
          if (Number(res.changes) > 0) {
            actuallySettledIds.push(hold.id);
            settledBucketMicro += hold.micro;
            settledWithdrawableMicro += hold.withdrawableMicro;
          }
        }
        if (actuallySettledIds.length === 0) continue;

        const amountCny = normalizeZero(fromMicro(settledBucketMicro));
        const withdrawableCny = normalizeZero(
          fromMicro(settledWithdrawableMicro),
        );
        if (amountCny > 0) {
          const validWallet =
            bucket.ownerWalletId !== null &&
            Boolean(stmtCheckMember.get(bucket.ownerWalletId));
          const note = `T+7 到期自动解冻（${actuallySettledIds.length} 笔订单）`;

          this.ledgerRepo.insertEntries(
            [
              {
                createdAt: safeNow,
                requestId: null,
                accountType: 'merchant_pending',
                accountId: bucket.merchantId,
                kind: 'pending_settle',
                amountCny: normalizeZero(-amountCny),
                merchantId: bucket.merchantId,
                hop: 0,
                note,
              },
              {
                createdAt: safeNow,
                requestId: null,
                accountType: validWallet ? 'wallet' : 'merchant',
                accountId: validWallet
                  ? bucket.ownerWalletId!
                  : bucket.merchantId,
                kind: 'pending_settle',
                amountCny,
                merchantId: bucket.merchantId,
                hop: 0,
                note,
              },
            ],
            { inTransaction: true, now: safeNow },
          );

          stmtDecMerchantPending.run(amountCny, safeNow, bucket.merchantId);
          if (validWallet) {
            stmtIncMemberEarned.run(
              amountCny,
              withdrawableCny,
              safeNow,
              bucket.ownerWalletId!,
            );
          }
          totalSettledMicro += settledBucketMicro;
        }
        settledHolds += actuallySettledIds.length;
        settledMerchants += 1;
      }
    });

    if (settledHolds > 0) {
      this.invalidateSharedCaches();
    }

    return {
      settledHolds,
      settledMerchants,
      totalSettledCny: normalizeZero(fromMicro(totalSettledMicro)),
    };
  }

  /**
   * Locks spendable credits from the merchant owner's wallet into the merchant's
   * deposit account (`wallet -D`, `merchant_deposit +D`).
   */
  public lockMerchantDeposit(opts: {
    merchantId: string;
    amountCny: number;
    note?: string;
    now?: number;
  }): { merchantId: string; depositBalanceCny: number; walletLockedCny: number } {
    const now = opts.now ?? Date.now();
    const amountMicro = Number.isFinite(opts.amountCny)
      ? toMicro(opts.amountCny)
      : 0;
    if (amountMicro <= 0) {
      throw new SettlementError('invalid_amount', '质押金额必须大于 0');
    }
    const amountCny = normalizeZero(fromMicro(amountMicro));

    const merchant = this.identityRepo.getMerchantById(opts.merchantId);
    if (!merchant) {
      throw new SettlementError('not_found', '商家不存在', 404);
    }

    const owner = this.identityRepo.getUserById(merchant.ownerUserId);
    if (!owner || !owner.walletMemberId) {
      throw new SettlementError('wallet_missing', '商家所属账号尚未绑定钱包');
    }

    const note = (opts.note ?? '').trim().slice(0, 300) || '质押商家保证金';
    const ownerWalletId = owner.walletMemberId;

    this.db.withSavepoint('sp_deposit_lock', () => {
      const walletRow = this.db.raw
        .prepare(
          'SELECT id, total_cost_limit_cny, earned_cny, used_cost_cny, locked_cny FROM members WHERE id = ?',
        )
        .get(ownerWalletId) as
        | {
            id: string;
            total_cost_limit_cny: number | null;
            earned_cny: number;
            used_cost_cny: number;
            locked_cny: number;
          }
        | undefined;
      if (!walletRow) {
        throw new SettlementError('wallet_missing', '商家所属钱包不存在');
      }

      const pendingCostCny =
        this.runtime?.getMemberPendingCost(walletRow.id) ?? 0;
      const spendableMicro = getWalletSpendableMicro(
        {
          totalCostLimitCny:
            walletRow.total_cost_limit_cny !== null
              ? Number(walletRow.total_cost_limit_cny)
              : null,
          earnedCny: Number(walletRow.earned_cny ?? 0),
          usedCostCny: Number(walletRow.used_cost_cny ?? 0),
          lockedCny: Number(walletRow.locked_cny ?? 0),
        },
        pendingCostCny,
      );

      if (spendableMicro !== null && spendableMicro < amountMicro) {
        throw new SettlementError(
          'insufficient_balance',
          '钱包可用积分不足（含在途请求预占额度），无法完成保证金质押',
        );
      }

      this.ledgerRepo.insertEntries(
        [
          {
            createdAt: now,
            requestId: null,
            accountType: 'wallet',
            accountId: walletRow.id,
            kind: 'deposit_lock',
            amountCny: normalizeZero(-amountCny),
            merchantId: merchant.id,
            hop: 0,
            note,
          },
          {
            createdAt: now,
            requestId: null,
            accountType: 'merchant_deposit',
            accountId: merchant.id,
            kind: 'deposit_lock',
            amountCny,
            merchantId: merchant.id,
            hop: 0,
            note,
          },
        ],
        { inTransaction: true, now },
      );

      this.db.raw
        .prepare(
          `UPDATE members
           SET locked_cny = ROUND(locked_cny + ?, 6),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, now, walletRow.id);

      this.db.raw
        .prepare(
          `UPDATE merchants
           SET deposit_balance_cny = ROUND(deposit_balance_cny + ?, 6),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, now, merchant.id);
    });

    this.invalidateSharedCaches();
    const updatedMerchant = this.identityRepo.getMerchantById(merchant.id)!;
    const updatedWallet = this.db.raw
      .prepare('SELECT locked_cny FROM members WHERE id = ?')
      .get(ownerWalletId) as { locked_cny: number };

    return {
      merchantId: merchant.id,
      depositBalanceCny: normalizeZero(
        roundMicroCny(updatedMerchant.depositBalanceCny),
      ),
      walletLockedCny: normalizeZero(roundMicroCny(updatedWallet.locked_cny)),
    };
  }

  /**
   * Unlocks merchant deposit back to the owner's spendable wallet
   * (`merchant_deposit -D`, `wallet +D`) after verifying no active disputes or
   * enabled public channel requirements would be violated.
   */
  public unlockMerchantDeposit(opts: {
    merchantId: string;
    amountCny: number;
    note?: string;
    now?: number;
  }): { merchantId: string; depositBalanceCny: number; walletLockedCny: number } {
    const now = opts.now ?? Date.now();
    const amountMicro = Number.isFinite(opts.amountCny)
      ? toMicro(opts.amountCny)
      : 0;
    if (amountMicro <= 0) {
      throw new SettlementError('invalid_amount', '退保金额必须大于 0');
    }
    const amountCny = normalizeZero(fromMicro(amountMicro));

    const merchant = this.identityRepo.getMerchantById(opts.merchantId);
    if (!merchant) {
      throw new SettlementError('not_found', '商家不存在', 404);
    }

    const owner = this.identityRepo.getUserById(merchant.ownerUserId);
    if (!owner || !owner.walletMemberId) {
      throw new SettlementError('wallet_missing', '商家所属账号尚未绑定钱包');
    }

    const ownerWalletId = owner.walletMemberId;
    const note = (opts.note ?? '').trim().slice(0, 300) || '退回商家保证金';

    this.db.withSavepoint('sp_deposit_unlock', () => {
      const freshMerchant = this.identityRepo.getMerchantById(merchant.id);
      if (!freshMerchant) {
        throw new SettlementError('not_found', '商家不存在', 404);
      }
      if (freshMerchant.settlementFrozen) {
        throw new SettlementError(
          'merchant_frozen',
          '该商家处于风控冻结状态，暂不可退回保证金',
        );
      }

      const currentDepositMicro = toMicro(freshMerchant.depositBalanceCny);
      if (amountMicro > currentDepositMicro) {
        throw new SettlementError(
          'insufficient_deposit',
          '退保金额超出当前保证金余额',
        );
      }

      const openComplaints = this.db.raw
        .prepare(
          "SELECT COUNT(*) AS cnt FROM complaints WHERE merchant_id = ? AND status = 'open'",
        )
        .get(freshMerchant.id) as { cnt?: number } | undefined;
      if (Number(openComplaints?.cnt ?? 0) > 0) {
        throw new SettlementError(
          'open_complaints',
          '存在待仲裁客诉工单，结案前不可退回保证金',
        );
      }

      const remainingAfterMicro = currentDepositMicro - amountMicro;
      const requiredDepositMicro = toMicro(freshMerchant.requiredDepositCny);

      const enabledChannelRows = toPlainArray(
        this.db.raw
          .prepare(
            'SELECT id, owner_merchant_id, visibility, upstream_channel_id FROM channels WHERE enabled = 1',
          )
          .all() as Array<{
          id: string;
          owner_merchant_id: string;
          visibility: string;
          upstream_channel_id: string | null;
        }>,
      );
      const enabledById = new Map(
        enabledChannelRows.map((ch) => [String(ch.id), ch]),
      );
      let hasRequiredPublicSupply = false;
      for (const ch of enabledChannelRows) {
        if (
          String(ch.owner_merchant_id) === freshMerchant.id &&
          String(ch.visibility) === 'public'
        ) {
          hasRequiredPublicSupply = true;
          break;
        }
        if (String(ch.visibility) === 'public' && ch.upstream_channel_id) {
          const visited = new Set<string>([String(ch.id)]);
          let cur: (typeof enabledChannelRows)[number] | undefined = ch;
          let depth = 1;
          while (cur?.upstream_channel_id && depth < 5) {
            const parentId = String(cur.upstream_channel_id);
            if (visited.has(parentId)) break;
            const parent = enabledById.get(parentId);
            if (!parent) break;
            visited.add(parentId);
            cur = parent;
            depth += 1;
          }
          if (
            cur &&
            !cur.upstream_channel_id &&
            String(cur.owner_merchant_id) === freshMerchant.id
          ) {
            hasRequiredPublicSupply = true;
            break;
          }
        }
      }
      if (
        freshMerchant.id !== PLATFORM_MERCHANT_ID &&
        hasRequiredPublicSupply &&
        remainingAfterMicro < requiredDepositMicro
      ) {
        throw new SettlementError(
          'public_channel_active',
          '名下仍有启用中的公开渠道（或下游公开转卖链依赖本店铺根通道），退保后保证金不可低于最低门槛（请先停用相关渠道）',
        );
      }

      // Check ALL outstanding T+7 settlement holds + in-flight runtime reservations in integer micro-CNY,
      // covering worst-case 3x punitive fraud compensation liability per order (capped by maxSingleCompensationCny).
      const maxSingleCompMicro = Math.max(
        0,
        toMicro(this.db.getSystemSettings().verification.maxSingleCompensationCny),
      );
      const unsettledHoldRows = toPlainArray(
        this.db.raw
          .prepare(
            `SELECT h.amount_cny AS hold_cny, COALESCE(l.cost_cny, h.amount_cny) AS order_cny
             FROM settlement_holds h
             LEFT JOIN request_logs l ON l.id = h.request_id
             WHERE h.merchant_id = ? AND h.status IN ('pending', 'frozen')`,
          )
          .all(freshMerchant.id) as Array<{
          hold_cny: number;
          order_cny: number;
        }>,
      );
      const unsettledHoldCount = unsettledHoldRows.length;
      let unsettledExposureMicro = 0;
      for (const r of unsettledHoldRows) {
        const holdMicro = Math.max(0, toMicro(Number(r.hold_cny ?? 0)));
        const orderMicro = Math.max(holdMicro, toMicro(Number(r.order_cny ?? 0)));
        const fraudSlashCapMicro =
          maxSingleCompMicro > 0
            ? Math.min(3 * orderMicro, maxSingleCompMicro)
            : 0;
        unsettledExposureMicro += Math.max(holdMicro, fraudSlashCapMicro);
      }

      let activeChannelRequests =
        this.runtime?.getMerchantActiveRequests(freshMerchant.id) ?? 0;
      if (this.runtime) {
        const merchantChannelIds = this.db.raw
          .prepare('SELECT id FROM channels WHERE owner_merchant_id = ?')
          .all(freshMerchant.id) as Array<{ id: string }>;
        for (const ch of merchantChannelIds) {
          activeChannelRequests += this.runtime.getActiveCount(String(ch.id));
        }
      }
      const merchantPendingMicro =
        this.runtime?.getMerchantPendingMicro(freshMerchant.id) ?? 0;
      const inFlightExposureMicro =
        merchantPendingMicro > 0
          ? Math.max(
              merchantPendingMicro,
              maxSingleCompMicro > 0
                ? Math.min(
                    3 * merchantPendingMicro,
                    Math.max(1, activeChannelRequests) * maxSingleCompMicro,
                  )
                : merchantPendingMicro,
            )
          : 0;

      if (
        unsettledHoldCount > 0 ||
        activeChannelRequests > 0 ||
        merchantPendingMicro > 0
      ) {
        const minHoldFloorMicro = Math.max(
          requiredDepositMicro,
          unsettledExposureMicro + inFlightExposureMicro,
        );
        const violatesFloor =
          minHoldFloorMicro > 0
            ? remainingAfterMicro < minHoldFloorMicro
            : remainingAfterMicro < currentDepositMicro;
        if (violatesFloor) {
          throw new SettlementError(
            'holds_pending',
            '仍有未满 7 天观察期的待结算订单或在途请求，需保留足额保证金待结算完成后退回',
          );
        }
      }

      this.ledgerRepo.insertEntries(
        [
          {
            createdAt: now,
            requestId: null,
            accountType: 'merchant_deposit',
            accountId: merchant.id,
            kind: 'deposit_unlock',
            amountCny: normalizeZero(-amountCny),
            merchantId: merchant.id,
            hop: 0,
            note,
          },
          {
            createdAt: now,
            requestId: null,
            accountType: 'wallet',
            accountId: ownerWalletId,
            kind: 'deposit_unlock',
            amountCny,
            merchantId: merchant.id,
            hop: 0,
            note,
          },
        ],
        { inTransaction: true, now },
      );

      this.db.raw
        .prepare(
          `UPDATE merchants
           SET deposit_balance_cny = MAX(0, ROUND(deposit_balance_cny - ?, 6)),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, now, merchant.id);

      this.db.raw
        .prepare(
          `UPDATE members
           SET locked_cny = MAX(0, ROUND(locked_cny - ?, 6)),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, now, ownerWalletId);
    });

    this.invalidateSharedCaches();
    const updatedMerchant = this.identityRepo.getMerchantById(merchant.id)!;
    const updatedWallet = this.db.raw
      .prepare('SELECT locked_cny FROM members WHERE id = ?')
      .get(owner.walletMemberId) as { locked_cny: number } | undefined;

    return {
      merchantId: merchant.id,
      depositBalanceCny: normalizeZero(
        roundMicroCny(updatedMerchant.depositBalanceCny),
      ),
      walletLockedCny: normalizeZero(
        roundMicroCny(Number(updatedWallet?.locked_cny ?? 0)),
      ),
    };
  }

  public getMerchantSettlementSummary(
    merchantId: string,
    now = Date.now(),
  ): MerchantSettlementSummary | undefined {
    const merchant = this.identityRepo.getMerchantById(merchantId);
    if (!merchant) return undefined;

    const owner = this.identityRepo.getUserById(merchant.ownerUserId);
    const ownerWalletId = owner?.walletMemberId ?? null;
    let walletSpendableCny: number | null = null;
    let walletLockedCny = 0;

    if (ownerWalletId) {
      const walletRow = this.db.raw
        .prepare(
          'SELECT total_cost_limit_cny, earned_cny, used_cost_cny, locked_cny FROM members WHERE id = ?',
        )
        .get(ownerWalletId) as
        | {
            total_cost_limit_cny: number | null;
            earned_cny: number;
            used_cost_cny: number;
            locked_cny: number;
          }
        | undefined;
      if (walletRow) {
        walletLockedCny = normalizeZero(
          roundMicroCny(Number(walletRow.locked_cny ?? 0)),
        );
        walletSpendableCny = getWalletSpendable(
          {
            totalCostLimitCny:
              walletRow.total_cost_limit_cny !== null
                ? Number(walletRow.total_cost_limit_cny)
                : null,
            earnedCny: Number(walletRow.earned_cny ?? 0),
            usedCostCny: Number(walletRow.used_cost_cny ?? 0),
            lockedCny: walletLockedCny,
          },
          this.runtime?.getMemberPendingCost(ownerWalletId) ?? 0,
        );
      }
    }

    const frozenRow = this.db.raw
      .prepare(
        "SELECT COALESCE(SUM(amount_cny), 0) AS total FROM settlement_holds WHERE merchant_id = ? AND status = 'frozen'",
      )
      .get(merchantId) as { total?: number } | undefined;

    const pubChRow = this.db.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM channels WHERE owner_merchant_id = ? AND visibility = 'public' AND enabled = 1",
      )
      .get(merchantId) as { cnt?: number } | undefined;

    const openCompRow = this.db.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM complaints WHERE merchant_id = ? AND status = 'open'",
      )
      .get(merchantId) as { cnt?: number } | undefined;

    const pendingRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM settlement_holds
           WHERE merchant_id = ? AND status = 'pending'
           ORDER BY matures_at ASC`,
        )
        .all(merchantId) as HoldRow[],
    );

    const calMap = new Map<string, { count: number; micro: number }>();
    for (const r of pendingRows) {
      const date = getBeijingDateKey(Number(r.matures_at || now));
      const cur = calMap.get(date) ?? { count: 0, micro: 0 };
      cur.count += 1;
      cur.micro += toMicro(Number(r.amount_cny ?? 0));
      calMap.set(date, cur);
    }

    const upcomingCalendar: MerchantSettlementCalendarItem[] = Array.from(
      calMap.entries(),
    )
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, v]) => ({
        date,
        holdCount: v.count,
        amountCny: normalizeZero(fromMicro(v.micro)),
      }));

    const recentRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM settlement_holds
           WHERE merchant_id = ?
           ORDER BY created_at DESC
           LIMIT 30`,
        )
        .all(merchantId) as HoldRow[],
    );

    return {
      merchantId: merchant.id,
      merchantName: merchant.name,
      ownerUserId: merchant.ownerUserId,
      ownerWalletId,
      walletSpendableCny,
      walletLockedCny,
      pendingEarningCny: normalizeZero(roundMicroCny(merchant.pendingEarningCny)),
      frozenEarningCny: normalizeZero(
        roundMicroCny(Number(frozenRow?.total ?? 0)),
      ),
      depositBalanceCny: normalizeZero(roundMicroCny(merchant.depositBalanceCny)),
      requiredDepositCny: normalizeZero(
        roundMicroCny(merchant.requiredDepositCny),
      ),
      settlementDelayDays: merchant.settlementDelayDays,
      settlementFrozen: merchant.settlementFrozen,
      reputationScore: merchant.reputationScore,
      enabledPublicChannelCount: Number(pubChRow?.cnt ?? 0),
      openComplaintCount: Number(openCompRow?.cnt ?? 0),
      upcomingCalendar,
      recentHolds: recentRows.map(mapHoldRow),
    };
  }
}
