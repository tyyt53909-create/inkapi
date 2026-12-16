import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { isClientIpAllowed } from '../core/key-pool-and-ip.js';
import { resolveApiKeyModelAlias } from '../core/model-aliases.js';
import type { MysteryShopperEngine } from '../core/mystery-shopper.js';
import type { AlertNotifier } from '../core/notifier.js';
import {
  checkOrgCascadeAdmission,
  inspectOrgCascadeSnapshot,
  waiveOrgWalletBalanceForByok,
} from '../core/orgs/budget-cascade.js';
import { hasOrgPermission, isOrgByokChannelId } from '../core/orgs/types.js';
import { handleProxyRequest, type ProxyDeps } from '../core/proxy.js';
import {
  getFlashErrorGuideByCode,
  resolveFlashErrorGuide,
  type FlashErrorGuide,
} from '../core/proxy/error-guide.js';
import {
  buildKeyQuotaReport,
  getApiKeyMonthlyCostCny,
  resolveKeyScopedChannelEntries,
} from '../core/quota-billing.js';
import {
  buildRoutePlan,
  filterResolvedEntriesForModel,
  isKeyModelAllowed,
  selectUpstreamProtocol,
} from '../core/router.js';
import { parseExplicitChannelTarget } from '../core/routing-groups.js';
import {
  evaluateChannelModelAccess,
  extractExplicitPaidAuthorization,
  resolveCallerPlanTierContext,
} from '../core/router/tier-gate.js';
import { getWalletSpendableMicro } from '../db/repositories.js';
import type { RuntimeState } from '../core/runtime-state.js';
import type { UsagePoller } from '../core/usage-poller.js';
import {
  getMerchantPortalRepository,
  type MerchantPortalRepository,
} from '../db/merchant-portal-repo.js';
import { getOrgRepository } from '../db/org-repo.js';
import { isProtocolAllowedByKeyScopes } from '../db/repositories/helpers.js';
import type { ApiKeyRecord, FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { getClientIp } from './auth.js';

export interface KeyTestDeps {
  config?: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
  merchantPortal?: MerchantPortalRepository;
  usagePoller?: UsagePoller;
  notifier?: AlertNotifier;
  mysteryShopper?: MysteryShopperEngine;
}

export interface KeyTestCheckItem {
  ok: boolean;
  code: string;
  message: string;
}

export type KeyTestPingProtocol =
  | 'openai-chat'
  | 'anthropic'
  | 'openai-responses'
  | 'gemini';

const PING_PROTOCOL_PRIORITY: readonly KeyTestPingProtocol[] = [
  'openai-chat',
  'anthropic',
  'openai-responses',
  'gemini',
];

function resolveAllowedPingProtocols(
  scopes?: readonly string[] | null,
): KeyTestPingProtocol[] {
  return PING_PROTOCOL_PRIORITY.filter((proto) =>
    isProtocolAllowedByKeyScopes(scopes, proto),
  );
}

function buildSyntheticPingRequest(
  protocol: KeyTestPingProtocol,
  model: string,
  forwardedHeaders: Record<string, string>,
  signal: AbortSignal,
): { routePath: string; request: Request } {
  if (protocol === 'anthropic') {
    return {
      routePath: '/v1/messages',
      request: new Request('http://127.0.0.1/v1/messages', {
        method: 'POST',
        headers: {
          ...forwardedHeaders,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 16,
          messages: [{ role: 'user', content: 'Reply with OK' }],
          stream: false,
        }),
        signal,
      }),
    };
  }
  if (protocol === 'openai-responses') {
    return {
      routePath: '/v1/responses',
      request: new Request('http://127.0.0.1/v1/responses', {
        method: 'POST',
        headers: forwardedHeaders,
        body: JSON.stringify({
          model,
          input: 'Reply with OK',
          max_output_tokens: 16,
          stream: false,
        }),
        signal,
      }),
    };
  }
  if (protocol === 'gemini') {
    const encodedModel = encodeURIComponent(model);
    return {
      routePath: '/v1beta/models/*',
      request: new Request(
        `http://127.0.0.1/v1beta/models/${encodedModel}:generateContent`,
        {
          method: 'POST',
          headers: forwardedHeaders,
          body: JSON.stringify({
            model,
            stream: false,
            contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }],
            generationConfig: { maxOutputTokens: 16, temperature: 0 },
          }),
          signal,
        },
      ),
    };
  }
  return {
    routePath: '/v1/chat/completions',
    request: new Request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: forwardedHeaders,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with OK' }],
        max_tokens: 8,
        temperature: 0,
        stream: false,
      }),
      signal,
    }),
  };
}

