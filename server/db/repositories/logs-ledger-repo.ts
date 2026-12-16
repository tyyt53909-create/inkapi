import { randomHex } from '../crypto.js';
import { computeThreeBucketUsageUpdate } from './three-bucket-helper.js';
import {
  MAX_SAFE_MICRO_CNY,
  computeBillingChain,
  roundMicroCny,
  withPayer,
  type BillingChainHopInput,
  type BillingChainResult,
  type BillingPayer,
} from '../../core/billing-chain.js';
import {
  OFF_PEAK_DISCOUNT_FACTOR,
  computeSampleCost,
  isFixedCostSource,
} from '../../core/pricing.js';
import { writeDeadLetterRequestLog } from '../../core/proxy/dead-letter-logs.js';
import { metricsCollector } from '../../core/metrics-collector.js';
import { getBeijingDayStartMs } from '../../core/time.js';
import { VALID_USAGE_AUDIT_STATUSES, type UsageAuditStatus } from '../../core/usage-auditor.js';
import type { InsertLedgerEntryInput } from '../ledger-repo.js';
import { PLATFORM_MERCHANT_ID } from '../sqlite.js';
import type { ApiKeysRepo } from './api-keys-repo.js';
import type { ChannelsRepo } from './channels-repo.js';
import type { RepositoryContext } from './context.js';
import { normalizeZero, toMicroCnyInt } from './helpers.js';
import { getSubscriptionBucketTracker } from '../../core/subscriptions/bucket-tracker.js';
import { getOrgBillingRepository } from '../org-billing-repo.js';
import { settleOrgRequestInSavepoint } from '../../core/orgs/proxy-hooks.js';
import { isOrgByokChannelId } from '../../core/orgs/types.js';
import {
  consumeProxySettlementContext,
  normalizeModelForDualTrackSettlement,
  rewriteLedgerEntriesForDualTrack,
  settleProxyDualTrackInSavepoint,
} from '../../core/subscriptions/dual-track-billing.js';
import {
  settleFourTierInSavepoint,
  type EffectiveFailoverPolicy,
} from '../../core/billing-v019/settlement-engine.js';
import { ScopedPromoRepository } from '../scoped-promo-repo.js';
import {
  VALID_LOG_STATUS_GROUPS,
  escapeSqlLike,
  executeQueryRequestLogs,
  executeQueryRequestLogsForExport,
  executeQueryUserRequestLogs,
  type LogStatusGroup,
  type QueryRequestLogsFilter,
  type QueryRequestLogsForExportFilter,
  type QueryUserRequestLogsFilter,
} from './log-query-helpers.js';
import type { MembersRepo } from './members-repo.js';
import type {
  ApiKeyRecord,
  BillingHopLogRecord,
  ChannelBillingSnapshot,
  ChannelSourceType,
  DesensitizedUserLogView,
  RequestLogInput,
  RequestLogView,
} from './types.js';
import { assertSubscriptionPoolLedgerIsolation } from './logs-ledger-isolation.js';
import {
  executePruneLogsOlderThan,
  executePruneLogsOlderThanBatched,
  executeRecordTokenInflationStrike,
} from './logs-maintenance-helpers.js';
import {
  recordSettledMediaRequestInTx,
  type MediaSettledRequestLogInput,
  type MediaSettledRequestResult,
} from './media-ledger.js';
export type {
  MediaSettledRequestLogInput,
  MediaSettledRequestResult,
} from './media-ledger.js';

export {
  VALID_LOG_STATUS_GROUPS,
  assertSubscriptionPoolLedgerIsolation,
  escapeSqlLike,
  type LogStatusGroup,
  type QueryRequestLogsFilter,
  type QueryRequestLogsForExportFilter,
  type QueryUserRequestLogsFilter,
};

export class LogsLedgerRepo {
  constructor(
    private readonly ctx: RepositoryContext,
    private readonly channelsRepo: ChannelsRepo,
    private readonly membersRepo: MembersRepo,
    private readonly apiKeysRepo: ApiKeysRepo,
  ) {}

