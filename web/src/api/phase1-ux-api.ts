import { requestJson } from './http';
import {
  DEFAULT_ERROR_MAPPINGS,
  DEFAULT_FAQ_ITEMS,
  type ErrorMappingEntry,
  type FaqEntry,
  type LogErrorGuide,
} from '../content/phase1-ux-presets';

export type PublicStatusOverall =
  | 'healthy'
  | 'all_healthy'
  | 'degraded'
  | 'partial_degraded'
  | 'maintenance'
  | string;

export type PublicModelTtftTier =
  | 'fast'
  | 'normal'
  | 'crowded'
  | 'maintenance';

export type ModelDialBadgeStatus = 'verified' | 'close' | 'untested';

export interface PublicStatusModelItem {
  modelId: string;
  label?: string;
  availability24hPct: number;
  ttftTier: PublicModelTtftTier;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  verificationBadge: ModelDialBadgeStatus;
  lastVerifiedAt: number | null;
  requests24h?: number;
}

export interface PublicStatusAnnouncement {
  id?: string;
  title?: string;
  message?: string;
  content?: string;
  level?: 'info' | 'warning' | 'warn' | 'highlight' | 'danger' | 'success' | string;
  linkUrl?: string;
  linkLabel?: string;
  publishedAt?: number | null;
  updatedAt?: number | null;
  createdAt?: number | null;
}

export interface PublicStatusTrustMetrics {
  modelDialVerifiedRatePct: number | null;
  modelDialTestedModels: number;
  modelDialCatalogSize: number;
  bpeProtectedRequests30d: number;
  bpeSavedTokens30d: number;
}

export interface PublicStatusResponse {
  generatedAt: number;
  cacheTtlSec: number;
  overallStatus: PublicStatusOverall;
  summary: string;
  trustMetrics?: PublicStatusTrustMetrics;
  models: PublicStatusModelItem[];
  announcements: PublicStatusAnnouncement[];
}

export interface PublicFaqResponse {
  faqItems: FaqEntry[];
  errorMappings: ErrorMappingEntry[];
  updatedAt?: string;
  source?: 'remote' | 'fallback';
}

export interface KeyConnectivityTestResult {
  ok: boolean;
  keyId?: string;
  latencyMs?: number | null;
  ttftMs?: number | null;
  modelCount?: number | null;
  testedModel?: string | null;
  models?: string[];
  statusCode?: number;
  message?: string;
  error?: string;
  errorGuide?: LogErrorGuide | null;
}

function normalizeTtftTier(
  raw: unknown,
  statusRaw?: unknown,
): PublicModelTtftTier {
  const statusStr = typeof statusRaw === 'string' ? statusRaw.toLowerCase() : '';
  if (statusStr === 'outage' || statusStr === 'maintenance') {
    return 'maintenance';
  }
  if (raw === 'congested') {
    return 'crowded';
  }
  if (
    raw === 'fast' ||
    raw === 'normal' ||
    raw === 'crowded' ||
    raw === 'maintenance'
  ) {
    return raw;
  }
  return 'normal';
}

function normalizeVerificationBadge(raw: unknown): {
  status: ModelDialBadgeStatus;
  lastCheckedAt: number | null;
} {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const inner = normalizeVerificationBadge(obj.status);
    const ts =
      typeof obj.lastCheckedAt === 'number' && Number.isFinite(obj.lastCheckedAt)
        ? obj.lastCheckedAt
        : null;
    return { status: inner.status, lastCheckedAt: ts };
  }
  if (raw === 'verified' || raw === 'close' || raw === 'untested') {
    return { status: raw, lastCheckedAt: null };
  }
  if (raw === 'suspect') {
    return { status: 'close', lastCheckedAt: null };
  }
  return { status: 'untested', lastCheckedAt: null };
}

function normalizeStatusSummary(rawSummary: unknown): string {
  if (typeof rawSummary === 'string') {
    return rawSummary;
  }
  if (rawSummary && typeof rawSummary === 'object') {
    const s = rawSummary as Record<string, unknown>;
    const publicModelCount =
      typeof s.publicModelCount === 'number' ? s.publicModelCount : null;
    const healthyModelCount =
      typeof s.healthyModelCount === 'number' ? s.healthyModelCount : null;
    const avail =
      typeof s.availability24hPct === 'number' &&
      Number.isFinite(s.availability24hPct)
        ? s.availability24hPct
        : null;
    const sampleCount =
      typeof s.sampleCount24h === 'number' ? s.sampleCount24h : 0;

    const parts: string[] = [];
    if (publicModelCount !== null && healthyModelCount !== null) {
      parts.push(`公开模型 ${healthyModelCount}/${publicModelCount} 在线`);
    }
    if (avail !== null) {
      parts.push(
        `近 24 小时综合可用率 ${avail.toFixed(2)}%${sampleCount > 0 ? `（${sampleCount} 次采样）` : ''}`,
      );
    } else if (publicModelCount !== null && publicModelCount > 0) {
      parts.push('服务已就绪，等待实时调用采样');
    }
    return parts.join(' · ');
  }
  return '';
}

function sanitizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return trimmed.slice(0, 512);
  } catch {
    return undefined;
  }
}

function normalizeAnnouncementLevel(raw: unknown): string {
  if (typeof raw !== 'string') return 'info';
  const lower = raw.trim().toLowerCase();
  if (lower === 'warn' || lower === 'warning') return 'warning';
  if (
    lower === 'info' ||
    lower === 'highlight' ||
    lower === 'danger' ||
    lower === 'success'
  ) {
    return lower;
  }
  return 'info';
}

export function normalizePublicStatusResponse(
  raw: unknown,
): PublicStatusResponse {
  const obj =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawModels = Array.isArray(obj.models) ? obj.models : [];
  const models: PublicStatusModelItem[] = rawModels
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((m) => {
      const badge = normalizeVerificationBadge(m.verificationBadge);
      const explicitLastVerified =
        typeof m.lastVerifiedAt === 'number' && Number.isFinite(m.lastVerifiedAt)
          ? m.lastVerifiedAt
          : null;
      const statusStr = typeof m.status === 'string' ? m.status.toLowerCase() : '';
      const rawAvail =
        typeof m.availability24hPct === 'number' &&
        Number.isFinite(m.availability24hPct)
          ? Math.max(0, Math.min(100, m.availability24hPct))
          : statusStr === 'outage'
            ? 0
            : 100;
      const requests24h =
        typeof m.requests24h === 'number' && Number.isFinite(m.requests24h)
          ? m.requests24h
          : typeof m.sampleCount24h === 'number' &&
              Number.isFinite(m.sampleCount24h)
            ? m.sampleCount24h
            : undefined;
      return {
        modelId: String(m.modelId ?? m.id ?? ''),
        label: typeof m.label === 'string' ? m.label : undefined,
        availability24hPct: rawAvail,
        ttftTier: normalizeTtftTier(m.ttftTier, m.status),
        ttftP50Ms:
          typeof m.ttftP50Ms === 'number' && Number.isFinite(m.ttftP50Ms)
            ? Math.round(m.ttftP50Ms)
            : null,
        ttftP95Ms:
          typeof m.ttftP95Ms === 'number' && Number.isFinite(m.ttftP95Ms)
            ? Math.round(m.ttftP95Ms)
            : null,
        verificationBadge: badge.status,
        lastVerifiedAt: explicitLastVerified ?? badge.lastCheckedAt,
        requests24h,
      };
    })
    .filter((m) => m.modelId.length > 0);

  const rawAnnouncements = Array.isArray(obj.announcements)
    ? obj.announcements
    : [];
  const announcements: PublicStatusAnnouncement[] = rawAnnouncements
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((a, idx) => {
      const safeLinkUrl = sanitizeSafeHttpUrl(a.linkUrl);
      const rawLinkLabel =
        typeof a.linkLabel === 'string' ? a.linkLabel.trim() : '';
      return {
        id: typeof a.id === 'string' ? a.id : `ann_${idx}`,
        title: typeof a.title === 'string' ? a.title : undefined,
        message:
          typeof a.message === 'string'
            ? a.message
            : typeof a.body === 'string'
              ? a.body
              : typeof a.content === 'string'
                ? a.content
                : undefined,
        content:
          typeof a.content === 'string'
            ? a.content
            : typeof a.body === 'string'
              ? a.body
              : undefined,
        level: normalizeAnnouncementLevel(a.level),
        ...(safeLinkUrl ? { linkUrl: safeLinkUrl } : {}),
        ...(rawLinkLabel ? { linkLabel: rawLinkLabel } : {}),
        publishedAt:
          typeof a.publishedAt === 'number'
            ? a.publishedAt
            : typeof a.updatedAt === 'number'
              ? a.updatedAt
              : typeof a.createdAt === 'number'
                ? a.createdAt
                : null,
      };
    });

  const rawTrust =
    obj.trustMetrics && typeof obj.trustMetrics === 'object'
      ? (obj.trustMetrics as Record<string, unknown>)
      : null;
  const trustMetrics: PublicStatusTrustMetrics | undefined = rawTrust
    ? {
        modelDialVerifiedRatePct:
          typeof rawTrust.modelDialVerifiedRatePct === 'number' &&
          Number.isFinite(rawTrust.modelDialVerifiedRatePct)
            ? Math.max(0, Math.min(100, rawTrust.modelDialVerifiedRatePct))
            : null,
        modelDialTestedModels:
          typeof rawTrust.modelDialTestedModels === 'number' &&
          Number.isFinite(rawTrust.modelDialTestedModels)
            ? Math.max(0, Math.round(rawTrust.modelDialTestedModels))
            : 0,
        modelDialCatalogSize:
          typeof rawTrust.modelDialCatalogSize === 'number' &&
          Number.isFinite(rawTrust.modelDialCatalogSize)
            ? Math.max(1, Math.round(rawTrust.modelDialCatalogSize))
            : 82,
        bpeProtectedRequests30d:
          typeof rawTrust.bpeProtectedRequests30d === 'number' &&
          Number.isFinite(rawTrust.bpeProtectedRequests30d)
            ? Math.max(0, Math.round(rawTrust.bpeProtectedRequests30d))
            : 0,
        bpeSavedTokens30d:
          typeof rawTrust.bpeSavedTokens30d === 'number' &&
          Number.isFinite(rawTrust.bpeSavedTokens30d)
            ? Math.max(0, Math.round(rawTrust.bpeSavedTokens30d))
            : 0,
      }
    : undefined;

  return {
    generatedAt:
      typeof obj.generatedAt === 'number' && Number.isFinite(obj.generatedAt)
        ? obj.generatedAt
        : Date.now(),
    cacheTtlSec:
      typeof obj.cacheTtlSec === 'number' && Number.isFinite(obj.cacheTtlSec)
        ? obj.cacheTtlSec
        : 60,
    overallStatus:
      typeof obj.overallStatus === 'string' ? obj.overallStatus : 'healthy',
    summary: normalizeStatusSummary(obj.summary),
    ...(trustMetrics ? { trustMetrics } : {}),
    models,
    announcements,
  };
}