export interface KeyTestPingResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  resolvedModel: string;
  replyPreview: string | null;
  errorMessage: string | null;
  traceId: string | null;
  protocol?: KeyTestPingProtocol;
}

export interface KeyTestResponse {
  ok: boolean;
  mode: 'preflight' | 'ping';
  keyId: string;
  keyPrefix: string;
  checkedAt: number;
  latencyMs: number;
  targetModel: string | null;
  resolvedModel: string | null;
  availableModelCount: number;
  sampleModels: string[];
  eligibleChannelCount: number;
  checks: {
    keyActive: KeyTestCheckItem;
    ipAllowlist: KeyTestCheckItem;
    quotaAndLimits: KeyTestCheckItem;
    modelRouting: KeyTestCheckItem;
  };
  ping: KeyTestPingResult | null;
  errorGuide: FlashErrorGuide | null;
}

export const keyTestBodySchema = z.object({
  keyId: z.string().trim().min(1).max(80).optional(),
  apiKey: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  mode: z.enum(['preflight', 'ping']).optional().default('preflight'),
});

const WINDOW_MS = 60_000;
const PREFLIGHT_LIMIT_PER_MIN = 30;
const PING_LIMIT_PER_MIN = 6;
const MAX_LIMITER_KEYS = 5_000;

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  public check(
    bucketKey: string,
    maxRequests: number,
    now = Date.now(),
  ): { allowed: true } | { allowed: false; retryAfterSec: number } {
    if (this.hits.size >= MAX_LIMITER_KEYS && !this.hits.has(bucketKey)) {
      this.evictExpired(now);
    }
    const cutoff = now - WINDOW_MS;
    const prev = this.hits.get(bucketKey) ?? [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length >= maxRequests) {
      const oldest = active[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
      this.hits.set(bucketKey, active);
      return { allowed: false, retryAfterSec };
    }
    active.push(now);
    this.hits.set(bucketKey, active);
    return { allowed: true };
  }

  private evictExpired(now: number): void {
    const cutoff = now - WINDOW_MS;
    for (const [k, list] of this.hits.entries()) {
      const active = list.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.hits.delete(k);
      } else {
        this.hits.set(k, active);
      }
    }
    if (this.hits.size >= MAX_LIMITER_KEYS) {
      const toDelete = Math.ceil(this.hits.size * 0.25);
      let removed = 0;
      for (const k of this.hits.keys()) {
        this.hits.delete(k);
        removed += 1;
        if (removed >= toDelete) break;
      }
    }
  }

  public clear(): void {
    this.hits.clear();
  }
}

const keyTestRateLimiter = new SlidingWindowRateLimiter();

export function resetKeyTestRateLimiters(): void {
  keyTestRateLimiter.clear();
}

function checkRateLimitForKeyTest(
  actorKey: string,
  clientIp: string,
  mode: 'preflight' | 'ping',
  now: number,
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const limit = mode === 'ping' ? PING_LIMIT_PER_MIN : PREFLIGHT_LIMIT_PER_MIN;
  const userCheck = keyTestRateLimiter.check(`u:${mode}:${actorKey}`, limit, now);
  if (!userCheck.allowed) return userCheck;
  const ipCheck = keyTestRateLimiter.check(`ip:${mode}:${clientIp}`, limit, now);
  if (!ipCheck.allowed) return ipCheck;
  return { allowed: true };
}

