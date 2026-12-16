import { getOrgBillingRepository } from '../../db/org-billing-repo.js';
import { getOrgRepository } from '../../db/org-repo.js';
import type { ApiKeyRecord } from '../../db/repositories/types.js';
import type { FlashDatabase, SystemSettings } from '../../db/sqlite.js';
import type { ChannelProtocol } from '../presets.js';
import { computeSampleCost } from '../pricing.js';
import {
  computeTightenedNonStreamPlatformBudget,
  type TightenedNonStreamBudgetInput,
} from '../proxy/budget-capping.js';
import {
  estimateMinInputCostCny,
  STREAM_INITIAL_RESERVE_OUTPUT_TOKENS,
} from '../proxy/budget-estimator.js';
import type { ReasoningSuffixResolution } from '../proxy/reasoning-suffix.js';
import { selectUpstreamProtocol, type ResolvedChannelEntry } from '../router.js';
import type { RuntimeState } from '../runtime-state.js';
import { toMicroCnyInt } from '../../db/repositories/helpers.js';
import {
  checkOrgCascadeAdmission,
  consumeOrgSettlementContext,
  getOrgCascadeLeaseManager,
  inspectOrgCascadeSnapshot,
  waiveOrgWalletBalanceForByok,
  type OrgCascadeSnapshot,
} from './budget-cascade.js';
import { resolveOrgScopedEligibleEntries } from './byok-routing.js';
import {
  getBeijingMonthKey,
  isOrgByokChannelId,
  type OrgByokStrategy,
} from './types.js';

export interface OrgPreFlightPrepResult {
  ok: true;
  snapshot: OrgCascadeSnapshot;
  strategy: OrgByokStrategy;
  eligibleEntries: ResolvedChannelEntry[];
}

export type OrgPreFlightPrepOutcome =
  | OrgPreFlightPrepResult
  | { ok: false; status: 402 | 403 | 429; errorCode: string; message: string };

/**
 * Called from `auth-budget.ts` ONLY when `apiKeyRecord.orgId` is non-empty.
 * Personal requests never enter this function (O(1) zero extra SQL).
 */
export function prepareOrgProxyPreFlight(params: {
  db: FlashDatabase;
  masterSecret: string;
  runtime: RuntimeState;
  apiKeyRecord: ApiKeyRecord;
  platformEntries: ResolvedChannelEntry[];
  now: number;
}): OrgPreFlightPrepOutcome {
  const inspected = inspectOrgCascadeSnapshot({
    db: params.db,
    runtime: params.runtime,
    apiKeyRecord: params.apiKeyRecord,
    now: params.now,
  });
  if (!inspected.ok) {
    return inspected;
  }

  const scoped = resolveOrgScopedEligibleEntries({
    db: params.db,
    masterSecret: params.masterSecret,
    orgId: inspected.snapshot.orgId,
    byokStrategy: inspected.snapshot.byokStrategy,
    platformEntries: params.platformEntries,
  });

  return {
    ok: true,
    snapshot: inspected.snapshot,
    strategy: scoped.strategy,
    eligibleEntries: scoped.mergedEntries,
  };
}

function orgHasEnabledByokForProtocol(
  db: FlashDatabase,
  orgId: string,
  requiredProtocol?: ChannelProtocol,
): boolean {
  const rows = db.raw
    .prepare(
      'SELECT protocols_json FROM org_byok_channels WHERE org_id = ? AND enabled = 1',
    )
    .all(orgId) as Array<{ protocols_json?: string | null }>;
  if (rows.length === 0) return false;
  if (!requiredProtocol) return true;
  for (const row of rows) {
    try {
      const protos = JSON.parse(String(row.protocols_json || '[]')) as unknown;
      if (
        Array.isArray(protos) &&
        protos.some((p) => p === requiredProtocol)
      ) {
        return true;
      }
      // Chat / responses / anthropic / gemini can translate across chat-family protocols
      if (
        Array.isArray(protos) &&
        (requiredProtocol === 'openai-chat' ||
          requiredProtocol === 'openai-responses' ||
          requiredProtocol === 'anthropic' ||
          requiredProtocol === 'gemini') &&
        protos.some(
          (p) =>
            p === 'openai-chat' ||
            p === 'openai-responses' ||
            p === 'anthropic' ||
            p === 'gemini',
        )
      ) {
        return true;
      }
    } catch {
      // Ignore malformed protocols_json
    }
  }
  return false;
}

