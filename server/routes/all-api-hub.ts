import { Hono, type Context } from 'hono';
import type { AppConfig } from '../config.js';
import { roundMicroCny } from '../core/billing-chain.js';
import { isClientIpAllowed } from '../core/key-pool-and-ip.js';
import {
  inspectOrgCascadeSnapshot,
  type OrgCascadeSnapshot,
} from '../core/orgs/budget-cascade.js';
import { extractClientApiKey } from '../core/proxy.js';
import {
  buildKeyQuotaReport,
  computeOrgKeyEffectiveQuota,
  resolveKeyScopedChannelEntries,
} from '../core/quota-billing.js';
import type { RuntimeState } from '../core/runtime-state.js';
import type { IdentityRepository, UserRecord } from '../db/identity-repo.js';
import type { MerchantPortalRepository } from '../db/merchant-portal-repo.js';
import { OAuthReferralRepository } from '../db/oauth-referral-repo.js';
import { resolvePublicExposedModels } from '../db/oauth-state-helpers.js';
import {
  getWalletSpendable,
  type ApiKeyRecord,
  type FlashRepository,
  type MemberRecord,
} from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { getClientIp } from './auth.js';

export interface AllApiHubRoutesDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  runtime: RuntimeState;
  merchantPortal?: MerchantPortalRepository;
  oauthRepo?: OAuthReferralRepository;
}

const ONE_API_QUOTA_PER_USD = 500_000;
const DEFAULT_USD_TO_CNY = 7.2;

type ResolvedHubCaller =
  | {
      ok: true;
      authMode: 'api_key';
      apiKey: ApiKeyRecord;
      member: MemberRecord | null;
      user: UserRecord | null;
      orgSnapshot: OrgCascadeSnapshot | null;
    }
  | {
      ok: true;
      authMode: 'session';
      apiKey: null;
      member: MemberRecord | null;
      user: UserRecord;
      orgSnapshot: null;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
      message: string;
    };

function cnyToOneApiQuota(cny: number, usdToCnyRate = DEFAULT_USD_TO_CNY): number {
  if (!Number.isFinite(cny) || cny <= 0) return 0;
  const usd = cny / Math.max(0.01, usdToCnyRate);
  return Math.max(0, Math.round(usd * ONE_API_QUOTA_PER_USD));
}

function computeSubKeyEffectiveQuota(params: {
  apiKey: ApiKeyRecord;
  member: MemberRecord | null;
  orgSnapshot: OrgCascadeSnapshot | null;
  db: FlashDatabase;
  repo: FlashRepository;
  dailyRemainingCny?: number | null;
}): {
  unlimited: boolean;
  effectiveRemainingCny: number | null;
  usedCny: number;
  totalLimitCny: number | null;
} {
  const { apiKey, member, orgSnapshot, db, repo } = params;
  const usedCny = roundMicroCny(Math.max(0, apiKey.usedCostCny));

  if (apiKey.orgId && apiKey.orgId.trim()) {
    const usage = repo.getApiKeyWithUsageById(apiKey.id);
    const keyTodayCostCny = usage?.todayEstimatedCostCny ?? 0;
    const orgQuota = computeOrgKeyEffectiveQuota({
      apiKey,
      snapshot: orgSnapshot,
      db,
      keyTodayCostCny,
    });
    return {
      unlimited: orgQuota.unlimited,
      effectiveRemainingCny: orgQuota.effectiveRemainingCny,
      usedCny: orgQuota.usedCny,
      totalLimitCny: orgQuota.totalLimitCny,
    };
  }

  const bounds: number[] = [];

  if (apiKey.totalCostLimitCny !== null && apiKey.totalCostLimitCny >= 0) {
    bounds.push(
      Math.max(0, roundMicroCny(apiKey.totalCostLimitCny - apiKey.usedCostCny)),
    );
  }
  if (params.dailyRemainingCny !== undefined) {
    if (params.dailyRemainingCny !== null) {
      bounds.push(Math.max(0, roundMicroCny(params.dailyRemainingCny)));
    }
  } else if (
    apiKey.dailyCostSoftLimitCny !== null &&
    apiKey.dailyCostSoftLimitCny >= 0
  ) {
    const usage = repo.getApiKeyWithUsageById(apiKey.id);
    const todayCost = usage?.todayEstimatedCostCny ?? 0;
    bounds.push(
      Math.max(0, roundMicroCny(apiKey.dailyCostSoftLimitCny - todayCost)),
    );
  }

  const walletSpendable = member ? getWalletSpendable(member) : null;
  if (walletSpendable !== null) {
    bounds.push(Math.max(0, roundMicroCny(walletSpendable)));
  }

  if (bounds.length > 0) {
    const effectiveRemainingCny = roundMicroCny(Math.min(...bounds));
    return {
      unlimited: false,
      effectiveRemainingCny,
      usedCny,
      totalLimitCny: roundMicroCny(usedCny + effectiveRemainingCny),
    };
  }

  if (member !== null && member.totalCostLimitCny === null) {
    return {
      unlimited: true,
      effectiveRemainingCny: null,
      usedCny,
      totalLimitCny: null,
    };
  }

  return {
    unlimited: false,
    effectiveRemainingCny: 0,
    usedCny,
    totalLimitCny: usedCny,
  };
}