function extractReplyPreview(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  // OpenAI Chat Completions
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const msg = first?.message as Record<string, unknown> | undefined;
  if (typeof msg?.content === 'string' && msg.content.trim()) {
    return msg.content.trim().slice(0, 80);
  }
  // Anthropic Messages
  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (
        block &&
        typeof block === 'object' &&
        typeof (block as Record<string, unknown>).text === 'string' &&
        ((block as Record<string, unknown>).text as string).trim()
      ) {
        return ((block as Record<string, unknown>).text as string)
          .trim()
          .slice(0, 80);
      }
    }
  }
  // OpenAI Responses API
  if (typeof obj.output_text === 'string' && obj.output_text.trim()) {
    return obj.output_text.trim().slice(0, 80);
  }
  if (Array.isArray(obj.output)) {
    for (const item of obj.output) {
      const content = (item as Record<string, unknown> | undefined)?.content;
      if (Array.isArray(content)) {
        for (const part of content) {
          const text = (part as Record<string, unknown> | undefined)?.text;
          if (typeof text === 'string' && text.trim()) {
            return text.trim().slice(0, 80);
          }
        }
      }
    }
  }
  // Gemini generateContent
  if (Array.isArray(obj.candidates)) {
    const firstCand = obj.candidates[0] as Record<string, unknown> | undefined;
    const content = firstCand?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const part of parts) {
      const text = (part as Record<string, unknown> | undefined)?.text;
      if (typeof text === 'string' && text.trim()) {
        return text.trim().slice(0, 80);
      }
    }
  }
  return null;
}

function extractErrorFromBody(payload: unknown): {
  message: string | null;
  type: string | null;
  guide: unknown | null;
} {
  if (!payload || typeof payload !== 'object') {
    return { message: null, type: null, guide: null };
  }
  const obj = payload as Record<string, unknown>;
  const errObj =
    obj.error && typeof obj.error === 'object'
      ? (obj.error as Record<string, unknown>)
      : null;
  const message =
    typeof errObj?.message === 'string'
      ? errObj.message
      : typeof obj.message === 'string'
        ? obj.message
        : null;
  const type =
    typeof errObj?.type === 'string'
      ? errObj.type
      : typeof errObj?.code === 'string'
        ? errObj.code
        : typeof obj.error === 'string'
          ? obj.error
          : null;
  const guide = errObj?.flash_guide ?? obj.errorGuide ?? null;
  return { message, type, guide };
}