/**
 * Lightweight pre-upload / pre-body admission check for Org API keys.
 * Uses `inspectOrgCascadeSnapshot` + `checkOrgCascadeAdmission(snap, 1, 1)`
 * and NEVER touches personal wallets.
 */
export function checkOrgPreFlightUploadAdmission(params: {
  db: FlashDatabase;
  runtime: RuntimeState;
  apiKeyRecord: ApiKeyRecord;
  now?: number;
  requiredProtocol?: ChannelProtocol;
}):
  | { ok: true; snapshot: OrgCascadeSnapshot }
  | { ok: false; status: 402 | 403 | 429; errorCode: string; message: string } {
  const inspected = inspectOrgCascadeSnapshot({
    db: params.db,
    runtime: params.runtime,
    apiKeyRecord: params.apiKeyRecord,
    now: params.now,
  });
  if (!inspected.ok) {
    return inspected;
  }
  const effectiveSnap =
    inspected.snapshot.byokStrategy === 'byok_first' &&
    orgHasEnabledByokForProtocol(
      params.db,
      inspected.snapshot.orgId,
      params.requiredProtocol,
    )
      ? waiveOrgWalletBalanceForByok(inspected.snapshot)
      : inspected.snapshot;
  const adm = checkOrgCascadeAdmission(effectiveSnap, 1, 1);
  if (!adm.ok) {
    return adm;
  }
  return { ok: true, snapshot: effectiveSnap };
}

/**
 * Resolves `byok_first` platform-wallet waiver once the requested model is known.
 * When `byok_first` has at least one matching enabled BYOK channel, waives the
 * `org_wallet` balance gate for BYOK execution; if `org_wallet` cannot afford
 * platform fallback, strips platform candidates and returns the deficit message
 * so fallback is blocked with 402 `org_wallet_insufficient` if BYOK is unavailable.
 */
export function resolveOrgByokFirstSnapshot(params: {
  orgPrep: OrgPreFlightPrepResult | null;
  modelMatchedEntries: readonly ResolvedChannelEntry[];
  clientProtocol: ChannelProtocol;
}): {
  hasMatchingByokForModel: boolean;
  effectiveSnapshot: OrgCascadeSnapshot | null;
} {
  if (!params.orgPrep) {
    return { hasMatchingByokForModel: false, effectiveSnapshot: null };
  }
  const hasMatchingByokForModel =
    params.orgPrep.strategy === 'byok_first' &&
    params.modelMatchedEntries.some(
      (entry) =>
        isOrgByokChannelId(entry.entryChannel.id) &&
        selectUpstreamProtocol(entry.physicalChannel, params.clientProtocol) !==
          null,
    );
  return {
    hasMatchingByokForModel,
    effectiveSnapshot: hasMatchingByokForModel
      ? waiveOrgWalletBalanceForByok(params.orgPrep.snapshot)
      : params.orgPrep.snapshot,
  };
}

function buildOrgWalletInsufficientMessage(snap: OrgCascadeSnapshot): string {
  const walletAvail = Math.max(
    0,
    snap.orgWalletBalanceMicroCny - snap.orgPendingMicro,
  );
  return `团队「${snap.orgName}」账户余额不足（可用 ¥${(walletAvail / 1_000_000).toFixed(4)}），请管理员划转充值后再试。`;
}

