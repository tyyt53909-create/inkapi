import crypto from 'node:crypto';
import { roundMicroCny } from '../../core/billing-chain.js';
import {
  cnyMicroToCreditsMicroWithTail,
  creditsPerCnyToMicro,
} from '../../core/credits/units.js';
import { getCreditsRepository } from '../credits-repo.js';
import {
  buildCacheStats,
  computeCacheHitRate,
  loadCacheSparklines,
} from '../../core/cache-stats.js';
import { roundCny } from '../../core/pricing.js';
import { getBeijingDayStartMs } from '../../core/time.js';
import { toPlainArray, toPlainObject } from '../sqlite.js';
import type { RepositoryContext } from './context.js';
import {
  buildQuotaAdjustmentRecord,
  cleanSourceTypeList,
  cleanStringList,
  cloneMember,
  getWalletSpendable,
  insertQuotaAdjustmentRow,
  mapMemberRow,
  mapQuotaAdjustmentRow,
  normalizeAdjustmentNote,
  normalizeZero,
  resolveLoggedRowCost,
  toMicroCnyInt,
} from './helpers.js';
import {
  InvalidUsageAdjustmentError,
  type AdjustUsageInput,
  type CreateMemberInput,
  type ListQuotaAdjustmentsOptions,
  type MemberRecord,
  type MemberRow,
  type PublicMemberView,
  type QuotaAdjustmentRecord,
  type QuotaAdjustmentRow,
  type TodayMemberUsageCacheEntry,
  type UpdateMemberInput,
} from './types.js';

export class MembersRepo {
  constructor(private readonly ctx: RepositoryContext) {}

  public ensureMembersCache(): Map<string, MemberRecord> {
    const currentVersion = this.ctx.db.getMembersVersion();
    if (
      !this.ctx.cachedMembersById ||
      this.ctx.cachedMembersVersion !== currentVersion
    ) {
      const rows = toPlainArray(
        this.ctx.db.raw
          .prepare('SELECT * FROM members ORDER BY created_at DESC')
          .all() as MemberRow[],
      );
      const map = new Map<string, MemberRecord>();
      for (const row of rows) {
        const rec = mapMemberRow(row);
        map.set(rec.id, rec);
      }
      this.ctx.cachedMembersById = map;
      this.ctx.cachedMembersVersion = currentVersion;
    }
    return this.ctx.cachedMembersById;
  }

  public listMembers(): MemberRecord[] {
    return Array.from(this.ensureMembersCache().values()).map((m) =>
      cloneMember(m),
    );
  }

  public getMemberById(id: string): MemberRecord | undefined {
    const found = this.ensureMembersCache().get(id);
    return found ? cloneMember(found) : undefined;
  }

  public getMemberByName(name: string): MemberRecord | undefined {
    const target = name.trim();
    if (!target) return undefined;
    for (const m of this.ensureMembersCache().values()) {
      if (m.name === target) return cloneMember(m);
    }
    return undefined;
  }

