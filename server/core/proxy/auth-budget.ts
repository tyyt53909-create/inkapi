import { randomHex } from '../../db/crypto.js';
import type { Context } from 'hono';
import { getMerchantPortalRepository } from '../../db/merchant-portal-repo.js';
import { isProtocolAllowedByKeyScopes } from '../../db/repositories/helpers.js';
import {
  getWalletSpendable,
  getWalletSpendableMicro,
  toMicroCnyInt,
  type ApiKeyRecord,
  type ChannelRecord,
  type MemberRecord,
} from '../../db/repositories.js';
import type { SystemSettings } from '../../db/sqlite.js';
import { getClientIp } from '../../routes/auth.js';
import { isClientIpAllowed } from '../key-pool-and-ip.js';
import { metricsCollector } from '../metrics-collector.js';
import { runPreRequestModerationGate } from '../moderation.js';
import { guardResponsesMedia } from './auth-budget-helpers.js';
import { resolveApiKeyModelAlias } from '../model-aliases.js';
import type { ChannelProtocol } from '../presets.js';
import { MAX_IMAGE_OUTPUT_TOKENS_PER_UNIT } from '../pricing.js';
import {
  STREAM_INITIAL_RESERVE_OUTPUT_TOKENS,
  STREAM_LEASE_STEP_OUTPUT_TOKENS,
  collectWorstCaseReserveModels,
  createStreamLeaseExtender,
  estimateMinInputCostCny,
  estimatePendingCostCny,
  resolveEstimatedOutputTokens,
  resolveExplicitMaxOutputTokens,
  resolveMaxEligibleCompoundMultiplier,
  resolveMinEligibleCompoundMultiplier,
  resolveThinkingBudgetTokens,
  type StreamLeaseExtender,
} from './budget-estimator.js';
import {
  createKeySlotReleaser,
  createPendingReservationController,
  isPlatformSelfOwnedEntry,
  logEarlyProxyRejection,
  prepareBodyAndOutputReservation,
  resolveWalletOffPeakDiscountFactor,
} from './budget-capping.js';
import {
  resolveReasoningSuffix,
  type ReasoningSuffixResolution,
} from './reasoning-suffix.js';
export {
  STREAM_INITIAL_RESERVE_OUTPUT_TOKENS,
  STREAM_LEASE_STEP_OUTPUT_TOKENS,
  collectWorstCaseReserveModels,
  estimateMinInputCostCny,
  estimatePendingCostCny,
  resolveEstimatedOutputTokens,
  resolveExplicitMaxOutputTokens,
  resolveMaxEligibleCompoundMultiplier,
  resolveMinEligibleCompoundMultiplier,
  resolveThinkingBudgetTokens,
  type StreamLeaseExtender,
};
import { checkMonthlyCap } from '../quota-billing.js';
import {
  filterResolvedEntriesForModel,
  isKeyModelAllowed,
  isModelAllowedForEntries,
  resolveEffectiveAllowedGroups,
  resolveEffectiveAllowedSourceTypes,
  resolveEligibleChannelEntriesForCallerCached,
  selectUpstreamProtocol,
  type ResolvedChannelEntry,
} from '../router.js';
import {
  findMatchingRoutingGroup,
  parseExplicitChannelTarget,
} from '../routing-groups.js';
import {
  createProxyRecordLogHandle,
  extractClientApiKey,
  formatProtocolError,
  readLimitedJsonBody,
  type ProxyDeps,
  type ProxyLogEntry,
} from './headers.js';
import {
  resolveTraceId,
  startSpan,
  type TraceSpan,
} from '../trace.js';
import { scanRequestInput } from './input-scan.js';
import {
  resolveProxyDualTrackPreFlight,
  buildProxySubscriptionHint,
  registerProxySettlementContext,
  reserveProxyDualTrackLeases,
  type ProxySubscriptionHint,
} from '../subscriptions/dual-track-billing.js';
import {
  extractExplicitPaidAuthorization,
  resolveCallerPlanTierContext,
  type PlanTierAccessContext,
} from '../router/tier-gate.js';
import {
  extractPaidFallbackPreference,
  extractRequestFailoverPolicy,
  loadFailoverPoliciesFromDb,
  planFourTierAuthorization,
  resolveStrictestFailoverPolicy,
  type EffectiveFailoverPolicy,
} from '../billing-v019/settlement-engine.js';
import { checkOrgCascadeAdmission, reserveAndBindOrgCascade } from '../orgs/budget-cascade.js';
import {
  checkOrgPreFlightUploadAdmission,
  filterOrgEntriesForPlatformWallet,
  prepareOrgProxyPreFlight,
  resolveOrgByokFirstSnapshot,
} from '../orgs/proxy-hooks.js';
import { isOrgByokChannelId, type OrgByokStrategy } from '../orgs/types.js';

import {
  checkMemberAndKeyHardCostLimits,
  reserveAndRegisterProxySettlementLeases,
  type PrepareProxyOptions,
  type PreparedProxyContext,
} from './auth-budget-helpers.js';

export type { PrepareProxyOptions, PreparedProxyContext };

export async function authenticateAndPrepareProxyRequest(
  c: Context,
  clientProtocol: ChannelProtocol,
  deps: ProxyDeps,
  verifiedApiKey?: ApiKeyRecord,
  options?: PrepareProxyOptions,
): Promise<
  | { ok: true; ctx: PreparedProxyContext }
  | { ok: false; response: Response; traceId: string }