export function normalizePublicFaqResponse(raw: unknown): PublicFaqResponse {
  const obj =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};

  let faqItems: FaqEntry[] = [];
  if (Array.isArray(obj.faqItems)) {
    faqItems = obj.faqItems as FaqEntry[];
  } else if (Array.isArray(obj.items)) {
    faqItems = obj.items as FaqEntry[];
  } else if (Array.isArray(obj.groups)) {
    for (const grp of obj.groups as Array<Record<string, unknown>>) {
      const cat =
        typeof grp.category === 'string'
          ? grp.category
          : typeof grp.title === 'string'
            ? grp.title
            : '常见问题';
      const list = Array.isArray(grp.items) ? grp.items : [];
      for (const item of list as Array<Record<string, unknown>>) {
        faqItems.push({
          id: String(item.id ?? `${cat}_${faqItems.length}`),
          category: typeof item.category === 'string' ? item.category : cat,
          question: String(item.question ?? ''),
          summary: String(item.summary ?? ''),
          answerMarkdown: String(
            item.answerMarkdown ?? item.answer ?? item.summary ?? '',
          ),
          relatedTab: item.relatedTab as FaqEntry['relatedTab'],
          tags: Array.isArray(item.tags) ? (item.tags as string[]) : [],
        });
      }
    }
  }

  let errorMappings: ErrorMappingEntry[] = [];
  if (Array.isArray(obj.errorMappings)) {
    errorMappings = obj.errorMappings as ErrorMappingEntry[];
  } else if (Array.isArray(obj.errors)) {
    errorMappings = obj.errors as ErrorMappingEntry[];
  } else if (Array.isArray(obj.errorGuides)) {
    errorMappings = (obj.errorGuides as Array<Record<string, unknown>>)
      .filter((item) => Boolean(item && typeof item === 'object'))
      .map((g, idx) => ({
        id: String(g.code ?? g.id ?? `err_guide_${idx}`),
        category: typeof g.category === 'string' ? g.category : '通用故障',
        httpStatus:
          typeof g.httpStatus === 'number' && Number.isFinite(g.httpStatus)
            ? g.httpStatus
            : 400,
        errorType:
          typeof g.errorType === 'string' && g.errorType.trim().length > 0
            ? g.errorType.trim()
            : 'gateway_error',
        matchPatterns: Array.isArray(g.matchPatterns)
          ? g.matchPatterns.filter(
              (p): p is string => typeof p === 'string' && p.trim().length > 0,
            )
          : [],
        scenario: String(g.title ?? g.scenario ?? '调用异常'),
        plainExplanation: String(g.explanation ?? g.plainExplanation ?? ''),
        nextActions: Array.isArray(g.nextActions)
          ? (g.nextActions as ErrorMappingEntry['nextActions'])
          : [],
      }));
  }

  return {
    faqItems: faqItems.length > 0 ? faqItems : DEFAULT_FAQ_ITEMS,
    errorMappings:
      errorMappings.length > 0 ? errorMappings : DEFAULT_ERROR_MAPPINGS,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : undefined,
    source: 'remote',
  };
}