export function filterOrgEntriesForPlatformWallet(params: {
  orgPrep: OrgPreFlightPrepResult | null;
  hasMatchingByokForModel: boolean;
  eligibleEntries: ResolvedChannelEntry[];
  reserveCostMicro: number;
  minGuaranteedInputMicro: number;
  nonStreamPlatformBudgetInput?: Omit<
    TightenedNonStreamBudgetInput,
    'minRemainingBudgetMicro'
  > | null;
  otherHardBudgetMinMicro?: number;
}): {
  eligibleEntries: ResolvedChannelEntry[];
  orgPlatformWalletDeficitMessage: string | null;
} {
  if (!params.orgPrep || !params.hasMatchingByokForModel) {
    return {
      eligibleEntries: params.eligibleEntries,
      orgPlatformWalletDeficitMessage: null,
    };
  }
  const hasPlatformCandidates = params.eligibleEntries.some(
    (e) => !isOrgByokChannelId(e.entryChannel.id),
  );
  if (!hasPlatformCandidates) {
    return {
      eligibleEntries: params.eligibleEntries,
      orgPlatformWalletDeficitMessage: null,
    };
  }

  let requiredReserveMicro = Math.max(1, params.reserveCostMicro);
  let requiredMinInputMicro = Math.max(1, params.minGuaranteedInputMicro);

  if (params.nonStreamPlatformBudgetInput) {
    const otherMin =
      params.otherHardBudgetMinMicro !== undefined
        ? params.otherHardBudgetMinMicro
        : Number.POSITIVE_INFINITY;
    const realMinRemainingMicro = Math.min(
      otherMin,
      params.orgPrep.snapshot.minRemainingMicro,
    );
    const tightened = computeTightenedNonStreamPlatformBudget({
      ...params.nonStreamPlatformBudgetInput,
      minRemainingBudgetMicro: realMinRemainingMicro,
    });
    if (!tightened.ok) {
      return {
        eligibleEntries: params.eligibleEntries.filter((e) =>
          isOrgByokChannelId(e.entryChannel.id),
        ),
        orgPlatformWalletDeficitMessage: buildOrgWalletInsufficientMessage(
          params.orgPrep.snapshot,
        ),
      };
    }
    requiredReserveMicro = Math.max(1, tightened.reserveCostMicro);
    requiredMinInputMicro = Math.max(
      requiredMinInputMicro,
      tightened.minInputCostMicro,
    );
  }

  const platCheck = checkOrgCascadeAdmission(
    params.orgPrep.snapshot,
    requiredReserveMicro,
    requiredMinInputMicro,
  );
  if (!platCheck.ok && platCheck.status === 402) {
    return {
      eligibleEntries: params.eligibleEntries.filter((e) =>
        isOrgByokChannelId(e.entryChannel.id),
      ),
      orgPlatformWalletDeficitMessage: platCheck.message,
    };
  }
  return {
    eligibleEntries: params.eligibleEntries,
    orgPlatformWalletDeficitMessage: null,
  };
}

function adjustSnapshotForOwnLease(
  snap: OrgCascadeSnapshot,
  ownLeaseMicro: number,
): OrgCascadeSnapshot {
  if (ownLeaseMicro <= 0) return snap;
  const orgPendingMicro = Math.max(0, snap.orgPendingMicro - ownLeaseMicro);
  const projectPendingMicro = Math.max(
    0,
    snap.projectPendingMicro - ownLeaseMicro,
  );
  const memberPendingMicro = Math.max(
    0,
    snap.memberPendingMicro - ownLeaseMicro,
  );
  let minRemainingMicro = Number.POSITIVE_INFINITY;
  if (snap.enforceWalletBalance) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      snap.orgWalletBalanceMicroCny - orgPendingMicro,
    );
  }
  if (snap.orgMonthlyBudgetMicroCny !== null) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      snap.orgMonthlyBudgetMicroCny - snap.orgMonthSpentMicro - orgPendingMicro,
    );
  }
  if (snap.projectMonthlyBudgetMicroCny !== null && snap.orgProjectId) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      snap.projectMonthlyBudgetMicroCny -
        snap.projectMonthSpentMicro -
        projectPendingMicro,
    );
  }
  if (snap.memberMonthlyBudgetMicroCny !== null && snap.ownerUserId) {
    minRemainingMicro = Math.min(
      minRemainingMicro,
      snap.memberMonthlyBudgetMicroCny -
        snap.memberMonthSpentMicro -
        memberPendingMicro,
    );
  }
  return {
    ...snap,
    orgPendingMicro,
    projectPendingMicro,
    memberPendingMicro,
    minRemainingMicro,
  };
}