  public insertRequestLog(input: RequestLogInput): string {
    const id =
      typeof input.id === 'string' && input.id.trim().length > 0
        ? input.id.trim()
        : `req_${randomHex(6)}`;
    // v0.19 M4: Idempotency guard against dead-letter replay / crash retry duplicate settlement
    const alreadyLogged = this.ctx.db.raw
      .prepare('SELECT 1 AS ok FROM request_logs WHERE id = ? LIMIT 1')
      .get(id) as { ok?: number } | undefined;
    if (alreadyLogged?.ok) {
      consumeProxySettlementContext(id);
      return id;
    }
    const now = Date.now();
    const cleanInputTokens = Math.max(0, Math.round(input.inputTokens));
    const cleanCacheReadTokens = Math.max(0, Math.round(input.cacheReadTokens));
    const cleanCacheWriteTokens = Math.max(
      0,
      Math.round(input.cacheWriteTokens),
    );
    const cleanOutputTokens = Math.max(0, Math.round(input.outputTokens));
    const cleanPlatformInputTokens = Math.max(
      0,
      Math.round(input.platformInputTokens ?? 0),
    );
    const cleanPlatformOutputTokens = Math.max(
      0,
      Math.round(input.platformOutputTokens ?? 0),
    );
    const cleanUsageAuditStatus: UsageAuditStatus =
      input.usageAuditStatus &&
      VALID_USAGE_AUDIT_STATUSES.has(input.usageAuditStatus)
        ? input.usageAuditStatus
        : 'verified_ok';
    const totalTokensDelta = cleanInputTokens + cleanOutputTokens;
    const traceJson = JSON.stringify((input.attemptTrace ?? []).slice(0, 12));

    const settings = this.ctx.db.getSystemSettingsReadonly();
    const settingsVersion = this.ctx.db.getSettingsVersion();
    const apiKeyRecord = input.apiKeyId
      ? this.apiKeysRepo.getApiKeyByIdCached(input.apiKeyId)
      : undefined;
    const snapshotMultiplier =
      typeof input.priceMultiplier === 'number' &&
      Number.isFinite(input.priceMultiplier) &&
      input.priceMultiplier >= 0
        ? input.priceMultiplier
        : null;
    const priceMultiplier = apiKeyRecord
      ? apiKeyRecord.priceMultiplier
      : (snapshotMultiplier ?? 1.0);

    let resolvedSnapshot: ChannelBillingSnapshot | null =
      input.channelSnapshot ?? null;
    if (!resolvedSnapshot && input.channelId) {
      const ch = this.channelsRepo.getChannelByIdCached(input.channelId);
      if (ch) {
        resolvedSnapshot = this.channelsRepo.snapshotChannelBilling(ch);
      }
    }

    const channelTier: number | null =
      resolvedSnapshot?.tier !== undefined ? resolvedSnapshot.tier : null;
    const channelSourceType: ChannelSourceType | null =
      resolvedSnapshot?.sourceType ?? null;
    const fixedCost = isFixedCostSource({
      sourceType: channelSourceType,
      tier: channelTier,
    });

    const isSuccessOutcome =
      input.outcome === 'success' || input.outcome === 'failover_success';
    const isBillableInterrupted =
      (input.outcome === 'client_aborted' ||
        input.outcome === 'stream_interrupted') &&
      (cleanInputTokens > 0 || cleanOutputTokens > 0);
    const shouldAccumulateLedger = input.attempts > 0;

    const membersMap = this.membersRepo.ensureMembersCache();
    const resolvedOrgId =
      input.orgId?.trim() || apiKeyRecord?.orgId?.trim() || null;
    const resolvedOrgProjectId =
      input.orgProjectId?.trim() || apiKeyRecord?.orgProjectId?.trim() || null;
    const resolvedOwnerUserId =
      input.ownerUserId?.trim() || apiKeyRecord?.ownerUserId?.trim() || null;
    const resolvedByokChannelId =
      input.byokChannelId?.trim() ||
      (isOrgByokChannelId(input.channelId) ? input.channelId! : null) ||
      (isOrgByokChannelId(input.servedChannelId) ? input.servedChannelId! : null);
    const storedChannelId =
      resolvedByokChannelId && isOrgByokChannelId(input.channelId)
        ? null
        : input.channelId;

    // Audit R3 Memo #2 + P0-4: prefer immutable auth-time snapshot so mid-flight key deletion
    // or dead-letter replay never loses Org / personal wallet attribution.
    const rawPersonalWalletId = resolvedOrgId
      ? null
      : (input.walletMemberId?.trim() ||
        apiKeyRecord?.memberId ||
        (resolvedOwnerUserId
          ? this.channelsRepo.getUserWalletMemberId(resolvedOwnerUserId)
          : null));
    const validApiKeyMemberId =
      rawPersonalWalletId && membersMap.has(rawPersonalWalletId)
        ? rawPersonalWalletId
        : null;

    const payer: BillingPayer = resolvedOrgId
      ? { accountType: 'org_wallet', accountId: resolvedOrgId }
      : validApiKeyMemberId
        ? { accountType: 'wallet', accountId: validApiKeyMemberId }
        : input.apiKeyId
          ? { accountType: 'api_key', accountId: input.apiKeyId }
          : { accountType: 'api_key', accountId: 'system' };

    const resolveHop = (overrideMultiplier?: number): BillingChainHopInput => {
      const merchantId =
        input.merchantId?.trim() ||
        resolvedSnapshot?.ownerMerchantId ||
        PLATFORM_MERCHANT_ID;
      const useSnapshotMerchant =
        resolvedSnapshot !== null &&
        resolvedSnapshot.ownerMerchantId === merchantId;
      const lookup = useSnapshotMerchant
        ? undefined
        : this.channelsRepo.ensureMerchantLookupCache().get(merchantId);
      const rawOwnerWalletId = useSnapshotMerchant
        ? resolvedSnapshot!.ownerWalletId
        : (lookup?.ownerWalletId ?? null);
      const ownerWalletId =
        rawOwnerWalletId && membersMap.has(rawOwnerWalletId)
          ? rawOwnerWalletId
          : null;
      const commissionRate = useSnapshotMerchant
        ? resolvedSnapshot!.commissionRate
        : (lookup?.commissionRate ?? null);
      const multiplier =
        overrideMultiplier !== undefined
          ? overrideMultiplier
          : (resolvedSnapshot?.merchantMultiplier ?? 1.0);
      return {
        merchantId,
        ownerWalletId,
        multiplier,
        commissionRate,
      };
    };

    let storedCostCny = 0;
    let storedPaygCostCny = 0;
    let peakCostMicroForDualTrack: number | null = null;
    let walletOffPeakDiscountForDualTrack: number | null = null;
    let storedMerchantId: string | null = input.merchantId
      ? input.merchantId.trim() || null
      : null;
    let storedServedChannelId: string | null = resolvedByokChannelId
      ? null
      : (resolvedSnapshot?.servedChannelId ??
        input.servedChannelId ??
        storedChannelId ??
        null);
    let storedUnderlyingMerchantId: string | null =
      resolvedSnapshot?.underlyingMerchantId ??
      input.underlyingMerchantId ??
      storedMerchantId;
    let storedMerchantEarningCny = 0;
    let storedPlatformCommissionCny = 0;
    let billingHopsLog: BillingHopLogRecord[] = [];
    const ledgerInputs: InsertLedgerEntryInput[] = [];
    const settlementBinding = consumeProxySettlementContext(id);
    const effectiveSettlementModel =
      settlementBinding?.routableModel?.trim() ||
      normalizeModelForDualTrackSettlement(input.requestModel) ||
      input.requestModel;

    const resolveMultiHops = (): BillingChainHopInput[] => {
      if (
        !input.merchantId?.trim() &&
        resolvedSnapshot?.hops &&
        resolvedSnapshot.hops.length > 0
      ) {
        return resolvedSnapshot.hops.map((h) => ({
          merchantId: h.merchantId,
          ownerWalletId:
            h.ownerWalletId && membersMap.has(h.ownerWalletId)
              ? h.ownerWalletId
              : null,
          multiplier: h.multiplier,
          commissionRate: h.commissionRate,
        }));
      }
      return [resolveHop()];
    };

    const computeSafeBoundedChain = (
      rawBaseCny: number,
      hops: readonly BillingChainHopInput[],
      keyMultiplier: number,
    ): BillingChainResult => {
      const compoundMultiplier = hops.reduce(
        (acc, h) =>
          acc *
          (Number.isFinite(h.multiplier) && h.multiplier > 0 ? h.multiplier : 1),
        1,
      );
      const effectiveMult = Math.max(
        1,
        compoundMultiplier * Math.max(1, keyMultiplier),
      );
      const maxSafeBase = Math.floor(
        MAX_SAFE_MICRO_CNY / (1_000_000 * effectiveMult),
      );
      let safeBase =
        maxSafeBase > 0
          ? Math.min(rawBaseCny, maxSafeBase)
          : Math.min(
              rawBaseCny,
              MAX_SAFE_MICRO_CNY / (1_000_000 * effectiveMult),
            );
      if (!Number.isFinite(safeBase) || safeBase < 0) {
        safeBase = 0;
      }

      // P0-1: Always book the full true cost into the zero-sum double-entry ledger.
      // Never silently zero out user usage charges or haircut third-party merchant
      // earnings when actual usage exceeds pre-request remaining wallet balance;
      // controlled negative spendable balance automatically blocks subsequent requests.
      try {
        return computeBillingChain({
          baseCny: safeBase,
          hops,
          keyMultiplier,
          defaultCommissionRate: settings.platformCommissionRate,
        });
      } catch {
        return computeBillingChain({
          baseCny: 0,
          hops,
          keyMultiplier,
          defaultCommissionRate: settings.platformCommissionRate,
        });
      }
    };

    const hasExplicitCost =
      typeof input.costCny === 'number' &&
      Number.isFinite(input.costCny) &&
      input.costCny >= 0;

    if (resolvedByokChannelId) {
      // BYOK channels settle zero platform wallet cost & zero ledger entries (SUM === 0 preserved);
      // equivalent BYOK spend is tracked in `org_usage_buckets.byok_spent_micro_cny`.
      storedCostCny = 0;
      storedPaygCostCny = 0;
      storedMerchantId = null;
      storedUnderlyingMerchantId = null;
      storedMerchantEarningCny = 0;
      storedPlatformCommissionCny = 0;
    } else if (hasExplicitCost && shouldAccumulateLedger) {
      const explicitCost = normalizeZero(roundMicroCny(input.costCny!));
      const hasExplicitMerchant =
        typeof input.merchantEarningCny === 'number' &&
        Number.isFinite(input.merchantEarningCny);
      const hasExplicitCommission =
        typeof input.platformCommissionCny === 'number' &&
        Number.isFinite(input.platformCommissionCny);
      const hasExplicitSplit = hasExplicitMerchant || hasExplicitCommission;

      if (hasExplicitSplit) {
        const explicitCommission = hasExplicitCommission
          ? normalizeZero(roundMicroCny(input.platformCommissionCny!))
          : null;
        const explicitMerchant = hasExplicitMerchant
          ? normalizeZero(roundMicroCny(input.merchantEarningCny!))
          : normalizeZero(
              roundMicroCny(explicitCost - (explicitCommission ?? 0)),
            );

        if (
          explicitCost > 0 ||
          explicitMerchant !== 0 ||
          (explicitCommission ?? 0) !== 0
        ) {
          const hop = resolveHop(1.0);
          storedCostCny = explicitCost;
          storedPaygCostCny = fixedCost ? 0 : storedCostCny;
          storedMerchantId = hop.merchantId;
          storedUnderlyingMerchantId =
            resolvedSnapshot?.underlyingMerchantId ??
            input.underlyingMerchantId ??
            hop.merchantId;
          storedMerchantEarningCny = explicitMerchant;
          const platformNet = normalizeZero(
            roundMicroCny(storedCostCny - storedMerchantEarningCny),
          );
          const commissionAmount =
            explicitCommission !== null ? explicitCommission : platformNet;
          const platformAdjustAmount = normalizeZero(
            roundMicroCny(platformNet - commissionAmount),
          );
          storedPlatformCommissionCny = normalizeZero(
            roundMicroCny(commissionAmount + platformAdjustAmount),
          );
          billingHopsLog = [
            {
              hop: 0,
              channelId: input.channelId ?? null,
              merchantId: hop.merchantId,
              grossCny: storedCostCny,
              costCny: 0,
              merchantEarningCny: storedMerchantEarningCny,
              platformCommissionCny: commissionAmount,
            },
          ];

          ledgerInputs.push({
            createdAt: now,
            requestId: id,
            accountType: payer.accountType,
            accountId: payer.accountId,
            kind: 'usage_charge',
            amountCny: normalizeZero(-storedCostCny),
            merchantId: null,
            hop: 0,
          });
          if (storedMerchantEarningCny !== 0) {
            const hasWallet =
              typeof hop.ownerWalletId === 'string' &&
              hop.ownerWalletId.length > 0;
            ledgerInputs.push({
              createdAt: now,
              requestId: id,
              accountType: hasWallet ? 'wallet' : 'merchant',
              accountId: hasWallet ? hop.ownerWalletId! : hop.merchantId,
              kind: 'merchant_earning',
              amountCny: storedMerchantEarningCny,
              merchantId: hop.merchantId,
              hop: 0,
            });
          }
          if (commissionAmount !== 0) {
            ledgerInputs.push({
              createdAt: now,
              requestId: id,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'platform_commission',
              amountCny: commissionAmount,
              merchantId: hop.merchantId,
              hop: 0,
            });
          }
          if (platformAdjustAmount !== 0) {
            ledgerInputs.push({
              createdAt: now,
              requestId: id,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'platform_adjust',
              amountCny: platformAdjustAmount,
              merchantId: null,
              hop: 0,
            });
          }
        }
      } else if (explicitCost > 0) {
        const hop = resolveHop(1.0);
        const chain = computeSafeBoundedChain(explicitCost, [hop], 1.0);
        const billed = withPayer(chain, payer);
        storedCostCny = billed.userChargeCny;
        storedPaygCostCny = fixedCost ? 0 : storedCostCny;
        storedMerchantId = billed.hops[0]?.merchantId ?? hop.merchantId;
        storedUnderlyingMerchantId =
          resolvedSnapshot?.underlyingMerchantId ??
          input.underlyingMerchantId ??
          billed.hops[billed.hops.length - 1]?.merchantId ??
          storedMerchantId;
        storedMerchantEarningCny = normalizeZero(
          roundMicroCny(
            billed.hops.reduce((sum, h) => sum + h.merchantEarningCny, 0),
          ),
        );
        const sumHopCommissions = billed.hops.reduce(
          (sum, h) => sum + h.platformCommissionCny,
          0,
        );
        storedPlatformCommissionCny = normalizeZero(
          roundMicroCny(sumHopCommissions + billed.platformAdjustCny),
        );
        billingHopsLog = billed.hops.map((h, idx) => ({
          hop: idx,
          channelId:
            resolvedSnapshot?.hops?.[idx]?.channelId ??
            (idx === 0 ? (input.channelId ?? null) : null),
          merchantId: h.merchantId,
          grossCny: h.grossCny,
          costCny: h.costCny,
          merchantEarningCny: h.merchantEarningCny,
          platformCommissionCny: h.platformCommissionCny,
        }));
        if (
          billed.userChargeCny > 0 ||
          billed.entries.some((e) => e.amountCny !== 0)
        ) {
          for (const entry of billed.entries) {
            ledgerInputs.push({
              createdAt: now,
              requestId: id,
              accountType: entry.accountType,
              accountId: entry.accountId,
              kind: entry.kind,
              amountCny: entry.amountCny,
              merchantId: entry.merchantId,
              hop: entry.hop,
            });
          }
        }
      }
    } else if (
      shouldAccumulateLedger &&
      (isSuccessOutcome || isBillableInterrupted)
    ) {
      const effectiveRequestUnits = isSuccessOutcome
        ? input.requestUnits
        : 0;
      const overrideChannelMicro =
        typeof settlementBinding?.servedChannelOverrideCostMicroCny === 'number' &&
        Number.isFinite(settlementBinding.servedChannelOverrideCostMicroCny) &&
        settlementBinding.servedChannelOverrideCostMicroCny >= 0
          ? Math.round(settlementBinding.servedChannelOverrideCostMicroCny)
          : null;
      const sample = computeSampleCost(
        {
          createdAt: now,
          inputTokens: cleanInputTokens,
          cacheReadTokens: cleanCacheReadTokens,
          cacheWriteTokens: cleanCacheWriteTokens,
          outputTokens: cleanOutputTokens,
          requestUnits: effectiveRequestUnits,
          tier: channelTier,
          sourceType: channelSourceType,
          requestModel: effectiveSettlementModel,
          upstreamModel: input.upstreamModel,
        },
        settings.modelPricing,
      );
      const baseCny =
        overrideChannelMicro !== null
          ? overrideChannelMicro / 1_000_000
          : sample.estimatedPaygCostCny + sample.monthlySavedCny;
      const peakBaseCny =
        overrideChannelMicro !== null
          ? baseCny
          : baseCny + sample.offPeakSavedCny;
      if (baseCny > 0) {
        const hops = overrideChannelMicro !== null ? [resolveHop(1.0)] : resolveMultiHops();
        const effectiveKeyMult = overrideChannelMicro !== null ? 1.0 : priceMultiplier;
        const chain = computeSafeBoundedChain(baseCny, hops, effectiveKeyMult);
        if (
          overrideChannelMicro === null &&
          sample.offPeak &&
          sample.rule.offPeakDiscount &&
          sample.offPeakSavedCny > 0
        ) {
          const peakChain = computeSafeBoundedChain(
            peakBaseCny,
            hops,
            priceMultiplier,
          );
          peakCostMicroForDualTrack = toMicroCnyInt(peakChain.userChargeCny);
          walletOffPeakDiscountForDualTrack = OFF_PEAK_DISCOUNT_FACTOR;
        }
        if (
          chain.userChargeCny > 0 ||
          chain.entries.some((e) => e.amountCny !== 0)
        ) {
          const billed = withPayer(chain, payer);
          storedCostCny = billed.userChargeCny;
          storedPaygCostCny = fixedCost ? 0 : storedCostCny;
          storedMerchantId = billed.hops[0]?.merchantId ?? hops[0]!.merchantId;
          storedUnderlyingMerchantId =
            resolvedSnapshot?.underlyingMerchantId ??
            input.underlyingMerchantId ??
            billed.hops[billed.hops.length - 1]?.merchantId ??
            storedMerchantId;
          storedMerchantEarningCny = normalizeZero(
            roundMicroCny(
              billed.hops.reduce((sum, h) => sum + h.merchantEarningCny, 0),
            ),
          );
          const sumHopCommissions = billed.hops.reduce(
            (sum, h) => sum + h.platformCommissionCny,
            0,
          );
          storedPlatformCommissionCny = normalizeZero(
            roundMicroCny(sumHopCommissions + billed.platformAdjustCny),
          );
          billingHopsLog = billed.hops.map((h, idx) => ({
            hop: idx,
            channelId:
              resolvedSnapshot?.hops?.[idx]?.channelId ??
              (idx === 0 ? (input.channelId ?? null) : null),
            merchantId: h.merchantId,
            grossCny: h.grossCny,
            costCny: h.costCny,
            merchantEarningCny: h.merchantEarningCny,
            platformCommissionCny: h.platformCommissionCny,
          }));
          for (const entry of billed.entries) {
            ledgerInputs.push({
              createdAt: now,
              requestId: id,
              accountType: entry.accountType,
              accountId: entry.accountId,
              kind: entry.kind,
              amountCny: entry.amountCny,
              merchantId: entry.merchantId,
              hop: entry.hop,
            });
          }
        }
      }
    }

    let billingHopsJson =
      billingHopsLog.length === 0 ? '[]' : JSON.stringify(billingHopsLog);

    const contributesTodayCost =
      isSuccessOutcome || (isBillableInterrupted && storedCostCny > 0);
    const walletEarningDeltas: Array<{ walletId: string; delta: number }> = [];
    const pendingHoldsToInsert: Array<{
      id: string;
      ledgerEntryId: string;
      merchantId: string;
      hop: number;
      amountCny: number;
      maturesAt: number;
    }> = [];

    if (ledgerInputs.length > 0) {
      for (const entry of ledgerInputs) {
        if (
          entry.kind !== 'merchant_earning' ||
          entry.amountCny <= 0 ||
          !entry.merchantId
        ) {
          continue;
        }
        const merchantId = entry.merchantId;
        const hopIdx = entry.hop ?? 0;
        const snapHop = resolvedSnapshot?.hops?.[hopIdx];
        const delayDays =
          snapHop && snapHop.merchantId === merchantId
            ? snapHop.settlementDelayDays
            : resolvedSnapshot &&
                resolvedSnapshot.ownerMerchantId === merchantId &&
                resolvedSnapshot.settlementDelayDays !== undefined
              ? resolvedSnapshot.settlementDelayDays
              : (this.channelsRepo.ensureMerchantLookupCache().get(merchantId)
                  ?.settlementDelayDays ?? 0);
        if (delayDays > 0) {
          const ledgerId =
            entry.id && entry.id.trim().length > 0
              ? entry.id.trim()
              : `led_${randomHex(6)}`;
          entry.id = ledgerId;
          entry.accountType = 'merchant_pending';
          entry.accountId = merchantId;
          pendingHoldsToInsert.push({
            id: `hld_${randomHex(6)}`,
            ledgerEntryId: ledgerId,
            merchantId,
            hop: hopIdx,
            amountCny: normalizeZero(roundMicroCny(entry.amountCny)),
            maturesAt: now + delayDays * 24 * 60 * 60 * 1000,
          });
        }
      }
    }

    const storedRequestUnits = isSuccessOutcome
      ? Math.max(0, Math.round(input.requestUnits ?? 1))
      : 0;

    if (!this.ctx.stmtInsertRequestLog) {
      this.ctx.stmtInsertRequestLog = this.ctx.db.raw.prepare(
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

    let settledMemberCostCny = storedCostCny;
    let settledSubscriptionId: string | null = null;
    let settledPromoUsedDeltaCny = 0;
    let settledClampedWithdrawableCny: number | null = null;

    this.ctx.db.withGroupCommitSavepoint(
      'sp_insert_request_log',
      () => {
      try {
      let effectiveLedgerInputs = ledgerInputs;
      const totalCostMicro = toMicroCnyInt(storedCostCny);
      const servedChannelObj =
        (storedServedChannelId
          ? this.channelsRepo.getChannelByIdCached(storedServedChannelId)
          : undefined) ??
        (storedChannelId
          ? this.channelsRepo.getChannelByIdCached(storedChannelId)
          : undefined) ??
        null;
      const allowPlanForSettlement =
        settlementBinding?.allowPlan !== undefined
          ? settlementBinding.allowPlan
          : !settlementBinding?.forceWalletOnly;
      const hasMatchingScopedPromo =
        !resolvedOrgId &&
        shouldAccumulateLedger &&
        totalCostMicro > 0 &&
        servedChannelObj !== null &&
        Boolean(resolvedOwnerUserId || validApiKeyMemberId) &&
        new ScopedPromoRepository(this.ctx.db).listMatchingActiveGrants({
          userId: resolvedOwnerUserId,
          walletMemberId: validApiKeyMemberId,
          channelMerchantId: servedChannelObj.ownerMerchantId,
          channelGroup: servedChannelObj.channelGroup,
          model: effectiveSettlementModel,
          now,
        }).length > 0;

      const useLegacyOffPeakDualTrack =
        !hasMatchingScopedPromo &&
        !resolvedOrgId &&
        shouldAccumulateLedger &&
        totalCostMicro > 0 &&
        ledgerInputs.length > 0 &&
        allowPlanForSettlement &&
        peakCostMicroForDualTrack !== null &&
        walletOffPeakDiscountForDualTrack !== null &&
        Boolean(resolvedOwnerUserId || validApiKeyMemberId);

      let legacyDualTrackSnapshot: {
        planDeductionMicroCny: number;
        walletDeductionMicroCny: number;
        effectiveTotalCostMicroCny: number;
        subscriptionId: string | null;
      } | null = null;

      if (useLegacyOffPeakDualTrack) {
        const dualTrack = settleProxyDualTrackInSavepoint({
          db: this.ctx.db,
          ownerUserId: resolvedOwnerUserId,
          walletMemberId: validApiKeyMemberId,
          requestModel: input.requestModel,
          routableModel: effectiveSettlementModel,
          lockedSubscriptionId: settlementBinding?.subscriptionId ?? null,
          lockedAutoFallbackWallet: settlementBinding?.autoFallbackWallet ?? null,
          totalCostMicroCny: totalCostMicro,
          peakTotalCostMicroCny: peakCostMicroForDualTrack,
          walletOffPeakDiscountFactor: walletOffPeakDiscountForDualTrack,
          totalTokensDelta,
          payer,
          ledgerInputs,
          now,
        });
        if (dualTrack.applied) {
          settledSubscriptionId = dualTrack.subscriptionId;
          legacyDualTrackSnapshot = {
            planDeductionMicroCny: dualTrack.planDeductionMicroCny,
            walletDeductionMicroCny: dualTrack.walletDeductionMicroCny,
            effectiveTotalCostMicroCny: dualTrack.effectiveTotalCostMicroCny,
            subscriptionId: dualTrack.subscriptionId,
          };
          // P2-1: When off-peak peak/wallet hybrid split changes the total settled micro-CNY
          // (plan deducted at peak, wallet remainder at 0.5x), rebuild the credit side to match
          // `effectiveTotalCostMicroCny` exactly so double-entry zero-sum stays strictly === 0.
          if (
            dualTrack.effectiveTotalCostMicroCny !== totalCostMicro &&
            dualTrack.subscriptionId
          ) {
            const hop = resolveHop(1.0);
            const rebuiltChain = computeSafeBoundedChain(
              dualTrack.effectiveTotalCostMicroCny / 1_000_000,
              [hop],
              1.0,
            );
            const rebuiltBilled = withPayer(rebuiltChain, payer);
            storedCostCny = rebuiltBilled.userChargeCny;
            storedPaygCostCny = fixedCost ? 0 : storedCostCny;
            storedMerchantEarningCny = normalizeZero(
              roundMicroCny(
                rebuiltBilled.hops.reduce(
                  (sum, h) => sum + h.merchantEarningCny,
                  0,
                ),
              ),
            );
            const rebuiltComm = rebuiltBilled.hops.reduce(
              (sum, h) => sum + h.platformCommissionCny,
              0,
            );
            storedPlatformCommissionCny = normalizeZero(
              roundMicroCny(rebuiltComm + rebuiltBilled.platformAdjustCny),
            );
            billingHopsLog = rebuiltBilled.hops.map((h, idx) => ({
              hop: idx,
              channelId:
                resolvedSnapshot?.hops?.[idx]?.channelId ??
                (idx === 0 ? (input.channelId ?? null) : null),
              merchantId: h.merchantId,
              grossCny: h.grossCny,
              costCny: h.costCny,
              merchantEarningCny: h.merchantEarningCny,
              platformCommissionCny: h.platformCommissionCny,
            }));
            billingHopsJson =
              billingHopsLog.length === 0
                ? '[]'
                : JSON.stringify(billingHopsLog);
            const rebuiltEntries: InsertLedgerEntryInput[] =
              rebuiltBilled.entries.map((entry) => ({
                createdAt: now,
                requestId: id,
                accountType: entry.accountType,
                accountId: entry.accountId,
                kind: entry.kind,
                amountCny: entry.amountCny,
                merchantId: entry.merchantId,
                hop: entry.hop,
              }));
            effectiveLedgerInputs = rewriteLedgerEntriesForDualTrack(
              rebuiltEntries,
              {
                payer,
                planDeductionMicroCny: dualTrack.planDeductionMicroCny,
                walletDeductionMicroCny: dualTrack.walletDeductionMicroCny,
                subscriptionId: dualTrack.subscriptionId,
                planCode: dualTrack.planCode ?? '',
              },
            );
          } else {
            effectiveLedgerInputs = dualTrack.ledgerInputs;
          }
          settledMemberCostCny =
            dualTrack.walletDeductionMicroCny === 0
              ? 0
              : dualTrack.walletDeductionMicroCny / 1_000_000;
        }
      } else if (
        !resolvedOrgId &&
        shouldAccumulateLedger &&
        totalCostMicro > 0 &&
        ledgerInputs.length > 0 &&
        (resolvedOwnerUserId || validApiKeyMemberId)
      ) {
        // v0.19 M4: Atomic 4-tier waterfall settlement (Scoped Promo -> Applicable Plan -> General Promo -> Paid)
        const fourTier = settleFourTierInSavepoint({
          db: this.ctx.db,
          requestId: id,
          apiKeyId: input.apiKeyId ?? null,
          ownerUserId: resolvedOwnerUserId,
          walletMemberId: validApiKeyMemberId,
          requestModel: input.requestModel,
          routableModel: effectiveSettlementModel,
          servedChannel: servedChannelObj,
          servedUpstreamModel: input.upstreamModel,
          billingSource: settlementBinding?.servedBillingSource ?? 'model_pricing',
          priceVersion: settlementBinding?.servedPriceVersion ?? 1,
          saleCreditsPerCny: settings.credits.saleCreditsPerCny,
          roundingMode: settings.credits.roundingMode,
          totalCostMicroCny: totalCostMicro,
          totalTokensDelta,
          payer,
          ledgerInputs,
          allowPlan: allowPlanForSettlement,
          lockedSubscriptionId: settlementBinding?.subscriptionId ?? null,
          allowGeneralPromo: settlementBinding?.allowGeneralPromo ?? true,
          allowPaidFallback: settlementBinding?.allowPaidFallback ?? true,
          failoverPolicy:
            (settlementBinding?.failoverPolicy as EffectiveFailoverPolicy | null | undefined) ??
            null,
          firstQuoteCreditsMicro: settlementBinding?.firstQuoteCreditsMicro ?? 0,
          authorizedMaxCreditsMicro:
            settlementBinding?.authorizedMaxCreditsMicro ?? null,
          now,
        });
        settledSubscriptionId = fourTier.subscriptionId;
        effectiveLedgerInputs = fourTier.ledgerInputs;
        settledMemberCostCny =
          fourTier.walletTotalMicroCny === 0
            ? 0
            : fourTier.walletTotalMicroCny / 1_000_000;
      }

      // P0-1 hard ledger assertion before any DB mutation in the ledger
      assertSubscriptionPoolLedgerIsolation(effectiveLedgerInputs);

      this.ctx.stmtInsertRequestLog!.run(
        id,
        now,
        input.apiKeyId,
        storedChannelId,
        storedServedChannelId,
        input.clientProtocol,
        input.upstreamProtocol,
        input.translated ? 1 : 0,
        input.requestModel,
        input.upstreamModel,
        input.stream ? 1 : 0,
        input.statusCode,
        input.outcome,
        input.attempts,
        input.stickyHit ? 1 : 0,
        input.ttftMs,
        Math.max(0, Math.round(input.durationMs)),
        cleanInputTokens,
        cleanCacheReadTokens,
        cleanCacheWriteTokens,
        cleanOutputTokens,
        storedRequestUnits,
        cleanPlatformInputTokens,
        cleanPlatformOutputTokens,
        cleanUsageAuditStatus,
        storedCostCny,
        storedMerchantId,
        storedUnderlyingMerchantId,
        storedMerchantEarningCny,
        storedPlatformCommissionCny,
        billingHopsJson,
        (input.errorSummary ?? '').slice(0, 500),
        traceJson,
        resolvedOrgId,
        resolvedOrgProjectId,
        resolvedByokChannelId,
      );

      if (resolvedOrgId) {
        settleOrgRequestInSavepoint({
          db: this.ctx.db,
          requestId: id,
          orgId: resolvedOrgId,
          orgProjectId: resolvedOrgProjectId,
          ownerUserId: resolvedOwnerUserId,
          byokChannelId: resolvedByokChannelId,
          shouldAccumulateLedger,
          isSuccessOrBillable: isSuccessOutcome || isBillableInterrupted,
          platformCostMicro: toMicroCnyInt(storedCostCny),
          inputTokens: cleanInputTokens,
          cacheReadTokens: cleanCacheReadTokens,
          cacheWriteTokens: cleanCacheWriteTokens,
          outputTokens: cleanOutputTokens,
          requestUnits: storedRequestUnits,
          requestModel: effectiveSettlementModel,
          upstreamModel: input.upstreamModel,
          settings,
          now,
        });
      }

      let requestPaidRatio = 1;
      let requestFundingSource: 'paid_cn' | 'paid_card' | 'promo' = 'paid_cn';
      const hasThirdPartyMerchantEarning = effectiveLedgerInputs.some(
        (e) =>
          e.kind === 'merchant_earning' &&
          e.amountCny > 0 &&
          Boolean(e.merchantId) &&
          e.merchantId !== PLATFORM_MERCHANT_ID,
      );

      if (shouldAccumulateLedger) {
        if (input.apiKeyId) {
          if (!this.ctx.stmtUpdateApiKeyUsageDelta) {
            this.ctx.stmtUpdateApiKeyUsageDelta = this.ctx.db.raw.prepare(
              `UPDATE api_keys
               SET used_cost_cny = used_cost_cny + ?,
                   used_tokens = used_tokens + ?,
                   used_requests = used_requests + 1
               WHERE id = ?`,
            );
          }
          this.ctx.stmtUpdateApiKeyUsageDelta.run(
            storedCostCny,
            totalTokensDelta,
            input.apiKeyId,
          );
        }

        if (validApiKeyMemberId) {
          const settledMemberCostMicro = toMicroCnyInt(settledMemberCostCny);
          const bucketRes = computeThreeBucketUsageUpdate({
            db: this.ctx.db,
            memberId: validApiKeyMemberId,
            settledMemberCostMicro,
            hasThirdPartyMerchantEarning,
          });
          const promoUsedDeltaCny = bucketRes.promoUsedDeltaCny;
          const clampedWithdrawableCny = bucketRes.clampedWithdrawableCny;
          requestPaidRatio = bucketRes.requestPaidRatio;
          requestFundingSource = bucketRes.requestFundingSource;

          settledPromoUsedDeltaCny = promoUsedDeltaCny;
          settledClampedWithdrawableCny = clampedWithdrawableCny;

          if (promoUsedDeltaCny > 0 || clampedWithdrawableCny !== null) {
            this.ctx.db.raw
              .prepare(
                `UPDATE members
                 SET used_cost_cny = used_cost_cny + ?,
                     used_tokens = used_tokens + ?,
                     used_requests = used_requests + 1,
                     promo_used_cny = ROUND(promo_used_cny + ?, 6),
                     withdrawable_earned_cny = COALESCE(?, withdrawable_earned_cny),
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                settledMemberCostCny,
                totalTokensDelta,
                promoUsedDeltaCny,
                clampedWithdrawableCny,
                now,
                validApiKeyMemberId,
              );
          } else {
            if (!this.ctx.stmtUpdateMemberUsageDelta) {
              this.ctx.stmtUpdateMemberUsageDelta = this.ctx.db.raw.prepare(
                `UPDATE members
                 SET used_cost_cny = used_cost_cny + ?,
                     used_tokens = used_tokens + ?,
                     used_requests = used_requests + 1,
                     updated_at = ?
                 WHERE id = ?`,
              );
            }
            this.ctx.stmtUpdateMemberUsageDelta.run(
              settledMemberCostCny,
              totalTokensDelta,
              now,
              validApiKeyMemberId,
            );
          }
        }

        if (legacyDualTrackSnapshot) {
          const walletMicro = Math.max(
            0,
            Math.round(legacyDualTrackSnapshot.walletDeductionMicroCny),
          );
          const planMicro = Math.max(
            0,
            Math.round(legacyDualTrackSnapshot.planDeductionMicroCny),
          );
          const generalPromoMicro = Math.min(
            walletMicro,
            Math.max(0, toMicroCnyInt(settledPromoUsedDeltaCny)),
          );
          const paidMicro = Math.max(0, walletMicro - generalPromoMicro);
          const totalSettledMicro = Math.max(
            planMicro + walletMicro,
            Math.round(legacyDualTrackSnapshot.effectiveTotalCostMicroCny),
          );
          const saleCreditsPerCny =
            Number(settings.credits.saleCreditsPerCny) > 0
              ? Number(settings.credits.saleCreditsPerCny)
              : 100;
          const totalSettledCreditsMicro = Math.round(
            (totalSettledMicro * saleCreditsPerCny) / 100,
          );
          this.ctx.db.raw
            .prepare(
              `INSERT OR IGNORE INTO request_billing_snapshots (
                request_id, created_at, updated_at, user_id, wallet_member_id, api_key_id,
                request_model, routable_model, served_channel_id, served_upstream_model,
                billing_source, price_version, sale_credits_per_cny, failover_policy_json,
                first_quote_credits_micro, authorized_max_credits_micro, allow_paid_fallback,
                scoped_promo_deducted_micro_cny, plan_deducted_micro_cny,
                general_promo_deducted_micro_cny, paid_deducted_micro_cny,
                total_settled_micro_cny, total_settled_credits_micro, over_auth_delta_credits_micro,
                scoped_promo_grants_json, subscription_id, status, meta_json
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, NULL, 1, 0, ?, ?, ?, ?, ?, 0, '[]', ?, 'settled', ?)`,
            )
            .run(
              id,
              now,
              now,
              resolvedOwnerUserId,
              validApiKeyMemberId,
              input.apiKeyId ?? null,
              input.requestModel,
              effectiveSettlementModel,
              servedChannelObj?.id ?? null,
              input.upstreamModel,
              settlementBinding?.servedBillingSource ?? 'model_pricing',
              settlementBinding?.servedPriceVersion ?? 1,
              saleCreditsPerCny,
              planMicro,
              generalPromoMicro,
              paidMicro,
              totalSettledMicro,
              totalSettledCreditsMicro,
              legacyDualTrackSnapshot.subscriptionId,
              JSON.stringify({ legacyOffPeakDualTrack: true }),
            );
        }
      }

      if (effectiveLedgerInputs.length > 0) {
        this.ctx.ledgerRepo.insertEntries(effectiveLedgerInputs, {
          inTransaction: true,
          now,
        });

        for (const entry of effectiveLedgerInputs) {
          if (entry.kind !== 'merchant_earning' || entry.amountCny === 0) {
            continue;
          }
          if (entry.accountType === 'merchant_pending') {
            if (entry.merchantId) {
              if (!this.ctx.stmtUpdateMerchantPendingDelta) {
                this.ctx.stmtUpdateMerchantPendingDelta =
                  this.ctx.db.raw.prepare(
                    `UPDATE merchants
                     SET pending_earning_cny = pending_earning_cny + ?,
                         earned_total_cny = earned_total_cny + ?,
                         updated_at = ?
                     WHERE id = ?`,
                  );
              }
              this.ctx.stmtUpdateMerchantPendingDelta.run(
                entry.amountCny,
                entry.amountCny,
                now,
                entry.merchantId,
              );
            }
            continue;
          }
          if (entry.accountType === 'wallet') {
            if (!this.ctx.stmtUpdateMemberEarnedDelta) {
              this.ctx.stmtUpdateMemberEarnedDelta = this.ctx.db.raw.prepare(
                `UPDATE members
                 SET earned_cny = earned_cny + ?,
                     updated_at = ?
                 WHERE id = ?`,
              );
            }
            this.ctx.stmtUpdateMemberEarnedDelta.run(
              entry.amountCny,
              now,
              entry.accountId,
            );
            walletEarningDeltas.push({
              walletId: entry.accountId,
              delta: entry.amountCny,
            });
          }
          if (entry.merchantId) {
            if (!this.ctx.stmtUpdateMerchantEarnedDelta) {
              this.ctx.stmtUpdateMerchantEarnedDelta = this.ctx.db.raw.prepare(
                `UPDATE merchants
                 SET earned_total_cny = earned_total_cny + ?,
                     updated_at = ?
                 WHERE id = ?`,
              );
            }
            this.ctx.stmtUpdateMerchantEarnedDelta.run(
              entry.amountCny,
              now,
              entry.merchantId,
            );
          }
        }

        if (pendingHoldsToInsert.length > 0) {
          if (!this.ctx.stmtInsertSettlementHold) {
            this.ctx.stmtInsertSettlementHold = this.ctx.db.raw.prepare(
              `INSERT INTO settlement_holds (
                id, ledger_entry_id, request_id, merchant_id, hop,
                amount_cny, status, created_at, matures_at, resolved_at, resolution_note,
                withdrawable_eligible, withdrawable_amount_cny, funding_source
              ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, '', ?, ?, ?)`,
            );
          }
          for (const hold of pendingHoldsToInsert) {
            const holdMicro = toMicroCnyInt(hold.amountCny);
            const withdrawableMicro =
              holdMicro > 0 && requestPaidRatio > 0
                ? Math.min(holdMicro, Math.floor(holdMicro * requestPaidRatio))
                : 0;
            const withdrawableAmountCny =
              withdrawableMicro > 0
                ? normalizeZero(roundMicroCny(withdrawableMicro / 1_000_000))
                : 0;
            const withdrawableEligible = withdrawableMicro > 0 ? 1 : 0;
            this.ctx.stmtInsertSettlementHold.run(
              hold.id,
              hold.ledgerEntryId,
              id,
              hold.merchantId,
              hold.hop,
              hold.amountCny,
              now,
              hold.maturesAt,
              withdrawableEligible,
              withdrawableAmountCny,
              requestFundingSource,
            );
          }
        }
      }
      } catch (savepointErr) {
        if (settledSubscriptionId) {
          getSubscriptionBucketTracker(this.ctx.db).invalidate(
            settledSubscriptionId,
          );
        }
        if (resolvedOrgId) {
          getOrgBillingRepository(this.ctx.db).invalidateCacheForOrg(
            resolvedOrgId,
          );
        }
        throw savepointErr;
      }
      },
      {
        onRollback: (commitErr) => {
          if (settledSubscriptionId) {
            getSubscriptionBucketTracker(this.ctx.db).invalidate(
              settledSubscriptionId,
            );
          }
          if (resolvedOrgId) {
            getOrgBillingRepository(this.ctx.db).invalidateCacheForOrg(
              resolvedOrgId,
            );
          }
          writeDeadLetterRequestLog(
            {
              ...input,
              id,
              orgId: resolvedOrgId,
              orgProjectId: resolvedOrgProjectId,
              ownerUserId: resolvedOwnerUserId,
              walletMemberId: validApiKeyMemberId,
              priceMultiplier,
            },
            commitErr,
            { deadLetterPath: this.ctx.db.getDeadLetterPath() },
          );
        },
      },
    );

    this.ctx.logRevision += 1;

    const dayStartMs = getBeijingDayStartMs(now);

    if (input.apiKeyId) {
      if (shouldAccumulateLedger) {
        const updatedObjects = new Set<ApiKeyRecord>();
        const byIdRec = this.ctx.cachedApiKeysById.get(input.apiKeyId);
        if (byIdRec) {
          byIdRec.usedCostCny = roundMicroCny(
            byIdRec.usedCostCny + storedCostCny,
          );
          byIdRec.usedTokens += totalTokensDelta;
          byIdRec.usedRequests += 1;
          updatedObjects.add(byIdRec);
        }
        for (const rec of this.ctx.cachedApiKeysByHash.values()) {
          if (rec.id === input.apiKeyId && !updatedObjects.has(rec)) {
            rec.usedCostCny = roundMicroCny(rec.usedCostCny + storedCostCny);
            rec.usedTokens += totalTokensDelta;
            rec.usedRequests += 1;
            updatedObjects.add(rec);
          }
        }
      }

      const cached = this.ctx.todayUsageCache.get(input.apiKeyId);
      if (cached) {
        if (
          cached.dayStartMs !== dayStartMs ||
          cached.settingsVersion !== settingsVersion
        ) {
          this.ctx.todayUsageCache.delete(input.apiKeyId);
        } else {
          cached.tokens += totalTokensDelta;
          if (contributesTodayCost) {
            cached.rawEstimatedCostCny += storedCostCny;
            cached.rawPaygCostCny += storedPaygCostCny;
          }
        }
      }
    }

    if (validApiKeyMemberId) {
      if (shouldAccumulateLedger) {
        const cachedMember = this.ctx.cachedMembersById?.get(
          validApiKeyMemberId,
        );
        if (cachedMember) {
          cachedMember.usedCostCny = roundMicroCny(
            cachedMember.usedCostCny + settledMemberCostCny,
          );
          cachedMember.usedTokens += totalTokensDelta;
          cachedMember.usedRequests += 1;
          if (settledPromoUsedDeltaCny > 0) {
            cachedMember.promoUsedCny = normalizeZero(
              roundMicroCny(cachedMember.promoUsedCny + settledPromoUsedDeltaCny),
            );
          }
          if (settledClampedWithdrawableCny !== null) {
            cachedMember.withdrawableEarnedCny = settledClampedWithdrawableCny;
          }
          cachedMember.updatedAt = now;
        }
      }

      const cachedMemberToday = this.ctx.memberTodayUsageCache.get(
        validApiKeyMemberId,
      );
      if (cachedMemberToday) {
        if (
          cachedMemberToday.dayStartMs !== dayStartMs ||
          cachedMemberToday.settingsVersion !== settingsVersion
        ) {
          this.ctx.memberTodayUsageCache.delete(validApiKeyMemberId);
        } else {
          cachedMemberToday.tokens += totalTokensDelta;
          cachedMemberToday.requests += 1;
          if (contributesTodayCost) {
            cachedMemberToday.rawEstimatedCostCny += storedCostCny;
            cachedMemberToday.rawPaygCostCny += storedPaygCostCny;
          }
        }
      }
    }

    if (walletEarningDeltas.length > 0 && this.ctx.cachedMembersById) {
      for (const { walletId, delta } of walletEarningDeltas) {
        const cachedWallet = this.ctx.cachedMembersById.get(walletId);
        if (cachedWallet) {
          cachedWallet.earnedCny = normalizeZero(
            roundMicroCny(cachedWallet.earnedCny + delta),
          );
          cachedWallet.updatedAt = now;
        }
      }
    }

    if (
      storedCostCny > 0 &&
      validApiKeyMemberId &&
      this.ctx.onWalletCharged
    ) {
      const notifyHook = this.ctx.onWalletCharged;
      const walletId = validApiKeyMemberId;
      queueMicrotask(() => {
        try {
          notifyHook(walletId);
        } catch {
          // Isolate post-charge alert hook errors
        }
      });
    }

    metricsCollector.recordRequestObservation({
      db: this.ctx.db,
      createdAt: now,
      outcome: input.outcome,
      clientProtocol: input.clientProtocol,
      ttftMs: input.ttftMs,
      durationMs: input.durationMs,
      outputTokens: cleanOutputTokens,
    });

    return id;
  }

  public recordTokenInflationStrike(opts: {
    channelId: string;
    merchantId: string;
    requestId: string;
    now?: number;
  }): { struck: boolean; hourlyCount: number; alreadyPenalized: boolean } {
    return executeRecordTokenInflationStrike(this.ctx, opts);
  }

  public pruneLogsOlderThan(days: number): number {
    return executePruneLogsOlderThan(this.ctx, days);
  }

  public async pruneLogsOlderThanBatched(
    retentionDays: number,
    now = Date.now(),
    batchSize = 2000,
  ): Promise<number> {
    return executePruneLogsOlderThanBatched(
      this.ctx,
      retentionDays,
      now,
      batchSize,
    );
  }

  public recordSettledMediaRequestInTx(
    input: MediaSettledRequestLogInput,
  ): MediaSettledRequestResult {
    return recordSettledMediaRequestInTx(this.ctx, input);
  }

  public invalidateUsageCachesAfterExternalTx(): void {
    this.ctx.invalidateCaches();
    this.ctx.logRevision += 1;
  }

  public queryRequestLogs(
    filter: QueryRequestLogsFilter = {},
  ): { items: RequestLogView[]; total: number } {
    return executeQueryRequestLogs(this.ctx, filter);
  }

  public queryUserRequestLogs(
    ownerUserId: string,
    filter: QueryUserRequestLogsFilter = {},
  ): { items: DesensitizedUserLogView[]; total: number } {
    return executeQueryUserRequestLogs(this.ctx, ownerUserId, filter);
  }

  public queryRequestLogsForExport(
    filter: QueryRequestLogsForExportFilter = {},
  ): Array<
    RequestLogView & {
      channelTier: number | null;
      channelSourceType: string | null;
      requestUnits: number;
    }
  > {
    return executeQueryRequestLogsForExport(this.ctx, filter);
  }
}