export async function executeKeyConnectivityTest(
  c: Context,
  params: {
    deps: KeyTestDeps;
    apiKey: ApiKeyRecord;
    actorKey: string;
    mode: 'preflight' | 'ping';
    requestedModel?: string;
    isOperator: boolean;
  },
): Promise<Response> {
  const { deps, apiKey, actorKey, mode, requestedModel, isOperator } = params;
  const startTime = Date.now();
  const clientIp = deps.config
    ? getClientIp(c, deps.config)
    : c.req.header('x-real-ip')?.trim() || '127.0.0.1';

  const rl = checkRateLimitForKeyTest(actorKey, clientIp, mode, startTime);
  if (!rl.allowed) {
    c.header('retry-after', String(rl.retryAfterSec));
    return c.json(
      {
        error: 'rate_limit_error',
        message:
          mode === 'ping'
            ? `真实连通性探活过于频繁，请 ${rl.retryAfterSec} 秒后重试`
            : `连通性检测请求过于频繁，请 ${rl.retryAfterSec} 秒后重试`,
        retryAfterSec: rl.retryAfterSec,
      },
      429,
    );
  }

  const settings = deps.db.getSystemSettings();
  const orgId = apiKey.orgId?.trim() || '';
  const isOrgKey = orgId.length > 0;
  // Strictly isolate Org-scoped keys from personal wallets
  const member =
    !isOrgKey && apiKey.memberId
      ? deps.repo.getMemberById(apiKey.memberId) ?? null
      : null;
  const orgInspect = isOrgKey
    ? inspectOrgCascadeSnapshot({
        db: deps.db,
        runtime: deps.runtime,
        apiKeyRecord: apiKey,
        now: startTime,
      })
    : null;

  // 1. Key active / expiry / owner / org / member check
  let keyActive: KeyTestCheckItem = {
    ok: true,
    code: 'ok',
    message: '子 Key 状态正常',
  };
  if (!apiKey.enabled) {
    keyActive = {
      ok: false,
      code: 'err_invalid_api_key',
      message: 'API key is disabled',
    };
  } else if (apiKey.expiresAt !== null && startTime >= apiKey.expiresAt) {
    keyActive = {
      ok: false,
      code: 'err_api_key_expired',
      message: 'API key has expired',
    };
  } else {
    const ownerBlock = deps.repo.getKeyOwnerBlockReason(apiKey);
    if (ownerBlock) {
      keyActive = { ok: false, code: 'owner_blocked', message: ownerBlock };
    } else if (isOrgKey && orgInspect && !orgInspect.ok) {
      keyActive = {
        ok: false,
        code: orgInspect.errorCode,
        message: orgInspect.message,
      };
    } else if (member && !member.enabled) {
      keyActive = {
        ok: false,
        code: 'member_disabled',
        message: 'Assigned member/team is disabled.',
      };
    }
  }

  // 2. IP allowlist check
  let ipAllowlist: KeyTestCheckItem = {
    ok: true,
    code: 'ok',
    message:
      apiKey.allowedIps && apiKey.allowedIps.length > 0
        ? `当前出口 IP (${clientIp}) 在白名单允许范围内`
        : '未启用 IP 白名单限制',
  };
  if (
    apiKey.allowedIps &&
    apiKey.allowedIps.length > 0 &&
    !isClientIpAllowed(clientIp, apiKey.allowedIps)
  ) {
    ipAllowlist = {
      ok: false,
      code: 'err_ip_not_allowed',
      message: `IP address is not allowed (${clientIp})`,
    };
  }

  // Resolve visible channels & target model first so `byok_first` zero-wallet waiver
  // matches the proxy hot path (`resolveOrgByokFirstSnapshot`).
  const portalRepo = getMerchantPortalRepository(deps.db, deps.merchantPortal);
  const explicitPaidAuth = extractExplicitPaidAuthorization(c.req.raw.headers);
  const resolved = resolveKeyScopedChannelEntries({
    db: deps.db,
    repo: deps.repo,
    runtime: deps.runtime,
    apiKey,
    member,
    settings,
    merchantPortal: portalRepo,
    masterSecret: deps.config?.secret,
    explicitPaidAuth,
    now: startTime,
  });
  const exposedModels = resolved.exposedModels;
  const allowedPingProtocols = resolveAllowedPingProtocols(apiKey.scopes);

  const requested = requestedModel?.trim() || '';
  const orgWalletZeroOrLess = Boolean(
    isOrgKey &&
      orgInspect?.ok &&
      orgInspect.snapshot.orgWalletBalanceMicroCny -
        orgInspect.snapshot.orgPendingMicro <=
        0,
  );
  const firstByokExposedModel =
    isOrgKey &&
    resolved.orgByokStrategy === 'byok_first' &&
    orgWalletZeroOrLess
      ? exposedModels.find((m) =>
          filterResolvedEntriesForModel(resolved.eligibleEntries, m, settings).some(
            (entry) =>
              isOrgByokChannelId(entry.entryChannel.id) &&
              allowedPingProtocols.some(
                (proto) =>
                  selectUpstreamProtocol(entry.physicalChannel, proto) !== null,
              ),
          ),
        ) ?? null
      : null;

  const defaultCandidate =
    requested ||
    (isOrgKey && resolved.orgByokStrategy === 'byok_only'
      ? exposedModels[0] ?? null
      : firstByokExposedModel ??
        (settings.publicModelId && exposedModels.includes(settings.publicModelId)
          ? settings.publicModelId
          : exposedModels[0] ?? settings.publicModelId ?? null));

  let resolvedModel: string | null = defaultCandidate;
  if (defaultCandidate) {
    const aliasResult = resolveApiKeyModelAlias(
      defaultCandidate,
      apiKey.modelAliases ?? {},
    );
    resolvedModel = aliasResult.resolvedModel;
  }

  const hasMatchingByokForTest = Boolean(
    isOrgKey &&
      orgInspect?.ok &&
      orgInspect.snapshot.byokStrategy === 'byok_first' &&
      resolvedModel &&
      allowedPingProtocols.length > 0 &&
      filterResolvedEntriesForModel(
        resolved.eligibleEntries,
        resolvedModel,
        settings,
      ).some(
        (entry) =>
          isOrgByokChannelId(entry.entryChannel.id) &&
          allowedPingProtocols.some(
            (proto) =>
              selectUpstreamProtocol(entry.physicalChannel, proto) !== null,
          ),
      ),
  );

  // 3. Budget & rate limits check
  let quotaAndLimits: KeyTestCheckItem = {
    ok: true,
    code: 'ok',
    message: '额度与限流状态正常',
  };
  const report = buildKeyQuotaReport({
    apiKey,
    member,
    repo: deps.repo,
    runtime: deps.runtime,
    settings,
    merchantPortal: deps.merchantPortal,
    masterSecret: deps.config?.secret,
    now: startTime,
  });

  if (isOrgKey) {
    if (!orgInspect || !orgInspect.ok) {
      quotaAndLimits = {
        ok: false,
        code: orgInspect?.errorCode ?? 'org_suspended',
        message: orgInspect?.message ?? '所属团队空间不可用',
      };
    } else {
      const effectiveOrgSnap = hasMatchingByokForTest
        ? waiveOrgWalletBalanceForByok(orgInspect.snapshot)
        : orgInspect.snapshot;
      const orgAdm = checkOrgCascadeAdmission(effectiveOrgSnap, 0, 1);
      if (!orgAdm.ok) {
        quotaAndLimits = {
          ok: false,
          code: orgAdm.errorCode,
          message: orgAdm.message,
        };
      }
    }
  }

  if (!quotaAndLimits.ok) {
    // Already failed at org cascade budget layer
  } else if (
    report.member &&
    report.member.enforceTotalCostLimit &&
    report.member.totalCostLimitCny !== null &&
    (report.limits.memberRemainingTotalCostCny ?? 0) <= 0
  ) {
    quotaAndLimits = {
      ok: false,
      code: 'err_member_total_budget_reached',
      message: 'Total cost budget limit reached for member',
    };
  } else if (
    report.member &&
    report.member.enforceDailyCostLimit &&
    report.member.dailyCostLimitCny !== null &&
    (report.limits.memberRemainingDailyCostCny ?? 0) <= 0
  ) {
    quotaAndLimits = {
      ok: false,
      code: 'err_member_daily_budget_reached',
      message: 'Daily cost budget limit reached for member',
    };
  } else if (
    apiKey.enforceTotalCostLimit &&
    apiKey.totalCostLimitCny !== null &&
    (report.limits.remainingTotalCostCny ?? 0) <= 0
  ) {
    quotaAndLimits = {
      ok: false,
      code: 'err_key_total_limit_reached',
      message: 'Total cost budget limit reached for this API key',
    };
  } else if (
    apiKey.enforceDailyCostLimit &&
    apiKey.dailyCostSoftLimitCny !== null &&
    (report.limits.remainingDailyCostCny ?? 0) <= 0
  ) {
    quotaAndLimits = {
      ok: false,
      code: 'err_key_daily_limit_reached',
      message: 'Daily cost budget limit reached for this API key',
    };
  } else if (
    apiKey.enforceMonthlyCostLimit &&
    apiKey.monthlyCostLimitCny !== null &&
    apiKey.monthlyCostLimitCny !== undefined &&
    getApiKeyMonthlyCostCny(deps.db, apiKey.id, startTime) >=
      apiKey.monthlyCostLimitCny
  ) {
    quotaAndLimits = {
      ok: false,
      code: 'err_key_monthly_limit_reached',
      message: 'Monthly cost budget limit reached for this API key',
    };
  } else if (
    apiKey.enforceDailyTokenLimit &&
    apiKey.dailyTokenSoftLimit !== null &&
    report.usage.todayTokens >= apiKey.dailyTokenSoftLimit
  ) {
    quotaAndLimits = {
      ok: false,
      code: 'err_key_daily_limit_reached',
      message: 'Daily token limit reached for this API key',
    };
  } else if (
    apiKey.maxConcurrency !== null &&
    apiKey.maxConcurrency > 0 &&
    deps.runtime.getKeyActiveCount(apiKey.id) >= apiKey.maxConcurrency
  ) {
    quotaAndLimits = {
      ok: false,
      code: 'err_key_rpm_or_concurrency_limit',
      message: 'Concurrency limit exceeded for this API key',
    };
  }

  // 4. Visible channels & model routing check (Org-scoped & BYOK-aware)
  let selectedPingProtocol: KeyTestPingProtocol | null =
    allowedPingProtocols[0] ?? null;

  let modelRouting: KeyTestCheckItem = {
    ok: true,
    code: 'ok',
    message: '已匹配可用路由线路与模型',
  };

  if (allowedPingProtocols.length === 0) {
    modelRouting = {
      ok: false,
      code: 'scope_not_allowed',
      message: `API key "${apiKey.name}" is not permitted for any ping-capable inference protocol (scope_not_allowed).`,
    };
  } else if (resolved.sourceFilteredAll) {
    modelRouting = {
      ok: false,
      code: 'err_source_pref_filtered_all',
      message: 'No enabled channels match your allowed resource source preference',
    };
  } else if (resolved.groupFilteredAll) {
    modelRouting = {
      ok: false,
      code: 'err_group_filtered_all',
      message: 'No enabled channels available in allowed channel groups',
    };
  } else if (resolved.eligibleEntries.length === 0 || !resolvedModel) {
    modelRouting = {
      ok: false,
      code: 'err_no_accessible_channel_for_model',
      message: 'No accessible upstream channels available for model',
    };
  } else if (
    !isKeyModelAllowed(apiKey, resolvedModel) ||
    (member &&
      member.allowedModels.length > 0 &&
      !isKeyModelAllowed({ allowedModels: member.allowedModels }, resolvedModel))
  ) {
    modelRouting = {
      ok: false,
      code: 'err_key_model_not_permitted',
      message: `API key is not permitted to use model "${resolvedModel}"`,
    };
  } else {
    // Enforce unified per-model entitlement (handles explicit `@channel/model` pins,
    // model aliases, model-scoped promos, and explicit paid authorization).
    const pinProbe = parseExplicitChannelTarget(
      resolvedModel,
      resolved.eligibleEntries,
    );
    const effectiveCheckModel = pinProbe.matched
      ? pinProbe.actualModel
      : resolvedModel;
    const candidateEntries = pinProbe.matched
      ? pinProbe.entries
      : resolved.eligibleEntries;

    let tierFilteredForModel = candidateEntries;
    let modelTierRequiresPaidAuth = false;
    let modelTierBlocked = false;
    if (!isOrgKey) {
      const callerWalletId =
        member?.id ??
        apiKey.memberId ??
        deps.repo.getUserWalletMemberId(apiKey.ownerUserId);
      const tierCtx = resolveCallerPlanTierContext({
        db: deps.db,
        ownerUserId: apiKey.ownerUserId,
        walletMemberId: callerWalletId,
        walletSpendableMicro: member ? getWalletSpendableMicro(member) : null,
        explicitPaidAuth,
        now: startTime,
      });
      tierFilteredForModel = [];
      for (const entry of candidateEntries) {
        const dec = evaluateChannelModelAccess(
          entry.entryChannel,
          effectiveCheckModel,
          tierCtx,
        );
        if (dec.allowed) {
          tierFilteredForModel.push(entry);
        } else if (
          filterResolvedEntriesForModel([entry], effectiveCheckModel, settings)
            .length > 0
        ) {
          modelTierBlocked = true;
          if (dec.accessMode === 'requires_paid_auth') {
            modelTierRequiresPaidAuth = true;
          }
        }
      }
    }

    let matchedPlan: ReturnType<typeof buildRoutePlan> | null = null;
    let firstPlan: ReturnType<typeof buildRoutePlan> | null = null;
    for (const proto of allowedPingProtocols) {
      const plan = buildRoutePlan({
        channels: tierFilteredForModel.map((e) => e.physicalChannel),
        resolvedEntries: tierFilteredForModel,
        clientProtocol: proto,
        runtime: deps.runtime,
        fingerprint: `key-test:${apiKey.id}:${effectiveCheckModel}`,
        requestModel: effectiveCheckModel,
        settings,
        now: startTime,
        usdToCnyRate: settings.relayQuota.usdToCnyRate,
      });
      if (!firstPlan) firstPlan = plan;
      if (plan.candidates.length > 0) {
        matchedPlan = plan;
        selectedPingProtocol = proto;
        break;
      }
    }
    if (!matchedPlan) {
      if (modelTierBlocked && tierFilteredForModel.length === 0) {
        modelRouting = {
          ok: false,
          code: modelTierRequiresPaidAuth
            ? 'paid_authorization_required'
            : 'plan_tier_required',
          message: modelTierRequiresPaidAuth
            ? `Model "${effectiveCheckModel}" requires explicit paid authorization`
            : `Current plan or scoped trial does not permit model "${effectiveCheckModel}"`,
        };
      } else {
        modelRouting = {
          ok: false,
          code: 'err_no_accessible_channel_for_model',
          message:
            (firstPlan?.modelMatchedChannelCount ?? 0) === 0
              ? `No accessible upstream channels available for model "${effectiveCheckModel}"`
              : 'All compatible upstream channels are temporarily unavailable.',
        };
      }
    }
  }

  const preflightOk =
    keyActive.ok && ipAllowlist.ok && quotaAndLimits.ok && modelRouting.ok;

  let pingResult: KeyTestPingResult | null = null;
  let errorGuide: FlashErrorGuide | null = null;

  if (!preflightOk) {
    const firstFailed = [
      keyActive,
      ipAllowlist,
      quotaAndLimits,
      modelRouting,
    ].find((item) => !item.ok);
    if (firstFailed) {
      errorGuide =
        getFlashErrorGuideByCode(firstFailed.code) ??
        resolveFlashErrorGuide({
          status: 403,
          errorType: firstFailed.code,
          message: firstFailed.message,
        });
    }
  }

  if (
    mode === 'ping' &&
    preflightOk &&
    defaultCandidate &&
    selectedPingProtocol &&
    deps.config
  ) {
    const pingStart = Date.now();
    const proxyDeps: ProxyDeps = {
      config: deps.config,
      db: deps.db,
      repo: deps.repo,
      runtime: deps.runtime,
      merchantPortal: portalRepo,
      usagePoller: deps.usagePoller,
      notifier: deps.notifier,
      mysteryShopper: deps.mysteryShopper,
    };

    const forwardedHeaders: Record<string, string> = {
      'content-type': 'application/json',
      ...(c.req.header('x-forwarded-for')
        ? { 'x-forwarded-for': c.req.header('x-forwarded-for')! }
        : {}),
      ...(c.req.header('x-real-ip')
        ? { 'x-real-ip': c.req.header('x-real-ip')! }
        : {}),
      ...(c.req.header('user-agent')
        ? { 'user-agent': c.req.header('user-agent')! }
        : {}),
    };

    const { routePath, request: syntheticReq } = buildSyntheticPingRequest(
      selectedPingProtocol,
      defaultCandidate,
      forwardedHeaders,
      c.req.raw.signal,
    );

    const subApp = new Hono();
    const pingProtocol = selectedPingProtocol;
    subApp.post(routePath, (subCtx) =>
      handleProxyRequest(subCtx, pingProtocol, proxyDeps, apiKey),
    );

    const proxyResp = await subApp.fetch(syntheticReq, c.env);
    const pingLatencyMs = Date.now() - pingStart;
    const rawBody = await proxyResp.text().catch(() => '');
    let parsedJson: unknown = null;
    try {
      parsedJson = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedJson = null;
    }

    const traceId = proxyResp.headers.get('x-trace-id') ?? null;
    const actualResolvedModel =
      proxyResp.headers.get('x-flash-studio-resolved-model') ??
      resolvedModel ??
      defaultCandidate;

    if (proxyResp.ok) {
      pingResult = {
        ok: true,
        httpStatus: proxyResp.status,
        latencyMs: pingLatencyMs,
        resolvedModel: actualResolvedModel,
        replyPreview: extractReplyPreview(parsedJson),
        errorMessage: null,
        traceId,
        protocol: pingProtocol,
      };
    } else {
      const extracted = extractErrorFromBody(parsedJson);
      errorGuide =
        (extracted.guide as FlashErrorGuide | null) ??
        resolveFlashErrorGuide({
          status: proxyResp.status,
          errorType: extracted.type ?? undefined,
          message: extracted.message ?? '',
          protocol: pingProtocol,
        });
      pingResult = {
        ok: false,
        httpStatus: proxyResp.status,
        latencyMs: pingLatencyMs,
        resolvedModel: actualResolvedModel,
        replyPreview: null,
        errorMessage:
          extracted.message ??
          (isOperator ? rawBody.slice(0, 200) : `HTTP ${proxyResp.status}`),
        traceId,
        protocol: pingProtocol,
      };
    }
  }

  const finalOk =
    mode === 'ping' ? Boolean(preflightOk && pingResult?.ok) : preflightOk;

  const payload: KeyTestResponse = {
    ok: finalOk,
    mode,
    keyId: apiKey.id,
    keyPrefix: apiKey.keyPrefix,
    checkedAt: startTime,
    latencyMs: Date.now() - startTime,
    targetModel: defaultCandidate,
    resolvedModel,
    availableModelCount: exposedModels.length,
    sampleModels: exposedModels.slice(0, 10),
    eligibleChannelCount: resolved.eligibleEntries.length,
    checks: {
      keyActive,
      ipAllowlist,
      quotaAndLimits,
      modelRouting,
    },
    ping: pingResult,
    errorGuide,
  };

  return c.json(payload, 200);
}