export type OrgPlatformFailoverDecision =
  | {
      ok: true;
      body: Record<string, unknown>;
      nonStreamMaxOutputCap: number | null;
      cacheKeySuffix: string;
    }
  | {
      ok: false;
      status: 402 | 403 | 429;
      errorCode: string;
      message: string;
    };

/**
 * Runtime failover guard when a `byok_first` org request switches from BYOK to a
 * non-BYOK platform channel (or hits a platform candidate after initial wallet waiver).
 * Dynamically tightens `max_tokens`/`max_completion_tokens`/`maxOutputTokens` against
 * live unwaived `org_wallet` balance and this platform channel's pricing, or aborts
 * immediately with 402 `org_wallet_insufficient` if balance cannot cover input + min output.
 */
export function evaluateOrgPlatformFailoverCandidate(params: {
  db: FlashDatabase;
  runtime: RuntimeState;
  apiKeyRecord: ApiKeyRecord;
  orgByokStrategy: OrgByokStrategy | null | undefined;
  entryChannelId: string;
  physicalChannelId: string;
  clientProtocol: ChannelProtocol;
  isStream: boolean;
  body: Record<string, unknown>;
  baseEffectiveBody: Record<string, unknown>;
  baseNonStreamMaxOutputCap: number | null | undefined;
  startTime: number;
  fallbackInputTokens: number;
  requestUnits: number;
  resolvedUpstreamModel: string;
  routableModel: string;
  settings: SystemSettings;
  compoundMultiplier: number;
  reasoningSuffix: ReasoningSuffixResolution;
  orgLeaseId?: string;
  ownOrgLeaseMicro?: number;
  onLeaseExtended?: (addedMicro: number) => void;
}): OrgPlatformFailoverDecision {
  const {
    apiKeyRecord,
    orgByokStrategy,
    entryChannelId,
    physicalChannelId,
    baseEffectiveBody,
    baseNonStreamMaxOutputCap,
  } = params;

  if (
    !apiKeyRecord.orgId ||
    orgByokStrategy !== 'byok_first' ||
    isOrgByokChannelId(entryChannelId) ||
    isOrgByokChannelId(physicalChannelId)
  ) {
    return {
      ok: true,
      body: baseEffectiveBody,
      nonStreamMaxOutputCap: baseNonStreamMaxOutputCap ?? null,
      cacheKeySuffix: '',
    };
  }

  const inspected = inspectOrgCascadeSnapshot({
    db: params.db,
    runtime: params.runtime,
    apiKeyRecord,
    now: Date.now(),
    waiveWalletBalance: false,
  });
  if (!inspected.ok) {
    return inspected;
  }

  const liveSnap = adjustSnapshotForOwnLease(
    inspected.snapshot,
    params.ownOrgLeaseMicro ?? 0,
  );
  const effectiveModel = params.resolvedUpstreamModel || params.routableModel;

  if (params.isStream) {
    const minInCny = estimateMinInputCostCny({
      now: params.startTime,
      inputTokens: params.fallbackInputTokens,
      outputTokens: 1,
      requestUnits: params.requestUnits,
      requestModel: effectiveModel,
      candidateModels: [effectiveModel],
      modelPricing: params.settings.modelPricing,
      priceMultiplier: apiKeyRecord.priceMultiplier,
      merchantMultiplier: params.compoundMultiplier,
      ignoreOffPeakDiscount: false,
    });
    const initStreamCny = estimateMinInputCostCny({
      now: params.startTime,
      inputTokens: params.fallbackInputTokens,
      outputTokens: STREAM_INITIAL_RESERVE_OUTPUT_TOKENS,
      requestUnits: params.requestUnits,
      requestModel: effectiveModel,
      candidateModels: [effectiveModel],
      modelPricing: params.settings.modelPricing,
      priceMultiplier: apiKeyRecord.priceMultiplier,
      merchantMultiplier: params.compoundMultiplier,
      ignoreOffPeakDiscount: false,
    });
    const minInMicro = Math.max(1, toMicroCnyInt(minInCny));
    const initStreamMicro = Math.max(minInMicro, toMicroCnyInt(initStreamCny));
    // Stream can extend lease mid-stream; require at least input + 1 output token upfront.
    const adm = checkOrgCascadeAdmission(liveSnap, minInMicro, minInMicro);
    if (!adm.ok) {
      return adm;
    }
    const desiredLease = Math.min(
      initStreamMicro,
      Math.max(minInMicro, Math.floor(liveSnap.minRemainingMicro)),
    );
    const delta = desiredLease - (params.ownOrgLeaseMicro ?? 0);
    if (params.orgLeaseId && delta > 0) {
      getOrgCascadeLeaseManager(params.runtime).extend(params.orgLeaseId, delta);
      params.onLeaseExtended?.(delta);
    }
    return {
      ok: true,
      body: baseEffectiveBody,
      nonStreamMaxOutputCap: baseNonStreamMaxOutputCap ?? null,
      cacheKeySuffix: '',
    };
  }

  const tightened = computeTightenedNonStreamPlatformBudget({
    body: baseEffectiveBody,
    clientProtocol: params.clientProtocol,
    minRemainingBudgetMicro: liveSnap.minRemainingMicro,
    ignoreOffPeakDiscount: false,
    startTime: params.startTime,
    fallbackInputTokens: params.fallbackInputTokens,
    requestUnits: params.requestUnits,
    effectiveModelForCheck: effectiveModel,
    reserveCandidateModels: [effectiveModel],
    settings: params.settings,
    priceMultiplier: apiKeyRecord.priceMultiplier,
    maxCompoundMult: params.compoundMultiplier,
    reasoningSuffix: params.reasoningSuffix,
  });
  if (!tightened.ok) {
    return {
      ok: false,
      status: 402,
      errorCode: 'org_wallet_insufficient',
      message: buildOrgWalletInsufficientMessage(liveSnap),
    };
  }

  const adm = checkOrgCascadeAdmission(
    liveSnap,
    Math.max(1, tightened.reserveCostMicro),
    Math.max(1, tightened.minInputCostMicro),
  );
  if (!adm.ok) {
    return adm;
  }

  const delta = tightened.reserveCostMicro - (params.ownOrgLeaseMicro ?? 0);
  if (params.orgLeaseId && delta > 0) {
    getOrgCascadeLeaseManager(params.runtime).extend(params.orgLeaseId, delta);
    params.onLeaseExtended?.(delta);
  }

  const mergedCap =
    baseNonStreamMaxOutputCap !== null &&
    baseNonStreamMaxOutputCap !== undefined &&
    tightened.nonStreamMaxOutputCap !== null
      ? Math.min(baseNonStreamMaxOutputCap, tightened.nonStreamMaxOutputCap)
      : (tightened.nonStreamMaxOutputCap ?? baseNonStreamMaxOutputCap ?? null);
  const capTag = mergedCap !== null ? `:orgcap=${mergedCap}` : ':orgplat';
  return {
    ok: true,
    body: tightened.effectiveBody,
    nonStreamMaxOutputCap: mergedCap,
    cacheKeySuffix: capTag,
  };
}