function resolveHubCaller(
  c: Context,
  deps: AllApiHubRoutesDeps,
): ResolvedHubCaller {
  const rawKey = extractClientApiKey(c.req.raw.headers);
  if (rawKey) {
    const keyRecord = deps.repo.verifyClientApiKey(rawKey);
    if (!keyRecord) {
      return {
        ok: false,
        status: 401,
        error: 'unauthorized',
        message: '无效或已停用的 API Key',
      };
    }
    if (keyRecord.expiresAt !== null && Date.now() >= keyRecord.expiresAt) {
      return {
        ok: false,
        status: 401,
        error: 'key_expired',
        message: '该 API Key 已过期',
      };
    }
    if (
      keyRecord.allowedIps &&
      keyRecord.allowedIps.length > 0 &&
      !isClientIpAllowed(getClientIp(c, deps.config), keyRecord.allowedIps)
    ) {
      return {
        ok: false,
        status: 403,
        error: 'ip_not_allowed',
        message: '当前请求来源 IP 不在子 Key 允许列表中',
      };
    }
    const ownerBlockReason = deps.repo.getKeyOwnerBlockReason(keyRecord);
    if (ownerBlockReason) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: ownerBlockReason,
      };
    }
    const ownerUser = keyRecord.ownerUserId
      ? deps.identity.getUserById(keyRecord.ownerUserId) ?? null
      : null;
    if (ownerUser?.mustChangePassword) {
      return {
        ok: false,
        status: 403,
        error: 'password_change_required',
        message: '当前账号需要先修改初始密码后才能访问该接口',
      };
    }
    if (keyRecord.orgId && keyRecord.orgId.trim()) {
      const orgInspect = inspectOrgCascadeSnapshot({
        db: deps.db,
        runtime: deps.runtime,
        apiKeyRecord: keyRecord,
      });
      if (!orgInspect.ok) {
        return {
          ok: false,
          status: 403,
          error: orgInspect.errorCode,
          message: orgInspect.message,
        };
      }
      return {
        ok: true,
        authMode: 'api_key',
        apiKey: keyRecord,
        member: null,
        user: ownerUser,
        orgSnapshot: orgInspect.snapshot,
      };
    }
    const member = keyRecord.memberId
      ? deps.repo.getMemberById(keyRecord.memberId) ?? null
      : ownerUser?.walletMemberId
        ? deps.repo.getMemberById(ownerUser.walletMemberId) ?? null
        : null;
    if (member && !member.enabled) {
      return {
        ok: false,
        status: 403,
        error: 'wallet_disabled',
        message: '当前关联钱包已被停用',
      };
    }
    return {
      ok: true,
      authMode: 'api_key',
      apiKey: keyRecord,
      member,
      user: ownerUser,
      orgSnapshot: null,
    };
  }

  const sessionUser = c.get('user');
  if (!sessionUser) {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: '请提供有效的子 Key 或先登录账户',
    };
  }
  if (sessionUser.mustChangePassword) {
    return {
      ok: false,
      status: 403,
      error: 'password_change_required',
      message: '当前账号需要先修改初始密码后才能访问该接口',
    };
  }
  const userRecord = deps.identity.getUserById(sessionUser.id);
  if (!userRecord || userRecord.status !== 'active') {
    return {
      ok: false,
      status: 403,
      error: 'account_disabled',
      message: '当前账号不可用',
    };
  }
  const member = userRecord.walletMemberId
    ? deps.repo.getMemberById(userRecord.walletMemberId) ?? null
    : null;
  if (member && !member.enabled) {
    return {
      ok: false,
      status: 403,
      error: 'wallet_disabled',
      message: '当前关联钱包已被停用',
    };
  }

  return {
    ok: true,
    authMode: 'session',
    apiKey: null,
    member,
    user: userRecord,
    orgSnapshot: null,
  };
}