function authorizeUserKeyTestAccess(
  deps: KeyTestDeps,
  user: { id: string; role?: string },
  candidate: ApiKeyRecord | undefined,
):
  | { ok: true; key: ApiKeyRecord }
  | { ok: false; status: 403 | 404; error: string; message: string } {
  if (!candidate) {
    return {
      ok: false,
      status: 404,
      error: 'not_found',
      message: '子 Key 不存在或无权访问',
    };
  }
  const orgId = candidate.orgId?.trim();
  if (orgId) {
    if (user.role === 'operator') {
      return { ok: true, key: candidate };
    }
    const orgRepo = getOrgRepository(deps.db);
    const org = orgRepo.getOrgById(orgId);
    if (!org || org.status !== 'active') {
      return {
        ok: false,
        status: 403,
        error: 'org_suspended',
        message: '所属团队空间不存在或已停用，无权测试该团队子 Key',
      };
    }
    const membership = orgRepo.getMembership(orgId, user.id);
    if (!membership || membership.status !== 'active') {
      return {
        ok: false,
        status: 403,
        error: 'org_membership_revoked',
        message: '你已不再是该团队的活跃成员，无权测试该团队子 Key',
      };
    }
    if (hasOrgPermission(membership, 'keys.manage_all')) {
      return { ok: true, key: candidate };
    }
    if (
      hasOrgPermission(membership, 'keys.manage_own') &&
      candidate.ownerUserId === user.id
    ) {
      return { ok: true, key: candidate };
    }
    return {
      ok: false,
      status: 403,
      error: 'forbidden',
      message: '当前团队角色无权测试该团队子 Key',
    };
  }
  if (candidate.ownerUserId === user.id) {
    return { ok: true, key: candidate };
  }
  return {
    ok: false,
    status: 404,
    error: 'not_found',
    message: '子 Key 不存在或无权访问',
  };
}

