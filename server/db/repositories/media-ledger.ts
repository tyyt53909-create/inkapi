import { roundMicroCny } from '../../core/billing-chain.js';
import type { InsertLedgerEntryInput } from '../ledger-repo.js';
import { PLATFORM_MERCHANT_ID } from '../sqlite.js';
import type { RepositoryContext } from './context.js';
import { normalizeZero, toMicroCnyInt } from './helpers.js';
import { SUBSCRIPTION_POOL_ACCOUNT_ID } from '../../core/subscriptions/dual-track-billing.js';
import {
  OVER_AUTH_ABSORB_ACCOUNT_ID,
  SCOPED_PROMO_POOL_ACCOUNT_ID,
} from '../../core/billing-v019/settlement-engine.js';
import type { CreditRoundingMode } from '../../core/credits/units.js';
import { microCnyToCny } from '../../core/subscriptions/plans-catalog.js';
import { CreditsRepository } from '../credits-repo.js';
import { assertSubscriptionPoolLedgerIsolation } from './logs-ledger-isolation.js';

export interface MediaSettledRequestLogInput {
  requestId: string;
  taskId: string;
  apiKeyId: string | null;
  ownerUserId: string | null;
  walletMemberId: string | null;
  channelId: string | null;
  servedChannelId: string | null;
  clientProtocol: 'media-images' | 'media-video';
  upstreamProtocol: string;
  requestModel: string;
  routableModel: string;
  upstreamModel: string;
  deliveredUnits: number;
  inputTokens?: number;
  outputTokens?: number;
  durationMs: number;
  attempts: number;
  billingSource: string;
  priceVersion: number;
  saleCreditsPerCny: number;
  roundingMode: CreditRoundingMode;
  firstQuoteCreditsMicro: number;
  authorizedMaxCreditsMicro: number;
  allowPlan: boolean;
  allowGeneralPromo: boolean;
  allowPaidFallback: boolean;
  scopedPromoMicroCny: number;
  planMicroCny: number;
  generalPromoMicroCny: number;
  paidMicroCny: number;
  overAuthAbsorbMicroCny: number;
  generalPromoCreditsMicro: number;
  paidCreditsMicro: number;
  totalSettledCreditsMicro: number;
  overAuthDeltaCreditsMicro: number;
  scopedPromoGrants: Array<{
    grantId: string;
    grantLabel: string;
    consumedMicroCny: number;
  }>;
  subscriptionId: string | null;
  planCode: string | null;
  meta?: Record<string, unknown>;
  now: number;
}

export interface MediaSettledRequestResult {
  requestId: string;
  userSettledMicroCny: number;
  walletTotalMicroCny: number;
  grossLedgerMicroCny: number;
}

/**
 * Synchronous, non-group-committed media settlement write executed INSIDE the
 * caller's explicit `BEGIN IMMEDIATE` transaction (never wrapped in
 * `withGroupCommitSavepoint` or dead-letter catch). Any failure throws and
 * rolls back the entire transaction cleanly.
 */