/**
 * Read-only compatibility endpoints for All API Hub / One-API balance-checking
 * clients:
 * - GET /api/user/self
 * - GET /api/usage/token
 * - GET /api/models/public
 *
 * Strictly read-only, tenant-isolated, mustChangePassword-enforced, and never
 * leaks upstream URLs, upstream keys, internal channel metadata, or other users' data.
 */
export function createAllApiHubRoutes(deps: AllApiHubRoutesDeps): Hono {
  const router = new Hono();
  const oauthRepo = deps.oauthRepo ?? new OAuthReferralRepository(deps.db);

  // 1. One-API / All API Hub compatible user balance & self profile (read-only)
  router.get('/user/self', (c) => {
    const caller = resolveHubCaller(c, deps);
    if (!caller.ok) {
      return c.json(
        { success: false, error: caller.error, message: caller.message },
        caller.status,
      );
    }

    const settings = deps.db.getSystemSettings();
    const usdToCnyRate =
      settings.relayQuota.usdToCnyRate > 0
        ? settings.relayQuota.usdToCnyRate
        : DEFAULT_USD_TO_CNY;
    const creditsPerCny =
      settings.credits.perCny > 0 ? settings.credits.perCny : 100;

    const member = caller.member;
    if (caller.authMode === 'api_key') {
      const subQuota = computeSubKeyEffectiveQuota({
        apiKey: caller.apiKey,
        member,
        orgSnapshot: caller.orgSnapshot,
        db: deps.db,
        repo: deps.repo,
      });
      const spendable = subQuota.effectiveRemainingCny ?? 0;
      return c.json({
        success: true,
        message: '',
        data: {
          id: caller.user?.id ?? caller.apiKey.id,
          username: caller.apiKey.name,
          display_name: caller.apiKey.name,
          status: 1,
          quota: subQuota.unlimited
            ? 100_000_000 * ONE_API_QUOTA_PER_USD
            : cnyToOneApiQuota(spendable, usdToCnyRate),
          used_quota: cnyToOneApiQuota(subQuota.usedCny, usdToCnyRate),
          request_count: caller.apiKey.usedRequests,
          group: 'default',
          flash_credits: {
            unit_name: settings.credits.unitName || '积分',
            per_cny: creditsPerCny,
            spendable_cny: subQuota.unlimited ? null : spendable,
            spendable_credits: subQuota.unlimited
              ? null
              : Math.round(spendable * creditsPerCny * 100) / 100,
            used_cny: subQuota.usedCny,
            used_credits: Math.round(subQuota.usedCny * creditsPerCny * 100) / 100,
            total_limit_cny: subQuota.totalLimitCny,
            unlimited: subQuota.unlimited,
          },
        },
      });
    }

    const spendableCny = member ? getWalletSpendable(member) : 0;
    const unlimited = member !== null && member.totalCostLimitCny === null;
    const usedCny = roundMicroCny(member?.usedCostCny ?? 0);
    const totalLimitCny =
      member?.totalCostLimitCny !== null && member?.totalCostLimitCny !== undefined
        ? roundMicroCny(member.totalCostLimitCny)
        : null;
    const requestCount = member?.usedRequests ?? 0;

    const affCode = oauthRepo.getOrCreateUserReferral(caller.user.id).referralCode;

    const effectiveSpendableCny =
      spendableCny !== null ? Math.max(0, roundMicroCny(spendableCny)) : 0;

    return c.json({
      success: true,
      message: '',
      data: {
        id: caller.user.id,
        username: caller.user.username,
        display_name: caller.user.displayName || caller.user.username,
        role: caller.user.role === 'operator' ? 10 : 1,
        status: 1,
        quota: unlimited
          ? 100_000_000 * ONE_API_QUOTA_PER_USD
          : cnyToOneApiQuota(effectiveSpendableCny, usdToCnyRate),
        used_quota: cnyToOneApiQuota(usedCny, usdToCnyRate),
        request_count: requestCount,
        group: 'default',
        aff_code: affCode,
        flash_credits: {
          unit_name: settings.credits.unitName || '积分',
          per_cny: creditsPerCny,
          spendable_cny: unlimited ? null : effectiveSpendableCny,
          spendable_credits: unlimited
            ? null
            : Math.round(effectiveSpendableCny * creditsPerCny * 100) / 100,
          used_cny: usedCny,
          used_credits: Math.round(usedCny * creditsPerCny * 100) / 100,
          total_limit_cny: totalLimitCny,
          unlimited,
        },
      },
    });
  });

  // 2. All API Hub / New-API compatible token usage lookup (read-only)
  const handleTokenUsage = (c: Context) => {
    const caller = resolveHubCaller(c, deps);
    if (!caller.ok) {
      return c.json(
        { code: false, error: caller.error, message: caller.message },
        caller.status,
      );
    }

    const settings = deps.db.getSystemSettings();
    const usdToCnyRate =
      settings.relayQuota.usdToCnyRate > 0
        ? settings.relayQuota.usdToCnyRate
        : DEFAULT_USD_TO_CNY;
    const creditsPerCny =
      settings.credits.perCny > 0 ? settings.credits.perCny : 100;

    if (caller.authMode === 'api_key') {
      const report = buildKeyQuotaReport({
        apiKey: caller.apiKey,
        member: caller.member,
        repo: deps.repo,
        runtime: deps.runtime,
        settings,
        merchantPortal: deps.merchantPortal,
        masterSecret: deps.config.secret,
      });

      const subQuota = computeSubKeyEffectiveQuota({
        apiKey: caller.apiKey,
        member: caller.member,
        orgSnapshot: caller.orgSnapshot,
        db: deps.db,
        repo: deps.repo,
        dailyRemainingCny: report.limits.remainingDailyCostCny,
      });

      const unlimited = subQuota.unlimited;
      const spendableCny = subQuota.effectiveRemainingCny;
      const totalUsed = cnyToOneApiQuota(subQuota.usedCny, usdToCnyRate);
      const totalAvailable = unlimited
        ? 0
        : cnyToOneApiQuota(spendableCny ?? 0, usdToCnyRate);
      const totalGranted = unlimited
        ? 0
        : cnyToOneApiQuota(subQuota.totalLimitCny ?? 0, usdToCnyRate);

      return c.json({
        code: true,
        message: 'ok',
        data: {
          object: 'token_usage',
          name: caller.apiKey.name,
          total_granted: totalGranted,
          total_used: totalUsed,
          total_available: totalAvailable,
          unlimited_quota: unlimited,
          model_limits_enabled: caller.apiKey.allowedModels.length > 0,
          model_limits: caller.apiKey.allowedModels.join(','),
          expires_at: caller.apiKey.expiresAt
            ? Math.floor(caller.apiKey.expiresAt / 1000)
            : 0,
          unit: settings.credits.unitName || '积分',
          credits_per_cny: creditsPerCny,
          spendable_cny: spendableCny,
          used_cny: subQuota.usedCny,
          today_requests: report.usage.todayRequests,
          total_requests: report.usage.totalRequests,
        },
      });
    }

    // Session-authenticated wallet summary
    const member = caller.member;
    const unlimited = member !== null && member.totalCostLimitCny === null;
    const spendableCny =
      member && !unlimited ? Math.max(0, getWalletSpendable(member) ?? 0) : 0;
    const usedCny = roundMicroCny(member?.usedCostCny ?? 0);
    const totalLimitCny =
      member && !unlimited && member.totalCostLimitCny !== null
        ? roundMicroCny(member.totalCostLimitCny)
        : 0;

    return c.json({
      code: true,
      message: 'ok',
      data: {
        object: 'token_usage',
        name: caller.user.displayName || caller.user.username,
        total_granted: unlimited
          ? 0
          : cnyToOneApiQuota(totalLimitCny, usdToCnyRate),
        total_used: cnyToOneApiQuota(usedCny, usdToCnyRate),
        total_available: unlimited
          ? 0
          : cnyToOneApiQuota(spendableCny, usdToCnyRate),
        unlimited_quota: unlimited,
        model_limits_enabled: false,
        model_limits: '',
        expires_at: 0,
        unit: settings.credits.unitName || '积分',
        credits_per_cny: creditsPerCny,
        spendable_cny: unlimited ? null : spendableCny,
        used_cny: usedCny,
        today_requests: 0,
        total_requests: member?.usedRequests ?? 0,
      },
    });
  };

  router.get('/usage/token', handleTokenUsage);
  router.get('/usage/token/', handleTokenUsage);

  // 3. Public / Caller-scoped read-only model catalog (zero upstream secrets/URLs/channel metadata)
  router.get('/models/public', (c) => {
    const rawKey = extractClientApiKey(c.req.raw.headers);
    const sessionUser = c.get('user');
    if (sessionUser?.mustChangePassword) {
      return c.json(
        {
          success: false,
          error: 'password_change_required',
          message: '当前账号需要先修改初始密码后才能访问该接口',
        },
        403,
      );
    }

    const settings = deps.db.getSystemSettings();
    const allChannels = deps.repo.listChannels();
    let exposedModels: string[];

    if (rawKey) {
      const caller = resolveHubCaller(c, deps);
      if (!caller.ok) {
        return c.json(
          { success: false, error: caller.error, message: caller.message },
          caller.status,
        );
      }
      if (caller.authMode === 'api_key') {
        const scoped = resolveKeyScopedChannelEntries({
          db: deps.db,
          repo: deps.repo,
          runtime: deps.runtime,
          apiKey: caller.apiKey,
          member: caller.member,
          settings,
          merchantPortal: deps.merchantPortal,
          masterSecret: deps.config.secret,
          allChannels,
        });
        exposedModels = scoped.exposedModels;
      } else {
        exposedModels = [];
      }
    } else {
      exposedModels = resolvePublicExposedModels(
        deps.db,
        deps.repo,
        deps.merchantPortal,
      );
    }

    const creditsPerCny =
      settings.credits.perCny > 0 ? settings.credits.perCny : 100;

    return c.json({
      success: true,
      object: 'list',
      credits_per_cny: creditsPerCny,
      data: exposedModels.map((id) => ({
        id,
        object: 'model',
        owned_by: 'flash-studio',
      })),
      pricing: settings.modelPricing.map((rule) => ({
        pattern: rule.pattern,
        label: rule.label,
        input_per_m_cny: rule.inputPerM,
        cache_read_per_m_cny: rule.cacheReadPerM,
        output_per_m_cny: rule.outputPerM,
        off_peak_discount: Boolean(rule.offPeakDiscount),
      })),
    });
  });

  return router;
}