export function registerMeKeyTestRoutes(
  router: Hono,
  deps: KeyTestDeps,
): void {
  router.post('/keys/test', async (c) => {
    const user = c.get('user')!;
    const body = await c.req.json().catch(() => ({}));
    const parsed = keyTestBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    const candidate: ApiKeyRecord | undefined = parsed.data.keyId
      ? deps.repo.getApiKeyById(parsed.data.keyId)
      : parsed.data.apiKey
        ? deps.repo.verifyClientApiKey(parsed.data.apiKey)
        : undefined;
    const access = authorizeUserKeyTestAccess(deps, user, candidate);
    if (!access.ok) {
      return c.json(
        { error: access.error, message: access.message },
        access.status,
      );
    }
    return executeKeyConnectivityTest(c, {
      deps,
      apiKey: access.key,
      actorKey: user.id,
      mode: parsed.data.mode,
      requestedModel: parsed.data.model,
      isOperator: user.role === 'operator',
    });
  });

  router.post('/keys/:id/test', async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id');
    const candidate = deps.repo.getApiKeyById(id);
    const access = authorizeUserKeyTestAccess(deps, user, candidate);
    if (!access.ok) {
      return c.json(
        { error: access.error, message: access.message },
        access.status,
      );
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = keyTestBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    return executeKeyConnectivityTest(c, {
      deps,
      apiKey: access.key,
      actorKey: user.id,
      mode: parsed.data.mode,
      requestedModel: parsed.data.model,
      isOperator: user.role === 'operator',
    });
  });
}