> {
  const startTime = Date.now();
  // OTel trace (v0.18 M3): propagate traceparent/X-Request-Id, else fresh id.
  const traceId = resolveTraceId(c.req.raw.headers);
  const spans: TraceSpan[] = [];
  const authSpan = startSpan(spans, 'authenticate', startTime);

  // 1. Authenticate client API key (reuse middleware result when available)
  let apiKeyRecord: ApiKeyRecord | undefined =
    verifiedApiKey ??
    deps.repo.verifyClientApiKeyReadonly(extractClientApiKey(c.req.raw.headers));
  if (!apiKeyRecord) {
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        401,
        'authentication_error',
        'Invalid or disabled Flash Studio API key.',
      ),
    };
  }

  if (apiKeyRecord.expiresAt !== null && startTime >= apiKeyRecord.expiresAt) {
    const msg = 'This Flash Studio API key has expired.';
    logEarlyProxyRejection(deps, apiKeyRecord.id, clientProtocol, startTime, 401, msg);
    return {
      ok: false,
      traceId,
      response: formatProtocolError(clientProtocol, 401, 'authentication_error', msg),
    };
  }

  const clientIp = getClientIp(c, deps.config);
  if (
    apiKeyRecord.allowedIps &&
    apiKeyRecord.allowedIps.length > 0 &&
    !isClientIpAllowed(clientIp, apiKeyRecord.allowedIps)
  ) {
    const msg = '当前请求来源 IP 不在该子 Key 白名单允许范围内';
    logEarlyProxyRejection(deps, apiKeyRecord.id, clientProtocol, startTime, 403, msg);
    return {
      ok: false,
      traceId,
      response: formatProtocolError(clientProtocol, 403, 'ip_not_allowed', msg),
    };
  }

  const ownerBlockReason = deps.repo.getKeyOwnerBlockReason(apiKeyRecord);
  if (ownerBlockReason) {
    logEarlyProxyRejection(deps, apiKeyRecord.id, clientProtocol, startTime, 403, ownerBlockReason);
    return {
      ok: false,
      traceId,
      response: formatProtocolError(clientProtocol, 403, 'permission_error', ownerBlockReason),
    };
  }

  let member: MemberRecord | null = null;
  if (apiKeyRecord.orgId) {
    const orgPre = checkOrgPreFlightUploadAdmission({ db: deps.db, runtime: deps.runtime, apiKeyRecord, now: startTime, requiredProtocol: clientProtocol });
    if (!orgPre.ok) {
      logEarlyProxyRejection(deps, apiKeyRecord.id, clientProtocol, startTime, orgPre.status, orgPre.message);
      return { ok: false, traceId, response: formatProtocolError(clientProtocol, orgPre.status, orgPre.errorCode, orgPre.message) };
    }
  } else {
    const initialMemberId = apiKeyRecord.memberId ?? deps.repo.getUserWalletMemberId(apiKeyRecord.ownerUserId);
    member = initialMemberId ? deps.repo.getMemberById(initialMemberId) ?? null : null;
    if (member && !member.enabled) {
      const msg = 'Assigned member/team is disabled.';
      logEarlyProxyRejection(deps, apiKeyRecord.id, clientProtocol, startTime, 403, msg);
      return { ok: false, traceId, response: formatProtocolError(clientProtocol, 403, 'permission_error', msg) };
    }
  }

  // 2. Enforce max request size (including chunked bodies) & parse JSON body
  const effectiveMaxBodyBytes =
    options?.maxBodyBytesOverride && options.maxBodyBytesOverride > 0
      ? options.maxBodyBytesOverride
      : deps.config.maxBodyBytes;
  const parsedBody = await readLimitedJsonBody(
    c.req.raw,
    effectiveMaxBodyBytes,
  );
  if (!parsedBody.ok) {
    if (parsedBody.reason === 'too_large') {
      const limitLabel =
        effectiveMaxBodyBytes < 1024 * 1024
          ? `${Math.round(effectiveMaxBodyBytes / 1024)} KB`
          : `${Math.round(effectiveMaxBodyBytes / 1024 / 1024)} MB`;
      return {
        ok: false,
        traceId,
        response: formatProtocolError(
          clientProtocol,
          413,
          'invalid_request_error',
          `Request body exceeds limit (${limitLabel}).`,
        ),
      };
    }
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        400,
        'invalid_request_error',
        'Request body must be a valid JSON object.',
      ),
    };
  }
  let body = parsedBody.body;
  if (clientProtocol === 'openai-responses') {
    const response = guardResponsesMedia(body, deps, apiKeyRecord);
    if (response) return { ok: false, response, traceId };
  }
  const requestId = `req_${randomHex(6)}`;
  const initialApiKeyId = apiKeyRecord.id;
  const preModeration = await runPreRequestModerationGate({
    pipeline: deps.moderation, config: deps.db.getSystemSettingsReadonly().moderation,
    requestId, traceId, clientProtocol, apiKeyId: initialApiKeyId,
    ownerUserId: apiKeyRecord.ownerUserId ?? null, memberId: member?.id ?? apiKeyRecord.memberId ?? null,
    orgId: apiKeyRecord.orgId ?? null, body, now: Date.now(),
    recordAudit: (e) => deps.db.recordSecurityAudit(e),
    onBlocked: (statusCode, reason) => logEarlyProxyRejection(deps, initialApiKeyId, clientProtocol, startTime, statusCode, reason),
  });
  if (!preModeration.allowed) {
    return { ok: false, traceId, response: formatProtocolError(clientProtocol, preModeration.statusCode, 'content_policy_violation', preModeration.reason, { 'x-flash-studio-moderation': 'blocked' }) };
  }

  // Re-fetch fresh API key & wallet snapshots AFTER async body read so pre-flight checks
  // and runtime.reservePendingCost execute atomically with zero async TOCTOU gap.
  const freshNow = Date.now();
  const refreshedKey = deps.repo.getApiKeyByIdReadonly(apiKeyRecord.id);
  if (!refreshedKey || !refreshedKey.enabled) {
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        401,
        'authentication_error',
        'Invalid or disabled Flash Studio API key.',
      ),
    };
  }
  apiKeyRecord = refreshedKey;
  if (apiKeyRecord.expiresAt !== null && freshNow >= apiKeyRecord.expiresAt) {
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        401,
        'authentication_error',
        'This Flash Studio API key has expired.',
      ),
    };
  }
  if (
    apiKeyRecord.allowedIps &&
    apiKeyRecord.allowedIps.length > 0 &&
    !isClientIpAllowed(clientIp, apiKeyRecord.allowedIps)
  ) {
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        403,
        'ip_not_allowed',
        '当前请求来源 IP 不在该子 Key 白名单允许范围内',
      ),
    };
  }
  const postBodyOwnerBlock = deps.repo.getKeyOwnerBlockReason(apiKeyRecord);
  if (postBodyOwnerBlock) {
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        403,
        'permission_error',
        postBodyOwnerBlock,
      ),
    };
  }
  const refreshedMemberId = apiKeyRecord.orgId
    ? null
    : (apiKeyRecord.memberId ??
      deps.repo.getUserWalletMemberId(apiKeyRecord.ownerUserId));
  member = refreshedMemberId
    ? deps.repo.getMemberById(refreshedMemberId) ?? null
    : null;
  if (member && !member.enabled) {
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        403,
        'permission_error',
        'Assigned member/team is disabled.',
      ),
    };
  }

  const settings: SystemSettings = deps.db.getSystemSettingsReadonly();
  const rawRequestedModel =
    typeof body.model === 'string' && body.model.trim()
      ? body.model.trim()
      : settings.publicModelId;
  const aliasResolved = resolveApiKeyModelAlias(
    rawRequestedModel,
    apiKeyRecord.modelAliases,
  );
  const requestModel = aliasResolved.resolvedModel;
  const aliasedFromModel = aliasResolved.aliasedFrom;
  if (aliasedFromModel) {
    body = { ...body, model: requestModel };
  }
  let customInputTokens: number | undefined;
  let requestUnits = 1;
  if (options?.validateBody) {
    const check = options.validateBody(body, requestModel);
    if (!check.ok) {
      return {
        ok: false,
        traceId,
        response: formatProtocolError(
          clientProtocol,
          400,
          'invalid_request_error',
          check.message,
        ),
      };
    }
    customInputTokens = check.inputTokensOverride;
    if (
      typeof check.requestUnitsOverride === 'number' &&
      Number.isFinite(check.requestUnitsOverride) &&
      check.requestUnitsOverride >= 0
    ) {
      requestUnits = check.requestUnitsOverride;
    }
  }
  const isNonStreamSingleShot =
    clientProtocol === 'openai-embeddings' ||
    clientProtocol === 'openai-rerank' ||
    clientProtocol === 'openai-images' ||
    clientProtocol === 'openai-audio-speech' ||
    clientProtocol === 'openai-audio-transcriptions';
  const isStream = isNonStreamSingleShot ? false : body.stream === true;
  // Single-pass scan for both BPE input tokens & ASCII/non-ASCII context estimate
  const inputScan =
    customInputTokens !== undefined
      ? null
      : scanRequestInput(body, requestModel);
  const fallbackInputTokens =
    customInputTokens ?? inputScan!.inputTokens;
  const estimatedPromptTokens =
    customInputTokens ?? inputScan!.estimatedContextTokens;
  const apiKeyId = apiKeyRecord.id;
  const logHandle = createProxyRecordLogHandle({
    repo: deps.repo,
    dataDir: deps.config.dataDir,
    requestId,
    apiKeyId,
    orgId: apiKeyRecord.orgId ?? null,
    orgProjectId: apiKeyRecord.orgProjectId ?? null,
    ownerUserId: apiKeyRecord.ownerUserId ?? null,
    walletMemberId: apiKeyRecord.orgId ? null : (member?.id ?? refreshedMemberId ?? null),
    priceMultiplier: apiKeyRecord.priceMultiplier,
    clientProtocol,
    requestModel,
    isStream,
    startTime,
    requestUnits,
    fallbackInputTokens,
    traceId,
    spans,
    authSpan,
  });
  const { recordLog, setTpmReconciler } = logHandle;

  const allChannels = deps.repo.listChannelsReadonly();
  const portalRepo = getMerchantPortalRepository(deps.db, deps.merchantPortal);
  const effectiveGroups = resolveEffectiveAllowedGroups(apiKeyRecord, member);
  const ownerAllowedSourceTypes = apiKeyRecord.orgId
    ? []
    : deps.repo.getUserAllowedSourceTypes(apiKeyRecord.ownerUserId);
  const effectiveSourceTypes = resolveEffectiveAllowedSourceTypes(
    apiKeyRecord,
    member,
    ownerAllowedSourceTypes,
  );
  const resolvedAccess = resolveEligibleChannelEntriesForCallerCached({
    repo: deps.repo,
    portalRepo,
    allChannels,
    ownerUserId: apiKeyRecord.ownerUserId,
    walletMemberId:
      member?.id ??
      apiKeyRecord.memberId ??
      deps.repo.getUserWalletMemberId(apiKeyRecord.ownerUserId),
    groupFilter: effectiveGroups,
    sourceFilter: effectiveSourceTypes,
  });
  const orgPrep = apiKeyRecord.orgId
    ? prepareOrgProxyPreFlight({ db: deps.db, masterSecret: deps.config.secret, runtime: deps.runtime, apiKeyRecord, platformEntries: resolvedAccess.eligibleEntries, now: startTime })
    : null;
  if (orgPrep && !orgPrep.ok) {
    recordLog({ statusCode: orgPrep.status, outcome: 'error', attempts: 0, errorSummary: orgPrep.message });
    return { ok: false, traceId, response: formatProtocolError(clientProtocol, orgPrep.status, orgPrep.errorCode, orgPrep.message) };
  }
  const eligibleEntries = orgPrep ? orgPrep.eligibleEntries : resolvedAccess.eligibleEntries;
  const exposeInternalChannelHeader = deps.repo.isUserOperator(
    apiKeyRecord.ownerUserId,
  );
  const explicitPin = parseExplicitChannelTarget(requestModel, eligibleEntries);
  const effectiveEntriesForModelCheck = explicitPin.matched
    ? explicitPin.entries
    : eligibleEntries;
  const rawPinnedModel = explicitPin.matched
    ? explicitPin.actualModel
    : requestModel;
  const reasoningSuffix = resolveReasoningSuffix(rawPinnedModel, {
    entries: effectiveEntriesForModelCheck,
    settings,
  });
  const effectiveModelForCheck = reasoningSuffix.stripped
    ? reasoningSuffix.baseModel
    : rawPinnedModel;

  if (
    !isKeyModelAllowed(apiKeyRecord, requestModel) &&
    !(
      reasoningSuffix.stripped &&
      isKeyModelAllowed(apiKeyRecord, reasoningSuffix.baseModel)
    )
  ) {
    const msg = `API key "${apiKeyRecord.name}" is not permitted to use model "${requestModel}".`;
    recordLog({
      statusCode: 403,
      outcome: 'error',
      attempts: 0,
      errorSummary: msg,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        403,
        'permission_error',
        msg,
      ),
    };
  }

  if (!isProtocolAllowedByKeyScopes(apiKeyRecord.scopes, clientProtocol)) {
    const msg = `API key "${apiKeyRecord.name}" is not permitted for protocol "${clientProtocol}".`;
    recordLog({
      statusCode: 403,
      outcome: 'error',
      attempts: 0,
      errorSummary: msg,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        403,
        'scope_not_allowed',
        msg,
      ),
    };
  }

  if (
    member &&
    member.allowedModels.length > 0 &&
    !isKeyModelAllowed({ allowedModels: member.allowedModels }, requestModel) &&
    !(
      reasoningSuffix.stripped &&
      isKeyModelAllowed(
        { allowedModels: member.allowedModels },
        reasoningSuffix.baseModel,
      )
    )
  ) {
    const msg = `Member "${member.name}" is not permitted to use model "${requestModel}".`;
    recordLog({
      statusCode: 403,
      outcome: 'error',
      attempts: 0,
      errorSummary: msg,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        403,
        'permission_error',
        msg,
      ),
    };
  }

  if (resolvedAccess.groupFilteredAll && (!orgPrep || eligibleEntries.length === 0)) {
    const msg = 'No enabled channels available in allowed channel groups.';
    recordLog({
      statusCode: 403,
      outcome: 'error',
      attempts: 0,
      errorSummary: msg,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        403,
        'permission_error',
        msg,
      ),
    };
  }

  if (resolvedAccess.sourceFilteredAll && (!orgPrep || eligibleEntries.length === 0)) {
    const msg =
      'No enabled channels match your allowed resource source preference.';
    recordLog({
      statusCode: 403,
      outcome: 'error',
      attempts: 0,
      errorSummary: msg,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        403,
        'permission_error',
        msg,
      ),
    };
  }

  if (resolvedAccess.visibilityOrCascadeFilteredAll && (!orgPrep || eligibleEntries.length === 0)) {
    const msg = `No accessible upstream channels available for model "${requestModel}".`;
    recordLog({
      statusCode: 400,
      outcome: 'error',
      attempts: 0,
      errorSummary: msg,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        400,
        'invalid_request_error',
        msg,
      ),
    };
  }

  const matchedRoutingGroup = findMatchingRoutingGroup(
    effectiveModelForCheck,
    settings.routingGroups ?? [],
  );

  const isAllowed = matchedRoutingGroup
    ? matchedRoutingGroup.models.some((m) =>
        isModelAllowedForEntries(m, settings, effectiveEntriesForModelCheck),
      )
    : isModelAllowedForEntries(
        effectiveModelForCheck,
        settings,
        effectiveEntriesForModelCheck,
      );

  if (!isAllowed) {
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        400,
        'invalid_request_error',
        `Model "${requestModel}" is not enabled on this gateway. Use "${settings.publicModelId}" or configure a channel matching it.`,
      ),
    };
  }

  const modelMatchedEntriesForReserve = matchedRoutingGroup
    ? Array.from(
        new Map(
          matchedRoutingGroup.models.flatMap((m) =>
            filterResolvedEntriesForModel(
              effectiveEntriesForModelCheck,
              m,
              settings,
            ).map((e) => [e.entryChannel.id, e] as const),
          ),
        ).values(),
      )
    : filterResolvedEntriesForModel(
        effectiveEntriesForModelCheck,
        effectiveModelForCheck,
        settings,
      );
  if (
    modelMatchedEntriesForReserve.length === 0 &&
    resolvedAccess.hasAnyRoutableChannel &&
    allChannels.some(
      (ch) =>
        ch.enabled &&
        ch.healthStatus !== 'quarantined' &&
        (ch.upstreamModel === '*' ||
          ch.upstreamModel === requestModel ||
          ch.modelPatterns.some((p) => p === requestModel || p === '*') ||
          Object.prototype.hasOwnProperty.call(ch.modelMap ?? {}, requestModel)),
    )
  ) {
    const msg = `No accessible upstream channels available for model "${requestModel}".`;
    recordLog({
      statusCode: 400,
      outcome: 'error',
      attempts: 0,
      errorSummary: msg,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        400,
        'invalid_request_error',
        msg,
      ),
    };
  }

  deps.repo.touchApiKeyUsage(apiKeyRecord.id, startTime);

  // 3a. Enforce member total & daily CNY cost hard circuit-breakers (including first-request output reservation & in-flight reservations)
  const memberPendingCost = member
    ? deps.runtime.getMemberPendingCost(member.id)
    : 0;
  const memberPendingMicro = member
    ? deps.runtime.getMemberPendingMicro(member.id)
    : 0;
  const memberSpendable = member ? getWalletSpendable(member) : null;
  const effectiveMemberSpendableMicro = member
    ? getWalletSpendableMicro(member, memberPendingCost)
    : null;
  const hasMemberTotalCostHardLimit = Boolean(
    member && member.enforceTotalCostLimit && memberSpendable !== null,
  );
  const hasMemberDailyCostHardLimit = Boolean(
    member &&
      member.enforceDailyCostLimit &&
      member.dailyCostLimitCny !== null &&
      member.dailyCostLimitCny > 0,
  );
  const keyPendingCost = deps.runtime.getKeyPendingCost(apiKeyRecord.id);
  const keyPendingMicro = deps.runtime.getKeyPendingMicro(apiKeyRecord.id);
  // M5: Beijing-month hard caps from hourly_stats (zero queries when unenforced)
  const monthlyCapFloor = checkMonthlyCap({
    db: deps.repo.getDatabase(), apiKey: apiKeyRecord, member,
    keyPendingCny: keyPendingCost, memberPendingCny: memberPendingCost, now: startTime,
  });
  const hasMonthlyCostHardLimit = monthlyCapFloor.enforced;
  const hasKeyTotalCostHardLimit = Boolean(
    apiKeyRecord.enforceTotalCostLimit &&
      apiKeyRecord.totalCostLimitCny !== null &&
      apiKeyRecord.totalCostLimitCny >= 0,
  );
  const effectiveKeyDailyCostLimit = apiKeyRecord.enforceDailyCostLimit
    ? (apiKeyRecord.dailyCostSoftLimitCny ??
      settings.alertThresholds.keyDailyCostCny)
    : null;
  const hasKeyDailyCostHardLimit = Boolean(
    effectiveKeyDailyCostLimit !== null && effectiveKeyDailyCostLimit > 0,
  );

  // P2-4 & P1-7: Org keys never bind or query personal wallets
  const boundWalletIdForSub = apiKeyRecord.orgId
    ? null
    : (member?.id ??
      apiKeyRecord.memberId ??
      deps.repo.getUserWalletMemberId(apiKeyRecord.ownerUserId));
  const boundWalletForSub = apiKeyRecord.orgId
    ? null
    : (member ??
      (boundWalletIdForSub ? deps.repo.getMemberById(boundWalletIdForSub) ?? null : null));
  const walletSettledSpendableMicro = boundWalletForSub
    ? getWalletSpendableMicro(boundWalletForSub, 0)
    : null;
  const { hasMatchingByokForModel, effectiveSnapshot: effectiveOrgSnapshot } =
    resolveOrgByokFirstSnapshot({ orgPrep, modelMatchedEntries: modelMatchedEntriesForReserve, clientProtocol });

  // P0-1: Check whether any compatible platform self-owned non-resale channel exists
  const baseReserveEntries =
    modelMatchedEntriesForReserve.length > 0
      ? modelMatchedEntriesForReserve
      : eligibleEntries;
  const platformSelfOwnedMatchedEntries = baseReserveEntries.filter(
    (entry) =>
      isPlatformSelfOwnedEntry(entry) &&
      selectUpstreamProtocol(entry.physicalChannel, clientProtocol) !== null,
  );
  const hasPlatformSelfOwnedChannel = platformSelfOwnedMatchedEntries.length > 0;
  const provisionalCandidateModels = collectWorstCaseReserveModels({
    requestModel: effectiveModelForCheck,
    matchedRoutingGroup,
    reserveEntries: hasPlatformSelfOwnedChannel
      ? platformSelfOwnedMatchedEntries
      : baseReserveEntries,
  });
  const walletOffPeakDiscountFactor = resolveWalletOffPeakDiscountFactor({
    now: startTime,
    requestModel: effectiveModelForCheck,
    candidateModels: provisionalCandidateModels,
    modelPricing: settings.modelPricing,
  });

  const explicitPaidAuth = extractExplicitPaidAuthorization(c.req.raw.headers);
  const explicitPaidFallbackPref = extractPaidFallbackPreference(c.req.raw.headers);
  const tierCtx = resolveCallerPlanTierContext({
    db: deps.db,
    ownerUserId: apiKeyRecord.ownerUserId,
    walletMemberId: boundWalletIdForSub,
    walletSpendableMicro: effectiveMemberSpendableMicro,
    explicitPaidAuth,
    now: startTime,
  });
  const dbFailoverPolicies = loadFailoverPoliciesFromDb({
    db: deps.db,
    memberId: boundWalletIdForSub,
    apiKeyId: apiKeyRecord.id,
  });
  const failoverPolicy = resolveStrictestFailoverPolicy({
    ...dbFailoverPolicies,
    requestPolicy: extractRequestFailoverPolicy(c.req.raw.headers),
  });

  const evalDualTrack = (estMicro: number, minInputMicro: number) =>
    resolveProxyDualTrackPreFlight({
      db: deps.db,
      getPlanPendingMicro: (subId) => deps.runtime.getPlanPendingMicro(subId),
      ownerUserId: apiKeyRecord.ownerUserId,
      walletMemberId: boundWalletIdForSub,
      requestModel: effectiveModelForCheck,
      estimatedCostMicroCny: estMicro,
      minGuaranteedInputMicroCny: minInputMicro,
      walletSpendableMicroCny: effectiveMemberSpendableMicro,
      walletSettledSpendableMicroCny: walletSettledSpendableMicro,
      walletHardLimitEnforced: hasMemberTotalCostHardLimit,
      walletOffPeakDiscountFactor,
      now: startTime,
    });
  const dualTrackProbe = orgPrep
    ? { allowed: true, subscriptionApplied: false, track: 'wallet_only' as const, effectiveCombinedBudgetMicroCny: null, errorCode: null, errorMessage: '' }
    : evalDualTrack(0, 0);

  const fourTierProbe = orgPrep
    ? null
    : planFourTierAuthorization({
        db: deps.db,
        getPlanPendingMicro: (subId) => deps.runtime.getPlanPendingMicro(subId),
        getScopedPromoPendingMicro: (grantId) =>
          deps.runtime.getScopedPromoPendingMicro(grantId),
        ownerUserId: apiKeyRecord.ownerUserId,
        member: boundWalletForSub,
        memberPendingMicro,
        requestModel: effectiveModelForCheck,
        accessibleEntries: baseReserveEntries,
        tierCtx,
        explicitPaidAuth,
        explicitPaidFallbackPref,
        reserveCostMicro: 0,
        minGuaranteedInputMicro: 0,
        saleCreditsPerCny: settings.credits.saleCreditsPerCny,
        roundingMode: settings.credits.roundingMode,
        now: startTime,
      });

  // P2-4: Cross-track freeze when permanent wallet is negative (< 0)
  if (
    !dualTrackProbe.allowed &&
    dualTrackProbe.errorCode === 'wallet_arrears_subscription_frozen'
  ) {
    metricsCollector.recordBudgetReserveAttempt(false);
    recordLog({
      statusCode: 402,
      outcome: 'error',
      attempts: 0,
      errorSummary: dualTrackProbe.errorMessage,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        402,
        'wallet_arrears_subscription_frozen',
        dualTrackProbe.errorMessage,
      ),
    };
  }

  // P0-1 + v0.19 M4: Only allow monthly plan subsidy when a platform self-owned channel
  // is eligible for the caller's actual plan tier (`fourTierProbe.planApplicable`).
  const downgradeToWalletOnly =
    dualTrackProbe.subscriptionApplied &&
    (!hasPlatformSelfOwnedChannel ||
      (fourTierProbe !== null && !fourTierProbe.planApplicable));
  const effectiveDualTrackEligible =
    dualTrackProbe.subscriptionApplied && !downgradeToWalletOnly;
  const effectivePlanSubsidyProbed =
    effectiveDualTrackEligible &&
    (dualTrackProbe.track === 'plan_only' ||
      dualTrackProbe.track === 'plan_plus_wallet_fallback');

  const hasFourTierScopedOrCappedBudget = Boolean(
    fourTierProbe &&
      (fourTierProbe.scopedPromoAvailableMicro > 0 ||
        !fourTierProbe.allowPaidFallback),
  );
  const hasAnyCostHardLimit =
    hasMemberTotalCostHardLimit ||
    hasMemberDailyCostHardLimit ||
    hasKeyTotalCostHardLimit ||
    hasKeyDailyCostHardLimit ||
    hasMonthlyCostHardLimit ||
    effectiveDualTrackEligible ||
    hasFourTierScopedOrCappedBudget ||
    Boolean(orgPrep);

  const memberTodayCost =
    hasMemberDailyCostHardLimit && member
      ? deps.repo.getMemberTodayEstimatedCost(member.id, startTime)
      : null;
  const keyTodayCost =
    hasKeyDailyCostHardLimit && effectiveKeyDailyCostLimit !== null
      ? deps.repo.getApiKeyTodayEstimatedCost(apiKeyRecord.id, startTime)
      : null;

  const reserveEntries = effectivePlanSubsidyProbed
    ? platformSelfOwnedMatchedEntries
    : baseReserveEntries;
  const maxCompoundMult = resolveMaxEligibleCompoundMultiplier(reserveEntries);
  const minCompoundMult = resolveMinEligibleCompoundMultiplier(reserveEntries);
  const reserveCandidateModels = collectWorstCaseReserveModels({
    requestModel: effectiveModelForCheck,
    matchedRoutingGroup,
    reserveEntries,
  });

  let minRemainingHardBudgetMicro = Number.POSITIVE_INFINITY;
  if (
    fourTierProbe &&
    (fourTierProbe.scopedPromoAvailableMicro > 0 || !fourTierProbe.allowPaidFallback)
  ) {
    if (fourTierProbe.authorizedTotalBudgetMicroCny !== null) {
      minRemainingHardBudgetMicro = Math.min(
        minRemainingHardBudgetMicro,
        fourTierProbe.authorizedTotalBudgetMicroCny,
      );
    }
  } else if (effectiveDualTrackEligible) {
    if (dualTrackProbe.effectiveCombinedBudgetMicroCny !== null) {
      minRemainingHardBudgetMicro = Math.min(
        minRemainingHardBudgetMicro,
        dualTrackProbe.effectiveCombinedBudgetMicroCny,
      );
    }
  } else if (hasMemberTotalCostHardLimit && effectiveMemberSpendableMicro !== null) {
    minRemainingHardBudgetMicro = Math.min(
      minRemainingHardBudgetMicro,
      effectiveMemberSpendableMicro,
    );
  }
  if (
    hasMemberDailyCostHardLimit &&
    member &&
    member.dailyCostLimitCny !== null &&
    memberTodayCost
  ) {
    minRemainingHardBudgetMicro = Math.min(
      minRemainingHardBudgetMicro,
      toMicroCnyInt(member.dailyCostLimitCny) -
        toMicroCnyInt(memberTodayCost.estimatedCostCny) -
        memberPendingMicro,
    );
  }
  if (hasKeyTotalCostHardLimit && apiKeyRecord.totalCostLimitCny !== null) {
    minRemainingHardBudgetMicro = Math.min(
      minRemainingHardBudgetMicro,
      toMicroCnyInt(apiKeyRecord.totalCostLimitCny) -
        toMicroCnyInt(apiKeyRecord.usedCostCny) -
        keyPendingMicro,
    );
  }
  if (
    hasKeyDailyCostHardLimit &&
    effectiveKeyDailyCostLimit !== null &&
    keyTodayCost
  ) {
    minRemainingHardBudgetMicro = Math.min(
      minRemainingHardBudgetMicro,
      toMicroCnyInt(effectiveKeyDailyCostLimit) -
        toMicroCnyInt(keyTodayCost.estimatedCostCny) -
        keyPendingMicro,
    );
  }
  if (hasMonthlyCostHardLimit) {
    minRemainingHardBudgetMicro = Math.min(
      minRemainingHardBudgetMicro,
      monthlyCapFloor.remainingMicro,
    );
  }
  const otherHardBudgetMinMicro = minRemainingHardBudgetMicro;
  if (effectiveOrgSnapshot) {
    minRemainingHardBudgetMicro = Math.min(minRemainingHardBudgetMicro, effectiveOrgSnapshot.minRemainingMicro);
  }

  // P0-4 & P2-1: Protocol-aware capping + true non-stream worst-case output reservation
  const ignoreOffPeakForReserve = effectivePlanSubsidyProbed;
  const outputBudget = prepareBodyAndOutputReservation({
    body,
    clientProtocol,
    isStream,
    isNonStreamSingleShot,
    hasAnyCostHardLimit,
    minRemainingHardBudgetMicro,
    ignoreOffPeakDiscount: ignoreOffPeakForReserve,
    startTime,
    fallbackInputTokens,
    requestUnits,
    effectiveModelForCheck,
    reserveCandidateModels,
    settings,
    priceMultiplier: apiKeyRecord.priceMultiplier,
    maxCompoundMult,
    reasoningSuffix,
  });
  const effectiveBody = outputBudget.effectiveBody;
  const initialReservedOutputTokens = outputBudget.initialReservedOutputTokens;
  const pendingOutputTokensOverride = outputBudget.pendingOutputTokensOverride;
  const suffixOpts = { suffixLevel: reasoningSuffix.level };

  const rawMaxCompletion = resolveExplicitMaxOutputTokens(
    effectiveBody,
    clientProtocol,
    suffixOpts,
  );

  const reserveCostCny = hasAnyCostHardLimit
    ? isNonStreamSingleShot
      ? Number.isFinite(apiKeyRecord.priceMultiplier) &&
        apiKeyRecord.priceMultiplier <= 0
        ? 0
        : Math.max(
            0.000001,
            estimateMinInputCostCny({
              now: startTime,
              inputTokens:
                options?.reserveInputTokensOverride ?? fallbackInputTokens,
              outputTokens:
                options?.reserveOutputTokensOverride !== undefined
                  ? options.reserveOutputTokensOverride
                  : clientProtocol === 'openai-images'
                    ? requestUnits * MAX_IMAGE_OUTPUT_TOKENS_PER_UNIT
                    : clientProtocol === 'openai-audio-transcriptions'
                      ? Math.min(
                          8192,
                          Math.max(512, Math.ceil(fallbackInputTokens * 2)),
                        )
                      : 0,
              requestUnits,
              requestModel: effectiveModelForCheck,
              candidateModels: reserveCandidateModels,
              modelPricing: settings.modelPricing,
              priceMultiplier: apiKeyRecord.priceMultiplier,
              merchantMultiplier: maxCompoundMult,
              ignoreOffPeakDiscount: ignoreOffPeakForReserve,
            }),
          )
      : estimatePendingCostCny({
          now: startTime,
          fallbackInputTokens,
          requestUnits,
          body: effectiveBody,
          requestModel: effectiveModelForCheck,
          candidateModels: reserveCandidateModels,
          outputTokensOverride: pendingOutputTokensOverride,
          targetProtocol: clientProtocol,
          suffixLevel: reasoningSuffix.level,
          modelPricing: settings.modelPricing,
          priceMultiplier: apiKeyRecord.priceMultiplier,
          merchantMultiplier: maxCompoundMult,
          ignoreOffPeakDiscount: ignoreOffPeakForReserve,
        })
    : 0;
  const reserveCostMicro = toMicroCnyInt(reserveCostCny);
  const minGuaranteedInputCostCny = hasAnyCostHardLimit
    ? estimateMinInputCostCny({
        now: startTime,
        inputTokens: fallbackInputTokens,
        requestUnits,
        requestModel: effectiveModelForCheck,
        candidateModels: reserveCandidateModels,
        pickMode: 'min',
        modelPricing: settings.modelPricing,
        priceMultiplier: apiKeyRecord.priceMultiplier,
        merchantMultiplier: minCompoundMult,
        ignoreOffPeakDiscount: ignoreOffPeakForReserve,
      })
    : 0;
  const minGuaranteedInputMicro = toMicroCnyInt(minGuaranteedInputCostCny);

  const fourTierDecision = orgPrep
    ? null
    : planFourTierAuthorization({
        db: deps.db,
        getPlanPendingMicro: (subId) => deps.runtime.getPlanPendingMicro(subId),
        getScopedPromoPendingMicro: (grantId) =>
          deps.runtime.getScopedPromoPendingMicro(grantId),
        ownerUserId: apiKeyRecord.ownerUserId,
        member: boundWalletForSub,
        memberPendingMicro,
        requestModel: effectiveModelForCheck,
        accessibleEntries: baseReserveEntries,
        tierCtx,
        explicitPaidAuth,
        explicitPaidFallbackPref,
        reserveCostMicro,
        minGuaranteedInputMicro,
        saleCreditsPerCny: settings.credits.saleCreditsPerCny,
        roundingMode: settings.credits.roundingMode,
        now: startTime,
      });

  const useFourTierAdmission = Boolean(
    fourTierDecision &&
      (fourTierDecision.scopedPromoAvailableMicro > 0 ||
        !fourTierDecision.allowPaidFallback),
  );

  if (useFourTierAdmission && fourTierDecision && !fourTierDecision.allowed) {
    metricsCollector.recordBudgetReserveAttempt(false);
    recordLog({
      statusCode: fourTierDecision.errorStatus,
      outcome: 'error',
      attempts: 0,
      errorSummary: fourTierDecision.errorMessage,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        fourTierDecision.errorStatus,
        fourTierDecision.errorCode ?? 'authorized_budget_insufficient',
        fourTierDecision.errorMessage,
      ),
    };
  }

  const dualTrackDecision = effectiveDualTrackEligible
    ? evalDualTrack(
        useFourTierAdmission && fourTierDecision
          ? Math.max(0, reserveCostMicro - fourTierDecision.scopedPromoReserveMicro)
          : reserveCostMicro,
        useFourTierAdmission && fourTierDecision
          ? Math.max(
              0,
              minGuaranteedInputMicro - fourTierDecision.scopedPromoAvailableMicro,
            )
          : minGuaranteedInputMicro,
      )
    : null;
  if (
    !useFourTierAdmission &&
    dualTrackDecision &&
    !dualTrackDecision.allowed
  ) {
    metricsCollector.recordBudgetReserveAttempt(false);
    const errStatus =
      dualTrackDecision.errorCode === 'wallet_arrears_subscription_frozen'
        ? 402
        : 429;
    recordLog({
      statusCode: errStatus,
      outcome: 'error',
      attempts: 0,
      errorSummary: dualTrackDecision.errorMessage,
    });
    return {
      ok: false,
      traceId,
      response: formatProtocolError(
        clientProtocol,
        errStatus,
        dualTrackDecision.errorCode ?? 'rate_limit_error',
        dualTrackDecision.errorMessage,
        dualTrackDecision.retryAfterSec
          ? { 'retry-after': String(dualTrackDecision.retryAfterSec) }
          : undefined,
      ),
    };
  }
  const isPlanSubsidyApplied = Boolean(
    (!fourTierDecision || fourTierDecision.planApplicable) &&
      dualTrackDecision?.subscriptionApplied &&
      dualTrackDecision.subscriptionId &&
      (dualTrackDecision.track === 'plan_only' ||
        dualTrackDecision.track === 'plan_plus_wallet_fallback'),
  );

  if (effectiveOrgSnapshot) {
    const orgAdm = checkOrgCascadeAdmission(effectiveOrgSnapshot, reserveCostMicro, minGuaranteedInputMicro);
    if (!orgAdm.ok) {
      metricsCollector.recordBudgetReserveAttempt(false);
      recordLog({ statusCode: orgAdm.status, outcome: 'error', attempts: 0, errorSummary: orgAdm.message });
      return { ok: false, traceId, response: formatProtocolError(clientProtocol, orgAdm.status, orgAdm.errorCode, orgAdm.message) };
    }
  }

  const hardCostBreach = checkMemberAndKeyHardCostLimits({
    clientProtocol,
    traceId,
    useFourTierAdmission,
    subscriptionApplied: Boolean(dualTrackDecision?.subscriptionApplied),
    hasMemberTotalCostHardLimit,
    hasMemberDailyCostHardLimit,
    hasKeyTotalCostHardLimit,
    hasKeyDailyCostHardLimit,
    effectiveKeyDailyCostLimit,
    keyTodayCost: keyTodayCost ?? null,
    member,
    apiKeyRecord,
    effectiveMemberSpendableMicro,
    memberPendingCost,
    memberPendingMicro,
    memberTodayCost: memberTodayCost ?? null,
    keyPendingCost,
    keyPendingMicro,
    minGuaranteedInputMicro,
    reserveCostMicro,
    recordLog,
  });
  if (hardCostBreach) return hardCostBreach;

  // 3c. Enforce per-API-key daily token hard guardrail before hitting upstreams
  if (
    apiKeyRecord.enforceDailyTokenLimit &&
    apiKeyRecord.dailyTokenSoftLimit !== null &&
    apiKeyRecord.dailyTokenSoftLimit > 0
  ) {
    const todayTokens = deps.repo.getApiKeyTodayTokens(
      apiKeyRecord.id,
      startTime,
    );
    if (todayTokens >= apiKeyRecord.dailyTokenSoftLimit) {
      const msg = `Daily token limit reached for this API key (${todayTokens}/${apiKeyRecord.dailyTokenSoftLimit}).`;
      recordLog({
        statusCode: 429,
        outcome: 'error',
        attempts: 0,
        errorSummary: msg,
      });
      return {
        ok: false,
        traceId,
        response: formatProtocolError(
          clientProtocol,
          429,
          'rate_limit_error',
          msg,
        ),
      };
    }
  }

  // 3d. Key daily cost circuit-breaker enforced inside checkMemberAndKeyHardCostLimits above.

  // 3e. Beijing-month hard caps (M5: 403 before any upstream spend)
  if (hasMonthlyCostHardLimit) {
    const monthlyBreach = checkMonthlyCap({
      db: deps.repo.getDatabase(), apiKey: apiKeyRecord, member,
      keyPendingCny: keyPendingCost, memberPendingCny: memberPendingCost,
      reserveCostCny, minGuaranteedInputCny: minGuaranteedInputCostCny, now: startTime,
    }).breach;
    if (monthlyBreach) {
      metricsCollector.recordBudgetReserveAttempt(false);
      recordLog({ statusCode: 403, outcome: 'error', attempts: 0, errorSummary: monthlyBreach.message });
      return {
        ok: false, traceId,
        response: formatProtocolError(clientProtocol, 403, 'quota_exceeded_monthly', monthlyBreach.message),
      };
    }
  }

  // 4. Acquire per-API-key AND plan-level concurrency slots before consuming RPM
  let keySlotHeld = false;
  if (
    apiKeyRecord.maxConcurrency !== null &&
    apiKeyRecord.maxConcurrency > 0
  ) {
    const keyAcquired = deps.runtime.tryAcquireKey(
      apiKeyRecord.id,
      apiKeyRecord.maxConcurrency,
    );
    if (!keyAcquired) {
      const msg = `Concurrency limit exceeded for this API key (max ${apiKeyRecord.maxConcurrency} in-flight requests).`;
      recordLog({
        statusCode: 429,
        outcome: 'error',
        attempts: 0,
        errorSummary: msg,
      });
      return {
        ok: false,
        traceId,
        response: formatProtocolError(
          clientProtocol,
          429,
          'rate_limit_error',
          msg,
          { 'retry-after': '1' },
        ),
      };
    }
    keySlotHeld = true;
  }

  let planSlotHeld = false;
  const planConcurrencyKey =
    isPlanSubsidyApplied && dualTrackDecision?.subscriptionId
      ? `sub:${dualTrackDecision.subscriptionId}`
      : '';
  const planMaxConcurrency =
    isPlanSubsidyApplied &&
    dualTrackDecision?.maxConcurrency &&
    dualTrackDecision.maxConcurrency > 0
      ? dualTrackDecision.maxConcurrency
      : null;
  if (planConcurrencyKey && planMaxConcurrency !== null) {
    const planAcquired = deps.runtime.tryAcquireKey(
      planConcurrencyKey,
      planMaxConcurrency,
    );
    if (!planAcquired) {
      if (keySlotHeld) {
        deps.runtime.releaseKey(apiKeyRecord.id);
      }
      const msg = `Subscription plan concurrency limit exceeded (max ${planMaxConcurrency} in-flight requests).`;
      recordLog({
        statusCode: 429,
        outcome: 'error',
        attempts: 0,
        errorSummary: msg,
      });
      return {
        ok: false,
        traceId,
        response: formatProtocolError(
          clientProtocol,
          429,
          'rate_limit_error',
          msg,
          { 'retry-after': '1' },
        ),
      };
    }
    planSlotHeld = true;
  }

  const releaseKeySlot = createKeySlotReleaser(
    deps.runtime,
    apiKeyRecord.id,
    keySlotHeld,
    planConcurrencyKey,
    planSlotHeld,
  );

  // Reserve pending cost synchronously in the same microtask turn as the budget checks above
  // (zero async TOCTOU gap between pre-flight check and reservation).
  const {
    reservationId,
    planReservationId,
    scopedPromoReservationId,
    effectiveAllowPlan,
    effectiveAllowGeneralPromo,
    effectiveAllowPaidFallback,
    effectiveAuthorizedMaxCreditsMicro,
  } = reserveAndRegisterProxySettlementLeases({
    runtime: deps.runtime,
    requestId,
    apiKeyId: apiKeyRecord.id,
    memberId: member?.id ?? null,
    effectiveModelForCheck,
    useFourTierAdmission,
    fourTierDecision,
    effectiveDualTrackEligible,
    dualTrackDecision,
    isPlanSubsidyApplied,
    hasAnyCostHardLimit,
    hasKeyTotalCostHardLimit,
    hasKeyDailyCostHardLimit,
    reserveCostCny,
    failoverPolicy,
  });
  const orgLeaseId = effectiveOrgSnapshot
    ? reserveAndBindOrgCascade({ requestId, runtime: deps.runtime, snapshot: effectiveOrgSnapshot, reserveCostMicro })
    : '';
  if (reservationId || planReservationId || scopedPromoReservationId || orgLeaseId) {
    metricsCollector.recordBudgetReserveAttempt(true);
  }
  const reservationController = createPendingReservationController(
    deps.runtime,
    reservationId,
    planReservationId,
    requestId,
    scopedPromoReservationId,
  );
  const releasePendingReservation = reservationController.release;

  const tryExtendStreamLease: StreamLeaseExtender | undefined =
    isStream &&
    !isNonStreamSingleShot &&
    hasAnyCostHardLimit &&
    (Boolean(reservationId) ||
      Boolean(orgLeaseId) ||
      Boolean(planReservationId) ||
      isPlanSubsidyApplied) &&
    (!Number.isFinite(apiKeyRecord.priceMultiplier) ||
      apiKeyRecord.priceMultiplier > 0)
      ? createStreamLeaseExtender({
          repo: deps.repo,
          runtime: deps.runtime,
          settings,
          apiKeyRecord,
          member: apiKeyRecord.orgId ? null : boundWalletForSub,
          effectiveModelForCheck,
          reservationId,
          initialReservedOutputTokens,
          hasMemberTotalCostHardLimit,
          hasMemberDailyCostHardLimit,
          hasKeyTotalCostHardLimit,
          hasKeyDailyCostHardLimit,
          effectiveKeyDailyCostLimit,
          hasMonthlyCostHardLimit,
          onWalletReservationCreated: (newId) =>
            reservationController.attachWalletReservation(newId),
          dualTrack:
            isPlanSubsidyApplied && dualTrackDecision?.subscriptionId
              ? {
                  subscriptionId: dualTrackDecision.subscriptionId,
                  planReservationId,
                  autoFallbackWallet: dualTrackDecision.autoFallbackWallet,
                  onWalletReservationCreated: (newId) =>
                    reservationController.attachWalletReservation(newId),
                  onPlanReservationCreated: (newPlanId) =>
                    reservationController.attachPlanReservation(newPlanId),
                }
              : null,
          orgCascade: orgPrep ? { orgLeaseId } : null,
        })
      : undefined;

  const platEntriesForFilter =
    orgPrep && hasMatchingByokForModel && !isStream && !isNonStreamSingleShot
      ? baseReserveEntries.filter((e) => !isOrgByokChannelId(e.entryChannel.id))
      : [];
  const orgFilteredEntries = filterOrgEntriesForPlatformWallet({
    orgPrep, hasMatchingByokForModel, eligibleEntries, reserveCostMicro,
    minGuaranteedInputMicro, otherHardBudgetMinMicro,
    nonStreamPlatformBudgetInput: platEntriesForFilter.length > 0 ? {
      body, clientProtocol, ignoreOffPeakDiscount: ignoreOffPeakForReserve,
      startTime, fallbackInputTokens, requestUnits, effectiveModelForCheck,
      reserveCandidateModels: collectWorstCaseReserveModels({ requestModel: effectiveModelForCheck, matchedRoutingGroup, reserveEntries: platEntriesForFilter }),
      settings, priceMultiplier: apiKeyRecord.priceMultiplier,
      maxCompoundMult: resolveMaxEligibleCompoundMultiplier(platEntriesForFilter), reasoningSuffix,
    } : null,
  });
  const effectiveEligibleEntries = isPlanSubsidyApplied
    ? orgFilteredEntries.eligibleEntries.filter(isPlatformSelfOwnedEntry)
    : orgFilteredEntries.eligibleEntries;

  logHandle.closeAuthSpan();
  return {
    ok: true,
    ctx: {
      startTime,
      requestId,
      traceId,
      spans,
      apiKeyRecord,
      member,
      settings,
      requestModel,
      routableModel: effectiveModelForCheck,
      reasoningSuffix,
      aliasedFromModel,
      requestUnits,
      isStream,
      body,
      effectiveBody,
      fallbackInputTokens,
      estimatedPromptTokens,
      rawMaxCompletion,
      allChannels,
      eligibleEntries: effectiveEligibleEntries,
      exposeInternalChannelHeader,
      hasAnyCostHardLimit,
      reserveCostCny,
      initialReservedOutputTokens,
      nonStreamMaxOutputCap: outputBudget.nonStreamMaxOutputCap,
      tryExtendStreamLease,
      reservationId,
      subscriptionHint: effectiveAllowPlan
        ? buildProxySubscriptionHint(dualTrackDecision)
        : null,
      tierCtx,
      failoverPolicy,
      authorizedMaxCreditsMicro: effectiveAuthorizedMaxCreditsMicro,
      allowPaidFallback: effectiveAllowPaidFallback,
      allowGeneralPromo: effectiveAllowGeneralPromo,
      planApplicable: effectiveAllowPlan,
      orgByokStrategy: orgPrep?.strategy ?? null,
      orgPlatformWalletDeficitMessage: orgFilteredEntries.orgPlatformWalletDeficitMessage,
      orgLeaseId,
      orgReservedCostMicro: orgLeaseId ? reserveCostMicro : 0,
      moderationFlagged: preModeration.flagged,
      releasePendingReservation,
      recordLog,
      setTpmReconciler,
      releaseKeySlot,
    },
  };
}