export function recordSettledMediaRequestInTx(
  ctx: RepositoryContext,
  input: MediaSettledRequestLogInput,
): MediaSettledRequestResult {
  const now = Math.trunc(input.now);
  const requestId = input.requestId.trim();
  const scopedMicro = Math.max(0, Math.trunc(input.scopedPromoMicroCny));
  const planMicro = Math.max(0, Math.trunc(input.planMicroCny));
  const generalPromoMicro = Math.max(0, Math.trunc(input.generalPromoMicroCny));
  const paidMicro = Math.max(0, Math.trunc(input.paidMicroCny));
  const overAuthMicro = Math.max(0, Math.trunc(input.overAuthAbsorbMicroCny));

  const walletTotalMicro = generalPromoMicro + paidMicro;
  const userSettledMicro = scopedMicro + planMicro + walletTotalMicro;
  const grossLedgerMicro = userSettledMicro + overAuthMicro;

  const storedCostCny = normalizeZero(roundMicroCny(userSettledMicro / 1_000_000));
  const walletCostCny = normalizeZero(roundMicroCny(walletTotalMicro / 1_000_000));
  const promoUsedDeltaCny = normalizeZero(
    roundMicroCny(generalPromoMicro / 1_000_000),
  );
  const grossCommissionCny = normalizeZero(
    roundMicroCny(grossLedgerMicro / 1_000_000),
  );

  const cleanInputTokens = Math.max(0, Math.trunc(input.inputTokens ?? 0));
  const cleanOutputTokens = Math.max(0, Math.trunc(input.outputTokens ?? 0));
  const totalTokensDelta = cleanInputTokens + cleanOutputTokens;
  const deliveredUnits = Math.max(0, Math.trunc(input.deliveredUnits));

  // Resolve valid personal wallet member directly from SQLite inside this tx
  let validWalletMemberId: string | null = null;
  if (input.walletMemberId) {
    const mExists = ctx.db.raw
      .prepare('SELECT id FROM members WHERE id = ? LIMIT 1')
      .get(input.walletMemberId) as { id?: string } | undefined;
    if (mExists?.id) {
      validWalletMemberId = String(mExists.id);
    }
  }

  const ledgerEntries: InsertLedgerEntryInput[] = [];
  if (grossLedgerMicro > 0) {
    const scopedNote =
      input.scopedPromoGrants.length > 0
        ? `media_scoped_promo:${input.scopedPromoGrants.map((g) => g.grantId).join(',')}`
        : 'media_scoped_promo';

    if (scopedMicro > 0) {
      ledgerEntries.push({
        createdAt: now,
        requestId,
        accountType: 'platform',
        accountId: SCOPED_PROMO_POOL_ACCOUNT_ID,
        kind: 'usage_charge',
        amountCny: -microCnyToCny(scopedMicro),
        merchantId: null,
        hop: 0,
        note: scopedNote,
      });
    }
    if (planMicro > 0) {
      ledgerEntries.push({
        createdAt: now,
        requestId,
        accountType: 'platform',
        accountId: SUBSCRIPTION_POOL_ACCOUNT_ID,
        kind: 'usage_charge',
        amountCny: -microCnyToCny(planMicro),
        merchantId: null,
        hop: 0,
        note: `media_plan:${input.planCode ?? ''}:${input.subscriptionId ?? ''}`,
      });
    }
    if (walletTotalMicro > 0) {
      ledgerEntries.push({
        createdAt: now,
        requestId,
        accountType: validWalletMemberId ? 'wallet' : 'api_key',
        accountId: validWalletMemberId ?? input.apiKeyId ?? 'system',
        kind: 'usage_charge',
        amountCny: -microCnyToCny(walletTotalMicro),
        merchantId: null,
        hop: 0,
        note: `media_task:${input.taskId}`,
      });
    }
    if (overAuthMicro > 0) {
      ledgerEntries.push({
        createdAt: now,
        requestId,
        accountType: 'platform',
        accountId: OVER_AUTH_ABSORB_ACCOUNT_ID,
        kind: 'usage_charge',
        amountCny: -microCnyToCny(overAuthMicro),
        merchantId: null,
        hop: 0,
        note: 'media_over_auth_protected',
      });
    }
    ledgerEntries.push({
      createdAt: now,
      requestId,
      accountType: 'platform',
      accountId: PLATFORM_MERCHANT_ID,
      kind: 'platform_commission',
      amountCny: microCnyToCny(grossLedgerMicro),
      merchantId: PLATFORM_MERCHANT_ID,
      hop: 0,
      note: `media_task:${input.taskId}`,
    });

    assertSubscriptionPoolLedgerIsolation(ledgerEntries);
  }

  if (!ctx.stmtInsertRequestLog) {
    ctx.stmtInsertRequestLog = ctx.db.raw.prepare(
      `INSERT INTO request_logs (
        id, created_at, api_key_id, channel_id, served_channel_id, client_protocol, upstream_protocol,
        translated, request_model, upstream_model, stream, status_code, outcome,
        attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
        cache_write_tokens, output_tokens, request_units, platform_input_tokens, platform_output_tokens,
        usage_audit_status, cost_cny, merchant_id, underlying_merchant_id,
        merchant_earning_cny, platform_commission_cny, billing_hops_json, error_summary, attempt_trace_json,
        org_id, org_project_id, byok_channel_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  ctx.stmtInsertRequestLog.run(
    requestId,
    now,
    input.apiKeyId,
    input.channelId,
    input.servedChannelId ?? input.channelId,
    input.clientProtocol,
    input.upstreamProtocol,
    0,
    input.requestModel,
    input.upstreamModel,
    0,
    200,
    'success',
    Math.max(1, Math.trunc(input.attempts)),
    0,
    null,
    Math.max(0, Math.round(input.durationMs)),
    cleanInputTokens,
    0,
    0,
    cleanOutputTokens,
    deliveredUnits,
    0,
    0,
    'verified_ok',
    storedCostCny,
    PLATFORM_MERCHANT_ID,
    PLATFORM_MERCHANT_ID,
    0,
    grossCommissionCny,
    '[]',
    '',
    '[]',
    null,
    null,
    null,
  );

  if (input.apiKeyId) {
    ctx.db.raw
      .prepare(
        `UPDATE api_keys
         SET used_cost_cny = ROUND(used_cost_cny + ?, 6),
             used_tokens = used_tokens + ?,
             used_requests = used_requests + 1
         WHERE id = ?`,
      )
      .run(storedCostCny, totalTokensDelta, input.apiKeyId);
  }

  if (validWalletMemberId) {
    const mRow = ctx.db.raw
      .prepare(
        `SELECT total_cost_limit_cny, earned_cny, used_cost_cny, locked_cny,
                withdrawal_locked_cny, withdrawable_earned_cny
         FROM members WHERE id = ? LIMIT 1`,
      )
      .get(validWalletMemberId) as
      | {
          total_cost_limit_cny: number | null;
          earned_cny: number;
          used_cost_cny: number;
          locked_cny: number;
          withdrawal_locked_cny: number;
          withdrawable_earned_cny: number;
        }
      | undefined;

    let clampedWithdrawableCny: number | null = null;
    if (
      mRow &&
      mRow.total_cost_limit_cny !== null &&
      mRow.total_cost_limit_cny !== undefined &&
      Number.isFinite(mRow.total_cost_limit_cny)
    ) {
      const spendableBeforeMicro =
        toMicroCnyInt(Number(mRow.total_cost_limit_cny)) +
        toMicroCnyInt(Number(mRow.earned_cny ?? 0)) -
        toMicroCnyInt(Number(mRow.used_cost_cny ?? 0)) -
        toMicroCnyInt(Number(mRow.locked_cny ?? 0)) -
        toMicroCnyInt(Number(mRow.withdrawal_locked_cny ?? 0));
      const newSpendableMicro = Math.max(0, spendableBeforeMicro - walletTotalMicro);
      const curWithdrawableMicro = toMicroCnyInt(
        Number(mRow.withdrawable_earned_cny ?? 0),
      );
      if (curWithdrawableMicro > newSpendableMicro || curWithdrawableMicro < 0) {
        clampedWithdrawableCny = normalizeZero(
          roundMicroCny(
            Math.max(0, Math.min(curWithdrawableMicro, newSpendableMicro)) /
              1_000_000,
          ),
        );
      }
    }

    // NEVER touch members.locked_cny — media holds live strictly in media_holds.
    ctx.db.raw
      .prepare(
        `UPDATE members
         SET used_cost_cny = ROUND(used_cost_cny + ?, 6),
             used_tokens = used_tokens + ?,
             used_requests = used_requests + 1,
             promo_used_cny = ROUND(promo_used_cny + ?, 6),
             withdrawable_earned_cny = COALESCE(?, withdrawable_earned_cny),
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        walletCostCny,
        totalTokensDelta,
        promoUsedDeltaCny,
        clampedWithdrawableCny,
        now,
        validWalletMemberId,
      );
  }

  if (ledgerEntries.length > 0) {
    ctx.ledgerRepo.insertEntries(ledgerEntries, {
      inTransaction: true,
      now,
    });
  }

  // Strict non-swallowing sync of wallet_credit_accounts & credit_ledger_entries
  if (validWalletMemberId) {
    const promoCredits = Math.max(0, Math.trunc(input.generalPromoCreditsMicro));
    const paidCredits = Math.max(0, Math.trunc(input.paidCreditsMicro));
    const totalWalletCredits = promoCredits + paidCredits;
    if (totalWalletCredits > 0) {
      const creditsRepo = new CreditsRepository(ctx.db);
      const acct = creditsRepo.getWalletAccount(validWalletMemberId);
      if (acct && acct.migrationStatus === 'migrated') {
        const deductPromo = Math.min(promoCredits, acct.promoCreditsMicro);
        const deductPaid = totalWalletCredits - deductPromo;
        const creditEntries: Array<
          Parameters<CreditsRepository['postEntriesInTransaction']>[0][number]
        > = [];
        if (deductPromo > 0) {
          creditEntries.push(
            {
              createdAt: now,
              idempotencyKey: `media_settle:${requestId}:wp`,
              refType: 'usage_spend',
              refId: requestId,
              accountType: 'wallet_promo',
              accountId: validWalletMemberId,
              amountCreditsMicro: -deductPromo,
              note: `media_task:${input.taskId}`,
            },
            {
              createdAt: now,
              idempotencyKey: `media_settle:${requestId}:pp`,
              refType: 'usage_spend',
              refId: requestId,
              accountType: 'platform_promo',
              accountId: 'platform',
              amountCreditsMicro: deductPromo,
              note: `media_task:${input.taskId}`,
            },
          );
        }
        if (deductPaid > 0) {
          creditEntries.push(
            {
              createdAt: now,
              idempotencyKey: `media_settle:${requestId}:wd`,
              refType: 'usage_spend',
              refId: requestId,
              accountType: 'wallet_paid',
              accountId: validWalletMemberId,
              amountCreditsMicro: -deductPaid,
              note: `media_task:${input.taskId}`,
            },
            {
              createdAt: now,
              idempotencyKey: `media_settle:${requestId}:pi`,
              refType: 'usage_spend',
              refId: requestId,
              accountType: 'platform_issuance',
              accountId: 'platform',
              amountCreditsMicro: deductPaid,
              note: `media_task:${input.taskId}`,
            },
          );
        }
        if (creditEntries.length > 0) {
          creditsRepo.postEntriesInTransaction(creditEntries, now);
        }
      }
    }
  }

  // Persist immutable request billing snapshot in the same explicit tx
  ctx.db.raw
    .prepare(
      `INSERT OR REPLACE INTO request_billing_snapshots (
        request_id, created_at, updated_at, user_id, wallet_member_id, api_key_id,
        request_model, routable_model, served_channel_id, served_upstream_model,
        billing_source, price_version, sale_credits_per_cny, failover_policy_json,
        first_quote_credits_micro, authorized_max_credits_micro, allow_paid_fallback,
        scoped_promo_deducted_micro_cny, plan_deducted_micro_cny,
        general_promo_deducted_micro_cny, paid_deducted_micro_cny,
        total_settled_micro_cny, total_settled_credits_micro, over_auth_delta_credits_micro,
        scoped_promo_grants_json, subscription_id, status, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'settled', ?)`,
    )
    .run(
      requestId,
      now,
      now,
      input.ownerUserId,
      validWalletMemberId,
      input.apiKeyId,
      input.requestModel,
      input.routableModel,
      input.servedChannelId ?? input.channelId,
      input.upstreamModel,
      input.billingSource,
      Math.max(1, Math.trunc(input.priceVersion)),
      input.saleCreditsPerCny,
      JSON.stringify({
        mode: 'no_price_increase',
        lockedChannel: false,
        maxIncreasePct: 0,
        explicitMaxCreditsMicro: input.authorizedMaxCreditsMicro,
        sources: ['media_v1'],
      }),
      Math.max(0, Math.trunc(input.firstQuoteCreditsMicro)),
      Math.max(0, Math.trunc(input.authorizedMaxCreditsMicro)),
      input.allowPaidFallback ? 1 : 0,
      scopedMicro,
      planMicro,
      generalPromoMicro,
      paidMicro,
      userSettledMicro,
      Math.max(0, Math.trunc(input.totalSettledCreditsMicro)),
      Math.max(0, Math.trunc(input.overAuthDeltaCreditsMicro)),
      JSON.stringify(input.scopedPromoGrants),
      input.subscriptionId,
      JSON.stringify({
        taskId: input.taskId,
        allowPlan: input.allowPlan,
        allowGeneralPromo: input.allowGeneralPromo,
        ...(input.meta ?? {}),
      }),
    );

  return {
    requestId,
    userSettledMicroCny: userSettledMicro,
    walletTotalMicroCny: walletTotalMicro,
    grossLedgerMicroCny: grossLedgerMicro,
  };
}