  public createMember(input: CreateMemberInput): MemberRecord {
    const id = `mem_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const allowedGroups = cleanStringList(input.allowedGroups);
    const allowedModels = cleanStringList(input.allowedModels);
    const allowedSourceTypes = cleanSourceTypeList(input.allowedSourceTypes);
    const initialTotalLimit =
      input.totalCostLimitCny !== undefined && input.totalCostLimitCny !== null
        ? normalizeZero(roundMicroCny(input.totalCostLimitCny))
        : null;

    this.ctx.db.withSavepoint('sp_create_member', () => {
      this.ctx.db.raw
        .prepare(
          `INSERT INTO members (
            id, name, enabled, daily_cost_limit_cny, total_cost_limit_cny,
            monthly_cost_limit_cny,
            enforce_daily_cost_limit, enforce_total_cost_limit,
            enforce_monthly_cost_limit,
            rpm_limit, tpm_limit,
            used_cost_cny, used_tokens, used_requests,
            allowed_groups_json, allowed_models_json, allowed_source_types_json, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name.trim(),
          input.enabled === false ? 0 : 1,
          input.dailyCostLimitCny ?? null,
          initialTotalLimit,
          input.monthlyCostLimitCny ?? null,
          input.enforceDailyCostLimit ? 1 : 0,
          input.enforceTotalCostLimit === false ? 0 : 1,
          input.enforceMonthlyCostLimit ? 1 : 0,
          input.rpmLimit ?? null,
          input.tpmLimit ?? null,
          JSON.stringify(allowedGroups),
          JSON.stringify(allowedModels),
          JSON.stringify(allowedSourceTypes),
          (input.notes ?? '').trim(),
          now,
          now,
        );

      const creditsRepo = getCreditsRepository(this.ctx.db);
      creditsRepo.ensureWalletAccountRow(id, {
        unlimited: initialTotalLimit === null,
        now,
      });

      if (initialTotalLimit !== null && initialTotalLimit > 0) {
        const noteText = '初始化成员钱包总额度';
        this.ctx.ledgerRepo.insertEntries(
          [
            {
              createdAt: now,
              requestId: null,
              accountType: 'wallet',
              accountId: id,
              kind: 'adjust',
              amountCny: initialTotalLimit,
              merchantId: null,
              hop: 0,
              note: noteText,
            },
            {
              createdAt: now,
              requestId: null,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'adjust',
              amountCny: normalizeZero(-initialTotalLimit),
              merchantId: null,
              hop: 0,
              note: noteText,
            },
          ],
          { inTransaction: true, now },
        );
        const creditCfg = this.ctx.db.getSystemSettings().credits;
        const rateMicro = creditsPerCnyToMicro(creditCfg.rechargeCreditsPerCny);
        const initMicroCny = toMicroCnyInt(initialTotalLimit);
        const initCredits = cnyMicroToCreditsMicroWithTail(
          initMicroCny,
          rateMicro,
          creditCfg.roundingMode,
        );
        if (initCredits.creditsMicro > 0) {
          creditsRepo.creditWalletCreditsInTransaction({
            memberId: id,
            bucket: 'paid',
            creditsMicro: initCredits.creditsMicro,
            refType: 'manual_adjust',
            refId: `init_${id}`,
            idempotencyKey: `member_init:${id}`,
            cashCurrency: 'CNY',
            cashAmountMicroCny: initMicroCny,
            rateVersion: creditCfg.rateVersion,
            creditsPerCnyMicro: rateMicro,
            note: noteText,
            now,
          });
        }
      }
    });

    this.ctx.cachedMembersById = null;
    this.ctx.db.bumpMembersVersion();
    this.ctx.logRevision += 1;
    return this.getMemberById(id)!;
  }

  public updateMember(
    id: string,
    input: UpdateMemberInput,
    options?: { pendingCostCny?: number; actorUserId?: string | null },
  ): MemberRecord | undefined {
    const existing = this.getMemberById(id);
    if (!existing) return undefined;

    const now = Date.now();
    const nextAllowedGroups =
      input.allowedGroups !== undefined
        ? cleanStringList(input.allowedGroups)
        : existing.allowedGroups;
    const nextAllowedModels =
      input.allowedModels !== undefined
        ? cleanStringList(input.allowedModels)
        : existing.allowedModels;
    const nextAllowedSourceTypes =
      input.allowedSourceTypes !== undefined
        ? cleanSourceTypeList(input.allowedSourceTypes)
        : existing.allowedSourceTypes;
    const nextTotalLimit =
      input.totalCostLimitCny !== undefined
        ? input.totalCostLimitCny === null
          ? null
          : normalizeZero(roundMicroCny(input.totalCostLimitCny))
        : existing.totalCostLimitCny;

    const pendingMicro = toMicroCnyInt(Math.max(0, options?.pendingCostCny ?? 0));
    const earnedMicro = toMicroCnyInt(existing.earnedCny);
    const earnedPositiveMicro = Math.max(0, earnedMicro);
    const lockedMicro = toMicroCnyInt(existing.lockedCny);
    const usedMicro = toMicroCnyInt(existing.usedCostCny);

    if (nextTotalLimit !== null) {
      const nextTotalMicro = toMicroCnyInt(nextTotalLimit);
      if (nextTotalMicro + earnedPositiveMicro < lockedMicro) {
        throw new InvalidUsageAdjustmentError(
          '总费用上限不可低于当前已质押锁定的保证金金额',
        );
      }
      const prevPrincipalMicro =
        existing.totalCostLimitCny !== null
          ? toMicroCnyInt(existing.totalCostLimitCny)
          : Number.POSITIVE_INFINITY;
      if (
        nextTotalMicro < prevPrincipalMicro &&
        nextTotalMicro + earnedMicro <
          usedMicro + lockedMicro + pendingMicro
      ) {
        throw new InvalidUsageAdjustmentError(
          '总费用上限不可低于当前已消费、历史欠款与质押锁定金额之和',
        );
      }
    }

    const totalLimitChanged = nextTotalLimit !== existing.totalCostLimitCny;
    const principalDelta = normalizeZero(
      roundMicroCny((nextTotalLimit ?? 0) - (existing.totalCostLimitCny ?? 0)),
    );
    const adjustment = totalLimitChanged
      ? buildQuotaAdjustmentRecord({
          now,
          targetType: 'member',
          targetId: existing.id,
          targetName:
            input.name !== undefined ? input.name.trim() : existing.name,
          input: {
            actorUserId: options?.actorUserId ?? null,
            note: '编辑成员总额度上限',
          },
          beforeTotalLimitCny: existing.totalCostLimitCny,
          afterTotalLimitCny: nextTotalLimit,
          beforeUsedCostCny: existing.usedCostCny,
          afterUsedCostCny: existing.usedCostCny,
        })
      : null;

    this.ctx.db.withSavepoint('sp_update_member', () => {
      this.ctx.db.raw
        .prepare(
          `UPDATE members SET
            name = ?,
            enabled = ?,
            daily_cost_limit_cny = ?,
            total_cost_limit_cny = ?,
            monthly_cost_limit_cny = ?,
            enforce_daily_cost_limit = ?,
            enforce_total_cost_limit = ?,
            enforce_monthly_cost_limit = ?,
            rpm_limit = ?,
            tpm_limit = ?,
            allowed_groups_json = ?,
            allowed_models_json = ?,
            allowed_source_types_json = ?,
            notes = ?,
            updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.name !== undefined ? input.name.trim() : existing.name,
          input.enabled !== undefined
            ? input.enabled
              ? 1
              : 0
            : existing.enabled
              ? 1
              : 0,
          input.dailyCostLimitCny !== undefined
            ? input.dailyCostLimitCny
            : existing.dailyCostLimitCny,
          nextTotalLimit,
          input.monthlyCostLimitCny !== undefined
            ? input.monthlyCostLimitCny
            : existing.monthlyCostLimitCny,
          input.enforceDailyCostLimit !== undefined
            ? input.enforceDailyCostLimit
              ? 1
              : 0
            : existing.enforceDailyCostLimit
              ? 1
              : 0,
          input.enforceTotalCostLimit !== undefined
            ? input.enforceTotalCostLimit
              ? 1
              : 0
            : existing.enforceTotalCostLimit
              ? 1
              : 0,
          input.enforceMonthlyCostLimit !== undefined
            ? input.enforceMonthlyCostLimit
              ? 1
              : 0
            : existing.enforceMonthlyCostLimit
              ? 1
              : 0,
          input.rpmLimit !== undefined ? input.rpmLimit : existing.rpmLimit,
          input.tpmLimit !== undefined ? input.tpmLimit : existing.tpmLimit,
          JSON.stringify(nextAllowedGroups),
          JSON.stringify(nextAllowedModels),
          JSON.stringify(nextAllowedSourceTypes),
          input.notes !== undefined ? input.notes.trim() : existing.notes,
          now,
          id,
        );

      if (adjustment) {
        insertQuotaAdjustmentRow(this.ctx.db, adjustment);
      }
      if (principalDelta !== 0) {
        const noteText = '编辑成员总额度上限';
        this.ctx.ledgerRepo.insertEntries(
          [
            {
              createdAt: now,
              requestId: null,
              accountType: 'wallet',
              accountId: existing.id,
              kind: 'adjust',
              amountCny: principalDelta,
              merchantId: null,
              hop: 0,
              note: noteText,
            },
            {
              createdAt: now,
              requestId: null,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'adjust',
              amountCny: normalizeZero(-principalDelta),
              merchantId: null,
              hop: 0,
              note: noteText,
            },
          ],
          { inTransaction: true, now },
        );
      }
    });

    this.ctx.cachedMembersById = null;
    this.ctx.db.bumpMembersVersion();
    this.ctx.db.invalidateMerchantCache();
    this.ctx.logRevision += 1;
    if (principalDelta > 0) {
      this.ctx.onWalletRecovered?.(id);
    }
    return this.getMemberById(id);
  }

  public deleteMember(id: string): boolean {
    const now = Date.now();
    const deleted = this.ctx.db.withSavepoint('sp_delete_member', () => {
      this.ctx.db.raw
        .prepare(
          `UPDATE api_keys
           SET member_id = NULL,
               enabled = CASE
                 WHEN owner_user_id IS NOT NULL AND EXISTS (
                   SELECT 1 FROM users u
                   WHERE u.id = api_keys.owner_user_id AND u.role = 'user'
                 ) THEN 0
                 ELSE enabled
               END
           WHERE member_id = ?`,
        )
        .run(id);
      this.ctx.db.raw
        .prepare(
          'UPDATE users SET wallet_member_id = NULL, updated_at = ? WHERE wallet_member_id = ?',
        )
        .run(now, id);
      this.ctx.db.raw
        .prepare(
          "DELETE FROM channel_team_grants WHERE target_type = 'wallet' AND target_id = ?",
        )
        .run(id);
      this.ctx.db.raw
        .prepare(
          'UPDATE channel_invite_grants SET wallet_member_id = NULL WHERE wallet_member_id = ?',
        )
        .run(id);
      const result = this.ctx.db.raw
        .prepare('DELETE FROM members WHERE id = ?')
        .run(id);
      return Number(result.changes) > 0;
    });

    this.ctx.cachedMembersById = null;
    this.ctx.db.bumpMembersVersion();
    this.ctx.db.invalidateMerchantCache();
    this.ctx.db.invalidateChannelAccessCache();
    this.ctx.cachedApiKeysByHash.clear();
    this.ctx.cachedApiKeysById.clear();
    this.ctx.memberTodayUsageCache.delete(id);
    this.ctx.logRevision += 1;
    return deleted;
  }

  public listQuotaAdjustments(
    options?: ListQuotaAdjustmentsOptions,
  ): QuotaAdjustmentRecord[] {
    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    if (
      options?.targetType === 'api_key' ||
      options?.targetType === 'member'
    ) {
      whereClauses.push('target_type = ?');
      params.push(options.targetType);
    }

    const trimmedTargetId = options?.targetId?.trim();
    if (trimmedTargetId) {
      whereClauses.push('target_id = ?');
      params.push(trimmedTargetId);
    }

    const rawLimit = options?.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
        : 50;

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const rows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT * FROM quota_adjustments
           ${whereSql}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(...params, limit) as QuotaAdjustmentRow[],
    );

    return rows.map((row) => mapQuotaAdjustmentRow(row));
  }

  public adjustMemberUsageWithRecord(
    id: string,
    input: AdjustUsageInput,
    options?: { pendingCostCny?: number },
  ):
    | { member: MemberRecord; adjustment: QuotaAdjustmentRecord | null }
    | undefined {
    const existing = this.getMemberById(id);
    if (!existing) return undefined;

    const now = Date.now();
    let nextTotalLimit = existing.totalCostLimitCny;
    if (
      typeof input.addTotalLimitCny === 'number' &&
      Number.isFinite(input.addTotalLimitCny) &&
      input.addTotalLimitCny !== 0
    ) {
      if (existing.totalCostLimitCny === null && input.addTotalLimitCny < 0) {
        throw new InvalidUsageAdjustmentError(
          '未设置总额度上限时无法执行扣减',
        );
      }
      nextTotalLimit = Math.max(
        0,
        roundMicroCny((existing.totalCostLimitCny ?? 0) + input.addTotalLimitCny),
      );
    }

    let nextUsedCost = existing.usedCostCny;
    let nextUsedTokens = existing.usedTokens;
    let nextUsedRequests = existing.usedRequests;

    if (input.resetUsed) {
      nextUsedCost = 0;
      nextUsedTokens = 0;
      nextUsedRequests = 0;
    }
    if (
      typeof input.setUsedCostCny === 'number' &&
      Number.isFinite(input.setUsedCostCny)
    ) {
      nextUsedCost = Math.max(0, roundMicroCny(input.setUsedCostCny));
    }
    if (
      typeof input.addUsedCostCny === 'number' &&
      Number.isFinite(input.addUsedCostCny) &&
      input.addUsedCostCny !== 0
    ) {
      nextUsedCost = Math.max(
        0,
        roundMicroCny(nextUsedCost + input.addUsedCostCny),
      );
    }

    if (nextTotalLimit !== null) {
      const nextTotalMicro = toMicroCnyInt(nextTotalLimit);
      const nextUsedMicro = toMicroCnyInt(nextUsedCost);
      const earnedMicro = toMicroCnyInt(existing.earnedCny);
      const earnedPositiveMicro = Math.max(0, earnedMicro);
      const lockedMicro = toMicroCnyInt(existing.lockedCny);
      const pendingMicro = toMicroCnyInt(
        Math.max(0, options?.pendingCostCny ?? 0),
      );

      if (
        existing.totalCostLimitCny !== null &&
        nextTotalMicro < toMicroCnyInt(existing.totalCostLimitCny) &&
        nextTotalMicro + earnedPositiveMicro < lockedMicro
      ) {
        throw new InvalidUsageAdjustmentError(
          '总额度调整后不可低于当前已质押锁定的保证金金额',
        );
      }

      const prevNetPrincipalMicro =
        existing.totalCostLimitCny !== null
          ? toMicroCnyInt(existing.totalCostLimitCny) -
            toMicroCnyInt(existing.usedCostCny)
          : Number.POSITIVE_INFINITY;
      const nextNetPrincipalMicro = nextTotalMicro - nextUsedMicro;
      if (
        nextNetPrincipalMicro < prevNetPrincipalMicro &&
        nextTotalMicro + earnedMicro <
          nextUsedMicro + lockedMicro + pendingMicro
      ) {
        throw new InvalidUsageAdjustmentError(
          '额度调整后可用余额不能低于 0（已含已消费、历史欠款与质押锁定金额）',
        );
      }
    }

    const adjustment = buildQuotaAdjustmentRecord({
      now,
      targetType: 'member',
      targetId: existing.id,
      targetName: existing.name,
      input,
      beforeTotalLimitCny: existing.totalCostLimitCny,
      afterTotalLimitCny: nextTotalLimit,
      beforeUsedCostCny: existing.usedCostCny,
      afterUsedCostCny: nextUsedCost,
    });

    this.ctx.db.withSavepoint('sp_adjust_member_usage', () => {
      this.ctx.db.raw
        .prepare(
          `UPDATE members SET
            total_cost_limit_cny = ?,
            used_cost_cny = ?,
            used_tokens = ?,
            used_requests = ?,
            updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTotalLimit,
          nextUsedCost,
          nextUsedTokens,
          nextUsedRequests,
          now,
          id,
        );

      if (adjustment) {
        insertQuotaAdjustmentRow(this.ctx.db, adjustment);
        const beforePrincipal = adjustment.beforeTotalLimitCny ?? 0;
        const afterPrincipal = adjustment.afterTotalLimitCny ?? 0;
        const netDelta = normalizeZero(
          roundMicroCny(
            afterPrincipal -
              beforePrincipal -
              (adjustment.afterUsedCostCny - adjustment.beforeUsedCostCny),
          ),
        );
        if (netDelta !== 0) {
          const noteText = adjustment.note || '运营方调整钱包额度';
          this.ctx.ledgerRepo.insertEntries(
            [
              {
                createdAt: now,
                requestId: null,
                accountType: 'wallet',
                accountId: existing.id,
                kind: 'adjust',
                amountCny: netDelta,
                merchantId: null,
                hop: 0,
                note: noteText,
              },
              {
                createdAt: now,
                requestId: null,
                accountType: 'platform',
                accountId: 'platform',
                kind: 'adjust',
                amountCny: normalizeZero(-netDelta),
                merchantId: null,
                hop: 0,
                note: noteText,
              },
            ],
            { inTransaction: true, now },
          );
          const creditsRepo = getCreditsRepository(this.ctx.db);
          const acct = creditsRepo.getWalletAccount(existing.id);
          if (!acct || acct.migrationStatus === 'migrated') {
            const creditCfg = this.ctx.db.getSystemSettings().credits;
            const rateMicro = creditsPerCnyToMicro(creditCfg.rechargeCreditsPerCny);
            const deltaMicroCny = toMicroCnyInt(netDelta);
            const deltaCredits = cnyMicroToCreditsMicroWithTail(
              deltaMicroCny,
              rateMicro,
              creditCfg.roundingMode,
            );
            if (deltaCredits.creditsMicro !== 0) {
              creditsRepo.creditWalletCreditsInTransaction({
                memberId: existing.id,
                bucket: 'paid',
                creditsMicro: deltaCredits.creditsMicro,
                refType: 'manual_adjust',
                refId: adjustment.id,
                idempotencyKey: `adj:${adjustment.id}`,
                cashCurrency: 'CNY',
                cashAmountMicroCny: deltaMicroCny,
                rateVersion: creditCfg.rateVersion,
                creditsPerCnyMicro: rateMicro,
                note: noteText,
                now,
              });
            }
          }
        }
      }
    });

    this.ctx.cachedMembersById = null;
    this.ctx.db.bumpMembersVersion();
    this.ctx.db.invalidateMerchantCache();
    this.ctx.logRevision += 1;
    const member = this.getMemberById(id);
    if (!member) return undefined;
    this.ctx.onWalletRecovered?.(id);
    return { member, adjustment };
  }

  public adjustMemberUsage(
    id: string,
    input: AdjustUsageInput,
  ): MemberRecord | undefined {
    return this.adjustMemberUsageWithRecord(id, input)?.member;
  }

  public creditWalletInTransaction(params: {
    memberId: string;
    creditCny: number;
    actorUserId: string | null;
    note: string;
    now: number;
    creditsMicroOverride?: number;
    creditBucket?: 'paid' | 'promo';
    creditRefType?:
      | 'redeem_code'
      | 'referral_reward'
      | 'manual_adjust';
    creditRefId?: string;
    creditIdempotencyKey?: string;
    rateVersion?: number | null;
    creditsPerCnyMicro?: number | null;
  }): MemberRecord {
    const { memberId, actorUserId, note, now } = params;
    const creditCny = normalizeZero(roundMicroCny(params.creditCny));
    const existingRow = toPlainObject(
      this.ctx.db.raw
        .prepare('SELECT * FROM members WHERE id = ?')
        .get(memberId) as MemberRow | undefined,
    );
    if (!existingRow) {
      throw new InvalidUsageAdjustmentError('绑定的钱包不存在');
    }
    const existing = mapMemberRow(existingRow);
    if (existing.totalCostLimitCny === null) {
      throw new InvalidUsageAdjustmentError(
        '当前钱包为不限额账户，无需使用积分兑换码充值',
      );
    }
    if (creditCny <= 0) {
      return existing;
    }

    const nextTotalLimit = normalizeZero(
      roundMicroCny(existing.totalCostLimitCny + creditCny),
    );
    this.ctx.db.raw
      .prepare(
        `UPDATE members SET
          total_cost_limit_cny = ?,
          updated_at = ?
         WHERE id = ?`,
      )
      .run(nextTotalLimit, now, memberId);

    const cleanNote = normalizeAdjustmentNote(note);
    insertQuotaAdjustmentRow(this.ctx.db, {
      id: `adj_${crypto.randomBytes(6).toString('hex')}`,
      createdAt: now,
      targetType: 'member',
      targetId: existing.id,
      targetName: existing.name,
      action: 'limit_change',
      deltaTotalLimitCny: creditCny,
      deltaUsedCostCny: null,
      beforeTotalLimitCny: existing.totalCostLimitCny,
      afterTotalLimitCny: nextTotalLimit,
      beforeUsedCostCny: existing.usedCostCny,
      afterUsedCostCny: existing.usedCostCny,
      actorUserId: actorUserId ? actorUserId.trim() || null : null,
      note: cleanNote,
    });

    this.ctx.ledgerRepo.insertEntries(
      [
        {
          createdAt: now,
          requestId: null,
          accountType: 'wallet',
          accountId: existing.id,
          kind: 'adjust',
          amountCny: creditCny,
          merchantId: null,
          hop: 0,
          note: cleanNote,
        },
        {
          createdAt: now,
          requestId: null,
          accountType: 'platform',
          accountId: 'platform',
          kind: 'adjust',
          amountCny: normalizeZero(-creditCny),
          merchantId: null,
          hop: 0,
          note: cleanNote,
        },
      ],
      { inTransaction: true, now },
    );

    const creditsRepo = getCreditsRepository(this.ctx.db);
    const acct = creditsRepo.getWalletAccount(existing.id);
    if (!acct || acct.migrationStatus === 'migrated') {
      const creditCfg = this.ctx.db.getSystemSettings().credits;
      const rateMicro =
        params.creditsPerCnyMicro ??
        creditsPerCnyToMicro(creditCfg.rechargeCreditsPerCny);
      const microCny = toMicroCnyInt(creditCny);
      const creditsMicro =
        params.creditsMicroOverride !== undefined
          ? Math.max(0, Math.trunc(params.creditsMicroOverride))
          : cnyMicroToCreditsMicroWithTail(
              microCny,
              rateMicro,
              creditCfg.roundingMode,
            ).creditsMicro;
      if (creditsMicro > 0) {
        creditsRepo.creditWalletCreditsInTransaction({
          memberId: existing.id,
          bucket: params.creditBucket ?? 'paid',
          creditsMicro,
          refType: params.creditRefType ?? 'manual_adjust',
          refId: params.creditRefId ?? `credit_${existing.id}_${now}`,
          idempotencyKey: params.creditIdempotencyKey,
          cashCurrency: 'CNY',
          cashAmountMicroCny: microCny,
          rateVersion: params.rateVersion ?? creditCfg.rateVersion,
          creditsPerCnyMicro: rateMicro,
          note: cleanNote,
          now,
        });
      }
    }

    this.ctx.cachedMembersById = null;
    this.ctx.db.bumpMembersVersion();
    this.ctx.logRevision += 1;
    return this.getMemberById(memberId)!;
  }

  private getOrLoadMemberTodayUsage(
    memberId: string,
    now = Date.now(),
  ): TodayMemberUsageCacheEntry {
    const dayStartMs = getBeijingDayStartMs(now);
    const settingsVersion = this.ctx.db.getSettingsVersion();
    const cached = this.ctx.memberTodayUsageCache.get(memberId);
    if (
      cached &&
      cached.dayStartMs === dayStartMs &&
      cached.settingsVersion === settingsVersion
    ) {
      return cached;
    }

    const aggRow = this.ctx.db.raw
      .prepare(
        `SELECT
          COUNT(*) AS today_requests,
          COALESCE(SUM(l.input_tokens + l.output_tokens), 0) AS today_tokens,
          COALESCE(SUM(l.input_tokens), 0) AS today_input_tokens,
          COALESCE(SUM(l.cache_read_tokens), 0) AS today_cache_read_tokens,
          COALESCE(SUM(CASE
            WHEN l.cost_cny > 0
              AND (
                l.outcome IN ('success', 'failover_success')
                OR l.outcome IN ('client_aborted', 'stream_interrupted')
              )
            THEN l.cost_cny
            ELSE 0
          END), 0) AS locked_estimated_cost,
          COALESCE(SUM(CASE
            WHEN l.cost_cny > 0
              AND COALESCE(c.source_type, 'official_payg') NOT IN ('subscription_relay', 'self_hosted')
              AND (
                l.outcome IN ('success', 'failover_success')
                OR l.outcome IN ('client_aborted', 'stream_interrupted')
              )
            THEN l.cost_cny
            ELSE 0
          END), 0) AS locked_payg_cost,
          COALESCE(SUM(CASE
            WHEN l.cost_cny <= 0
              AND l.outcome IN ('success', 'failover_success')
              AND (l.input_tokens > 0 OR l.output_tokens > 0)
            THEN 1
            ELSE 0
          END), 0) AS fallback_count
         FROM request_logs l
         INNER JOIN api_keys k ON k.id = l.api_key_id
         LEFT JOIN channels c ON c.id = l.channel_id
         WHERE k.member_id = ? AND l.created_at >= ?`,
      )
      .get(memberId, dayStartMs) as
      | {
          today_requests: number;
          today_tokens: number;
          locked_estimated_cost: number;
          locked_payg_cost: number;
          fallback_count: number;
        }
      | undefined;

    let estimated = Number(aggRow?.locked_estimated_cost ?? 0);
    let payg = Number(aggRow?.locked_payg_cost ?? 0);

    if (Number(aggRow?.fallback_count ?? 0) > 0) {
      const rules = this.ctx.db.getSystemSettings().modelPricing;
      const fallbackRows = toPlainArray(
        this.ctx.db.raw
          .prepare(
            `SELECT
              l.created_at,
              l.input_tokens,
              l.cache_read_tokens,
              l.cache_write_tokens,
              l.output_tokens,
              l.request_model,
              l.upstream_model,
              l.cost_cny,
              k.price_multiplier,
              c.tier AS channel_tier,
              c.source_type AS channel_source_type
             FROM request_logs l
             INNER JOIN api_keys k ON k.id = l.api_key_id
             LEFT JOIN channels c ON c.id = l.channel_id
             WHERE k.member_id = ?
               AND l.created_at >= ?
               AND l.outcome IN ('success', 'failover_success')
               AND l.cost_cny <= 0
               AND (l.input_tokens > 0 OR l.output_tokens > 0)`,
          )
          .all(memberId, dayStartMs) as Array<{
          created_at: number;
          input_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens?: number;
          output_tokens: number;
          request_model: string;
          upstream_model: string;
          cost_cny?: number;
          price_multiplier?: number;
          channel_tier: number | null;
          channel_source_type?: string | null;
        }>,
      );

      for (const r of fallbackRows) {
        const resolved = resolveLoggedRowCost(r, rules);
        estimated += resolved.estimatedCostCny;
        payg += resolved.paygCostCny;
      }
    }

    const entry: TodayMemberUsageCacheEntry = {
      dayStartMs,
      settingsVersion,
      tokens: Number(aggRow?.today_tokens ?? 0),
      requests: Number(aggRow?.today_requests ?? 0),
      rawEstimatedCostCny: estimated,
      rawPaygCostCny: payg,
    };
    this.ctx.memberTodayUsageCache.set(memberId, entry);
    return entry;
  }

  public getMemberTodayEstimatedCost(
    memberId: string,
    now = Date.now(),
  ): {
    estimatedCostCny: number;
    paygCostCny: number;
    tokens: number;
    requests: number;
  } {
    const entry = this.getOrLoadMemberTodayUsage(memberId, now);
    return {
      estimatedCostCny: normalizeZero(roundMicroCny(entry.rawEstimatedCostCny)),
      paygCostCny: normalizeZero(roundMicroCny(entry.rawPaygCostCny)),
      tokens: entry.tokens,
      requests: entry.requests,
    };
  }

  public listMembersWithUsage(now = Date.now()): PublicMemberView[] {
    const members = this.listMembers();
    if (members.length === 0) return [];

    const dayStartMs = getBeijingDayStartMs(now);

    const keyCounts = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT member_id, COUNT(*) AS key_count
           FROM api_keys
           WHERE member_id IS NOT NULL
           GROUP BY member_id`,
        )
        .all() as Array<{ member_id: string; key_count: number }>,
    );
    const keyCountMap = new Map(
      keyCounts.map((r) => [r.member_id, Number(r.key_count) || 0]),
    );

    const statsRows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT
            k.member_id,
            COUNT(*) AS today_requests,
            COALESCE(SUM(l.input_tokens + l.output_tokens), 0) AS today_tokens,
            COALESCE(SUM(l.input_tokens), 0) AS today_input_tokens,
            COALESCE(SUM(l.cache_read_tokens), 0) AS today_cache_read_tokens,
            COALESCE(SUM(CASE
              WHEN l.cost_cny > 0
                AND (
                  l.outcome IN ('success', 'failover_success')
                  OR l.outcome IN ('client_aborted', 'stream_interrupted')
                )
              THEN l.cost_cny
              ELSE 0
            END), 0) AS locked_estimated_cost,
            COALESCE(SUM(CASE
              WHEN l.cost_cny <= 0
                AND l.outcome IN ('success', 'failover_success')
                AND (l.input_tokens > 0 OR l.output_tokens > 0)
              THEN 1
              ELSE 0
            END), 0) AS fallback_count
           FROM request_logs l
           INNER JOIN api_keys k ON k.id = l.api_key_id
           WHERE k.member_id IS NOT NULL AND l.created_at >= ?
           GROUP BY k.member_id`,
        )
        .all(dayStartMs) as Array<{
        member_id: string;
        today_requests: number;
        today_tokens: number;
        today_input_tokens: number;
        today_cache_read_tokens: number;
        locked_estimated_cost: number;
        fallback_count: number;
      }>,
    );
    const statsMap = new Map(statsRows.map((r) => [r.member_id, r]));
    const cacheSparklines = loadCacheSparklines({
      db: this.ctx.db,
      scope: 'member',
      days: 7,
      now,
    });

    const todayCostMap = new Map<string, number>();
    let totalFallbackCount = 0;
    for (const r of statsRows) {
      todayCostMap.set(r.member_id, Number(r.locked_estimated_cost ?? 0));
      totalFallbackCount += Number(r.fallback_count ?? 0);
    }

    if (totalFallbackCount > 0) {
      const rules = this.ctx.db.getSystemSettings().modelPricing;
      const fallbackRows = toPlainArray(
        this.ctx.db.raw
          .prepare(
            `SELECT
              k.member_id,
              l.created_at,
              l.input_tokens,
              l.cache_read_tokens,
              l.cache_write_tokens,
              l.output_tokens,
              l.request_model,
              l.upstream_model,
              l.cost_cny,
              k.price_multiplier,
              c.tier AS channel_tier,
              c.source_type AS channel_source_type
             FROM request_logs l
             INNER JOIN api_keys k ON k.id = l.api_key_id
             LEFT JOIN channels c ON c.id = l.channel_id
             WHERE k.member_id IS NOT NULL
               AND l.created_at >= ?
               AND l.outcome IN ('success', 'failover_success')
               AND l.cost_cny <= 0
               AND (l.input_tokens > 0 OR l.output_tokens > 0)`,
          )
          .all(dayStartMs) as Array<{
          member_id: string;
          created_at: number;
          input_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens?: number;
          output_tokens: number;
          request_model: string;
          upstream_model: string;
          cost_cny?: number;
          price_multiplier?: number;
          channel_tier: number | null;
          channel_source_type?: string | null;
        }>,
      );

      for (const r of fallbackRows) {
        const resolved = resolveLoggedRowCost(r, rules);
        todayCostMap.set(
          r.member_id,
          (todayCostMap.get(r.member_id) ?? 0) + resolved.estimatedCostCny,
        );
      }
    }

    return members.map((m) => {
      const s = statsMap.get(m.id);
      const spark = cacheSparklines.get(m.id);
      const todayInputTokens = Number(s?.today_input_tokens ?? 0);
      const todayCacheReadTokens = Number(
        s?.today_cache_read_tokens ?? 0,
      );
      return {
        ...m,
        usedCostCny: normalizeZero(roundMicroCny(m.usedCostCny)),
        earnedCny: normalizeZero(roundMicroCny(m.earnedCny)),
        spendableCny: getWalletSpendable(m),
        keyCount: keyCountMap.get(m.id) ?? 0,
        todayTokens: Number(s?.today_tokens ?? 0),
        todayRequests: Number(s?.today_requests ?? 0),
        todayEstimatedCostCny: roundCny(todayCostMap.get(m.id) ?? 0),
        todayInputTokens,
        todayCacheReadTokens,
        todayCacheHitRate: computeCacheHitRate(
          todayCacheReadTokens,
          todayInputTokens,
        ),
        inputTokens7d: spark?.inputTokens ?? 0,
        cacheReadTokens7d: spark?.cacheReadTokens ?? 0,
        cacheHitRate7d: spark?.hitRate ?? 0,
        cacheHitSpark7d: spark?.spark ?? new Array(7).fill(0),
      };
    });
  }

  public getMemberWithUsageById(
    id: string,
    now = Date.now(),
  ): PublicMemberView | undefined {
    const member = this.getMemberById(id);
    if (!member) return undefined;

    const countRow = this.ctx.db.raw
      .prepare('SELECT COUNT(*) AS key_count FROM api_keys WHERE member_id = ?')
      .get(id) as { key_count: number } | undefined;
    const today = this.getMemberTodayEstimatedCost(id, now);
    const cacheStats = buildCacheStats({
      db: this.ctx.db,
      scope: { kind: 'member', memberId: id },
      days: 7,
      now,
    });
    const todayCache = cacheStats.daily[cacheStats.daily.length - 1] ?? {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
    };

    return {
      ...member,
      usedCostCny: normalizeZero(roundMicroCny(member.usedCostCny)),
      earnedCny: normalizeZero(roundMicroCny(member.earnedCny)),
      spendableCny: getWalletSpendable(member),
      keyCount: Number(countRow?.key_count ?? 0),
      todayTokens: today.tokens,
      todayRequests: today.requests,
      todayEstimatedCostCny: today.estimatedCostCny,
      todayInputTokens: todayCache.inputTokens,
      todayCacheReadTokens: todayCache.cacheReadTokens,
      todayCacheHitRate: todayCache.cacheHitRate,
      inputTokens7d: cacheStats.totals.inputTokens,
      cacheReadTokens7d: cacheStats.totals.cacheReadTokens,
      cacheHitRate7d: cacheStats.totals.cacheHitRate,
      cacheHitSpark7d: cacheStats.daily.map((point) => point.cacheHitRate),
    };
  }
}