export function normalizeKeyConnectivityTestResult(
  raw: unknown,
): KeyConnectivityTestResult {
  const obj =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const ping =
    obj.ping && typeof obj.ping === 'object'
      ? (obj.ping as Record<string, unknown>)
      : null;
  const checks =
    obj.checks && typeof obj.checks === 'object'
      ? (obj.checks as Record<string, unknown>)
      : null;

  let firstFailedMsg: string | undefined;
  if (checks) {
    for (const checkVal of Object.values(checks)) {
      if (
        checkVal &&
        typeof checkVal === 'object' &&
        (checkVal as Record<string, unknown>).ok === false
      ) {
        const msg = (checkVal as Record<string, unknown>).message;
        if (typeof msg === 'string' && msg.trim()) {
          firstFailedMsg = msg;
          break;
        }
      }
    }
  }

  const models = Array.isArray(obj.models)
    ? (obj.models as string[])
    : Array.isArray(obj.sampleModels)
      ? (obj.sampleModels as string[])
      : undefined;

  const modelCount =
    typeof obj.modelCount === 'number'
      ? obj.modelCount
      : typeof obj.availableModelCount === 'number'
        ? obj.availableModelCount
        : models
          ? models.length
          : undefined;

  const latencyMs =
    typeof ping?.latencyMs === 'number'
      ? ping.latencyMs
      : typeof obj.latencyMs === 'number'
        ? obj.latencyMs
        : typeof obj.ttftMs === 'number'
          ? obj.ttftMs
          : null;

  const ok = Boolean(obj.ok);
  const testedModel =
    typeof obj.testedModel === 'string'
      ? obj.testedModel
      : typeof ping?.resolvedModel === 'string'
        ? ping.resolvedModel
        : typeof obj.resolvedModel === 'string'
          ? obj.resolvedModel
          : typeof obj.targetModel === 'string'
            ? obj.targetModel
            : null;

  const errorGuide =
    obj.errorGuide && typeof obj.errorGuide === 'object'
      ? (obj.errorGuide as LogErrorGuide)
      : null;

  return {
    ok,
    keyId: typeof obj.keyId === 'string' ? obj.keyId : undefined,
    latencyMs,
    ttftMs: typeof obj.ttftMs === 'number' ? obj.ttftMs : null,
    modelCount,
    testedModel,
    models,
    statusCode:
      typeof obj.statusCode === 'number'
        ? obj.statusCode
        : typeof ping?.httpStatus === 'number'
          ? ping.httpStatus
          : ok
            ? 200
            : 400,
    message:
      typeof obj.message === 'string'
        ? obj.message
        : ok
          ? `鉴权与路由就绪${testedModel ? `（目标模型 ${testedModel}）` : ''}`
          : undefined,
    error:
      typeof obj.error === 'string'
        ? obj.error
        : typeof ping?.errorMessage === 'string'
          ? ping.errorMessage
          : firstFailedMsg,
    errorGuide,
  };
}

export const phase1UxApi = {
  getPublicStatus: async (): Promise<PublicStatusResponse> => {
    const raw = await requestJson<unknown>('/api/public/status');
    return normalizePublicStatusResponse(raw);
  },

  getPublicFaq: async (): Promise<PublicFaqResponse> => {
    try {
      const raw = await requestJson<unknown>('/api/public/faq');
      return normalizePublicFaqResponse(raw);
    } catch {
      return {
        faqItems: DEFAULT_FAQ_ITEMS,
        errorMappings: DEFAULT_ERROR_MAPPINGS,
        source: 'fallback',
      };
    }
  },

  testUserKey: async (
    id: string,
    payload?: { model?: string; mode?: 'preflight' | 'ping' },
  ): Promise<KeyConnectivityTestResult> => {
    const raw = await requestJson<unknown>(
      `/api/me/keys/${encodeURIComponent(id)}/test`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    );
    return normalizeKeyConnectivityTestResult(raw);
  },

  testOperatorKey: async (
    id: string,
    payload?: { model?: string; mode?: 'preflight' | 'ping' },
  ): Promise<KeyConnectivityTestResult> => {
    const raw = await requestJson<unknown>(
      `/api/keys/${encodeURIComponent(id)}/test`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    );
    return normalizeKeyConnectivityTestResult(raw);
  },
};