export interface SettleOrgInSavepointInput {
  db: FlashDatabase;
  requestId: string;
  orgId: string;
  orgProjectId: string | null;
  ownerUserId: string | null;
  byokChannelId: string | null;
  shouldAccumulateLedger: boolean;
  isSuccessOrBillable: boolean;
  platformCostMicro: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  requestUnits: number;
  requestModel: string;
  upstreamModel: string;
  settings: SystemSettings;
  now: number;
}

/**
 * Settles an Org-scoped request inside `logs-ledger-repo.ts`'s active SQLite savepoint:
 * - Platform channel: deducts `organizations.wallet_balance_micro_cny`, increments `used_micro_cny`,
 *   updates `org_usage_buckets.spent_micro_cny` & checks 80%/90% alerts.
 * - BYOK channel: zero platform wallet debit; tracks equivalent cost in
 *   `org_usage_buckets.byok_spent_micro_cny` & checks 80%/90% alerts.
 */
export function settleOrgRequestInSavepoint(
  input: SettleOrgInSavepointInput,
): { orgId: string; byokRefMicro: number } {
  const ctx = consumeOrgSettlementContext(input.requestId);
  const orgId = ctx?.orgId || input.orgId;
  const orgProjectId = ctx?.orgProjectId ?? input.orgProjectId;
  const ownerUserId = ctx?.ownerUserId ?? input.ownerUserId;

  let alertThresholds = ctx?.alertThresholds;
  let orgMonthlyBudget = ctx?.orgMonthlyBudgetMicroCny;
  let memberMonthlyBudget = ctx?.memberMonthlyBudgetMicroCny;
  let projectMonthlyBudget = ctx?.projectMonthlyBudgetMicroCny;

  if (!ctx) {
    const orgRepo = getOrgRepository(input.db);
    const org = orgRepo.getOrgById(orgId);
    alertThresholds = org?.alertThresholds ?? [80, 90];
    orgMonthlyBudget = org?.monthlyBudgetMicroCny ?? null;
    memberMonthlyBudget = ownerUserId
      ? (orgRepo.getMembership(orgId, ownerUserId)?.monthlyBudgetMicroCny ??
        null)
      : null;
    projectMonthlyBudget = orgProjectId
      ? (orgRepo.getProjectById(orgId, orgProjectId)?.monthlyBudgetMicroCny ??
        null)
      : null;
  }

  let byokRefMicro = 0;
  if (input.byokChannelId) {
    if (input.shouldAccumulateLedger && input.isSuccessOrBillable) {
      const sample = computeSampleCost(
        {
          createdAt: input.now,
          inputTokens: input.inputTokens,
          cacheReadTokens: input.cacheReadTokens,
          cacheWriteTokens: input.cacheWriteTokens,
          outputTokens: input.outputTokens,
          requestUnits: input.requestUnits,
          tier: 2,
          sourceType: 'official_payg',
          requestModel: input.requestModel,
          upstreamModel: input.upstreamModel || input.requestModel,
        },
        input.settings.modelPricing,
      );
      byokRefMicro = Math.max(
        0,
        toMicroCnyInt(sample.estimatedPaygCostCny + sample.monthlySavedCny),
      );
    }
  } else if (input.shouldAccumulateLedger && input.platformCostMicro > 0) {
    input.db.raw
      .prepare(
        `UPDATE organizations
         SET wallet_balance_micro_cny = wallet_balance_micro_cny - ?,
             used_micro_cny = used_micro_cny + ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(input.platformCostMicro, input.platformCostMicro, input.now, orgId);
  }

  if (input.shouldAccumulateLedger && input.isSuccessOrBillable) {
    const billingRepo = getOrgBillingRepository(input.db);
    billingRepo.recordUsageInSavepoint({
      orgId,
      monthKey: getBeijingMonthKey(input.now),
      userId: ownerUserId,
      projectId: orgProjectId,
      platformCostMicro: input.byokChannelId ? 0 : input.platformCostMicro,
      byokCostMicro: byokRefMicro,
      requestCountDelta: 1,
      alertThresholds: alertThresholds ?? [80, 90],
      orgMonthlyBudgetMicroCny: orgMonthlyBudget ?? null,
      memberMonthlyBudgetMicroCny: memberMonthlyBudget ?? null,
      projectMonthlyBudgetMicroCny: projectMonthlyBudget ?? null,
      now: input.now,
    });
  }

  return { orgId, byokRefMicro };
}
