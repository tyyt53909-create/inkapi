import {
  buildChannelAccessContext,
  collectExposedModelsFromEntries,
  filterResolvedEntriesForModel,
  resolveEligibleChannelEntries,
} from './router.js';
import type { RuntimeState } from './runtime-state.js';
import { DAY_MS } from './time.js';
import { HOUR_MS } from './hourly-stats.js';
import { getMerchantPortalRepository } from '../db/merchant-portal-repo.js';
import type { FlashRepository } from '../db/repositories.js';
import {
  resolveActiveAnnouncement,
  toPlainArray,
  type AnnouncementLevel,
  type FlashDatabase,
} from '../db/sqlite.js';
import { computeLatencyPercentiles } from '../routes/stats/helpers.js';

export type PublicHealthStatus = 'operational' | 'degraded' | 'outage';
export type PublicTtftTier = 'fast' | 'normal' | 'congested' | 'unknown';
export type PublicVerificationBadgeStatus = 'verified' | 'suspect' | 'untested';

export interface PublicStatusModelItem {
  modelId: string;
  status: PublicHealthStatus;
  availability24hPct: number | null;
  sampleCount24h: number;
  ttftTier: PublicTtftTier;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  verificationBadge: {
    status: PublicVerificationBadgeStatus;
    lastCheckedAt: number | null;
  };
}

export interface PublicStatusAnnouncementItem {
  id: string;
  level: AnnouncementLevel;
  title: string;
  body: string;
  linkUrl: string;
  linkLabel: string;
  updatedAt: number;
  expiresAt: number | null;
}

export interface PublicStatusTrustMetrics {
  modelDialVerifiedRatePct: number | null;
  modelDialTestedModels: number;
  modelDialCatalogSize: number;
  bpeProtectedRequests30d: number;
  bpeSavedTokens30d: number;
}

export interface PublicStatusPayload {
  generatedAt: number;
  cacheTtlSec: number;
  overallStatus: PublicHealthStatus;
  summary: {
    availability24hPct: number | null;
    sampleCount24h: number;
    publicModelCount: number;
    healthyModelCount: number;
  };
  trustMetrics: PublicStatusTrustMetrics;
  models: PublicStatusModelItem[];
  announcements: PublicStatusAnnouncementItem[];
}

export const MODEL_DIAL_CATALOG_SIZE = 82;
export const PUBLIC_STATUS_CACHE_TTL_MS = 20_000;
const PUBLIC_STATUS_CACHE_TTL_SEC = Math.round(PUBLIC_STATUS_CACHE_TTL_MS / 1000);
const MAX_TTFT_LOG_ROWS_FOR_STATUS = 2_000;
const MAX_BPE_LOG_ROWS_FOR_STATUS = 10_000;

interface PublicStatusCacheEntry {
  expiresAt: number;
  payload: PublicStatusPayload;
  json: string;
}

const statusCacheByDb = new WeakMap<FlashDatabase, PublicStatusCacheEntry>();

export function invalidatePublicStatusCache(db: FlashDatabase): void {
  statusCacheByDb.delete(db);
}

export function classifyTtftTier(
  p50Ms: number | null,
  p95Ms: number | null,
): PublicTtftTier {
  if (p50Ms === null || !Number.isFinite(p50Ms)) {
    return 'unknown';
  }
  const effectiveP95 = p95Ms ?? p50Ms;
  if (p50Ms <= 1200 && effectiveP95 <= 3000) {
    return 'fast';
  }
  if (p50Ms <= 3500 && effectiveP95 <= 8000) {
    return 'normal';
  }
  return 'congested';
}

export function computePublicStatusSnapshot(
  deps: {
    db: FlashDatabase;
    repo: FlashRepository;
    runtime: RuntimeState;
  },
  now = Date.now(),
): PublicStatusPayload {
  const settings = deps.db.getSystemSettings();
  const allChannels = deps.repo.listChannels();
  const portalRepo = getMerchantPortalRepository(deps.db);

  // Strictly anonymous public caller: excludes private/team/invite channels,
  // disabled/quarantined channels, and non-public-market third-party channels.
  const { caller, resaleResolver } = buildChannelAccessContext({
    repo: deps.repo,
    portalRepo,
    allChannels,
    ownerUserId: null,
    walletMemberId: null,
  });

  const resolved = resolveEligibleChannelEntries({
    allChannels,
    caller,
    resaleResolver,
  });

  const publicEntries = resolved.eligibleEntries.filter(
    (entry) =>
      entry.entryChannel.enabled &&
      entry.entryChannel.healthStatus !== 'quarantined' &&
      entry.entryChannel.visibility === 'public' &&
      entry.physicalChannel.enabled &&
      entry.physicalChannel.healthStatus !== 'quarantined',
  );

  const exposedModels = collectExposedModelsFromEntries(settings, publicEntries);
  const publicChannelIdSet = new Set<string>();
  for (const entry of publicEntries) {
    publicChannelIdSet.add(entry.entryChannel.id);
    publicChannelIdSet.add(entry.physicalChannel.id);
  }

  // 1. 24h availability & TTFT averages from pre-aggregated hourly_stats
  const since24hMs = now - DAY_MS;
  const minHourMs = Math.floor(since24hMs / HOUR_MS) * HOUR_MS;
  const hourlyRows = toPlainArray(
    deps.db.raw
      .prepare(
        `SELECT
          channel_id,
          request_model,
          SUM(requests) AS requests,
          SUM(success_requests) AS success_requests,
          SUM(ttft_sum_ms) AS ttft_sum_ms,
          SUM(ttft_count) AS ttft_count
         FROM hourly_stats
         WHERE hour_start_ms >= ?
         GROUP BY channel_id, request_model`,
      )
      .all(minHourMs) as Array<{
      channel_id: string;
      request_model: string;
      requests: number;
      success_requests: number;
      ttft_sum_ms: number;
      ttft_count: number;
    }>,
  );

  const statsByModel = new Map<
    string,
    { requests: number; success: number; ttftSum: number; ttftCount: number }
  >();
  let totalPublicRequests24h = 0;
  let totalPublicSuccess24h = 0;

  for (const row of hourlyRows) {
    const chId = String(row.channel_id ?? '');
    if (!chId || !publicChannelIdSet.has(chId)) continue;
    const modelId = String(row.request_model ?? '').trim();
    if (!modelId) continue;
    const reqs = Number(row.requests ?? 0);
    const succ = Number(row.success_requests ?? 0);
    const ttftSum = Number(row.ttft_sum_ms ?? 0);
    const ttftCount = Number(row.ttft_count ?? 0);
    totalPublicRequests24h += reqs;
    totalPublicSuccess24h += succ;

    const prev = statsByModel.get(modelId) ?? {
      requests: 0,
      success: 0,
      ttftSum: 0,
      ttftCount: 0,
    };
    prev.requests += reqs;
    prev.success += succ;
    prev.ttftSum += ttftSum;
    prev.ttftCount += ttftCount;
    statsByModel.set(modelId, prev);
  }

  // 2. Bounded recent TTFT samples for P50 / P95 computation (public channels only)
  const ttftSamplesByModel = new Map<string, number[]>();
  if (publicChannelIdSet.size > 0) {
    const recentTtftRows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT channel_id, request_model, ttft_ms
           FROM request_logs
           WHERE created_at >= ?
             AND ttft_ms IS NOT NULL
             AND outcome IN ('success', 'failover_success')
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(since24hMs, MAX_TTFT_LOG_ROWS_FOR_STATUS) as Array<{
        channel_id: string | null;
        request_model: string;
        ttft_ms: number;
      }>,
    );
    for (const row of recentTtftRows) {
      const chId = row.channel_id ? String(row.channel_id) : '';
      if (!chId || !publicChannelIdSet.has(chId)) continue;
      const modelId = String(row.request_model ?? '').trim();
      const ttft = Number(row.ttft_ms);
      if (!modelId || !Number.isFinite(ttft) || ttft < 0) continue;
      let list = ttftSamplesByModel.get(modelId);
      if (!list) {
        list = [];
        ttftSamplesByModel.set(modelId, list);
      }
      list.push(ttft);
    }
  }

  // 3. Latest ModelDial / verification probe status per public physical channel
  const latestProbeByChannel = new Map<
    string,
    { verdict: string; createdAt: number }
  >();
  if (publicChannelIdSet.size > 0) {
    const probeRows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT channel_id, verdict, created_at
           FROM verification_probes
           WHERE verdict != 'network_error'
           ORDER BY created_at DESC
           LIMIT 500`,
        )
        .all() as Array<{
        channel_id: string;
        verdict: string;
        created_at: number;
      }>,
    );
    for (const row of probeRows) {
      const chId = String(row.channel_id ?? '');
      if (!chId || !publicChannelIdSet.has(chId)) continue;
      if (!latestProbeByChannel.has(chId)) {
        latestProbeByChannel.set(chId, {
          verdict: String(row.verdict ?? ''),
          createdAt: Number(row.created_at ?? 0),
        });
      }
    }
  }

  // 4. Assemble sanitized model-level status items
  let healthyModelCount = 0;
  let degradedModelCount = 0;
  const models: PublicStatusModelItem[] = exposedModels.map((modelId) => {
    const matched = filterResolvedEntriesForModel(publicEntries, modelId, settings);
    const hasReadyChannel = matched.some(
      (item) => !deps.runtime.isInCooldown(item.physicalChannel.id, now),
    );

    const modelStats = statsByModel.get(modelId);
    const sampleCount24h = modelStats?.requests ?? 0;
    const availability24hPct =
      sampleCount24h > 0
        ? Math.round((modelStats!.success / sampleCount24h) * 1000) / 10
        : null;

    const samples = ttftSamplesByModel.get(modelId) ?? [];
    let ttftP50Ms: number | null = null;
    let ttftP95Ms: number | null = null;
    if (samples.length > 0) {
      const pct = computeLatencyPercentiles(samples);
      ttftP50Ms = pct.p50;
      ttftP95Ms = pct.p95;
    } else if (modelStats && modelStats.ttftCount > 0) {
      const avg = Math.round(modelStats.ttftSum / modelStats.ttftCount);
      ttftP50Ms = avg;
      ttftP95Ms = avg;
    }
    const ttftTier = classifyTtftTier(ttftP50Ms, ttftP95Ms);

    // Verification badge aggregated across matched physical channels (zero channel details exposed)
    let hasVerified = false;
    let hasSuspect = false;
    let lastCheckedAt: number | null = null;
    for (const item of matched) {
      const ch = item.physicalChannel;
      const probe = latestProbeByChannel.get(ch.id);
      if (probe && probe.createdAt > 0) {
        lastCheckedAt =
          lastCheckedAt === null
            ? probe.createdAt
            : Math.max(lastCheckedAt, probe.createdAt);
      }
      if (
        ch.verificationStatus === 'suspect' ||
        ch.verificationStatus === 'failed' ||
        probe?.verdict === 'fail' ||
        probe?.verdict === 'borderline'
      ) {
        hasSuspect = true;
      } else if (
        ch.verificationStatus === 'verified' ||
        probe?.verdict === 'pass'
      ) {
        hasVerified = true;
      }
    }
    const badgeStatus: PublicVerificationBadgeStatus = hasSuspect
      ? 'suspect'
      : hasVerified
        ? 'verified'
        : 'untested';

    let status: PublicHealthStatus;
    if (!hasReadyChannel) {
      status = 'outage';
    } else if (
      (availability24hPct !== null && availability24hPct < 95) ||
      ttftTier === 'congested'
    ) {
      status = 'degraded';
      degradedModelCount += 1;
    } else {
      status = 'operational';
      healthyModelCount += 1;
    }

    return {
      modelId,
      status,
      availability24hPct,
      sampleCount24h,
      ttftTier,
      ttftP50Ms,
      ttftP95Ms,
      verificationBadge: {
        status: badgeStatus,
        lastCheckedAt,
      },
    };
  });

  const overallAvailability24hPct =
    totalPublicRequests24h > 0
      ? Math.round((totalPublicSuccess24h / totalPublicRequests24h) * 1000) / 10
      : null;

  let overallStatus: PublicHealthStatus = 'operational';
  if (models.length > 0 && healthyModelCount === 0 && degradedModelCount === 0) {
    overallStatus = 'outage';
  } else if (
    (models.length > 0 && healthyModelCount < models.length) ||
    (overallAvailability24hPct !== null && overallAvailability24hPct < 98)
  ) {
    overallStatus = 'degraded';
  }

  const activeAnnouncement = resolveActiveAnnouncement(
    settings.announcement,
    now,
  );
  const announcements: PublicStatusAnnouncementItem[] = activeAnnouncement
    ? [
        {
          id: activeAnnouncement.id,
          level: activeAnnouncement.level,
          title: activeAnnouncement.title,
          body: activeAnnouncement.content,
          linkUrl: activeAnnouncement.linkUrl,
          linkLabel: activeAnnouncement.linkLabel,
          updatedAt: activeAnnouncement.updatedAt,
          expiresAt: activeAnnouncement.expiresAt,
        },
      ]
    : [];

  // 5. Sanitized public trust metrics (ModelDial 82-model integrity + 30d BPE interceptions)
  let modelDialTestedModels = 0;
  let modelDialVerifiedModels = 0;
  for (const m of models) {
    if (m.verificationBadge.status !== 'untested') {
      modelDialTestedModels += 1;
      if (m.verificationBadge.status === 'verified') {
        modelDialVerifiedModels += 1;
      }
    }
  }
  const modelDialVerifiedRatePct =
    modelDialTestedModels > 0
      ? Math.round((modelDialVerifiedModels / modelDialTestedModels) * 1000) / 10
      : null;

  let bpeProtectedRequests30d = 0;
  let bpeSavedTokens30d = 0;
  if (publicChannelIdSet.size > 0) {
    const since30dMs = now - 30 * DAY_MS;
    const bpeRows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT
             channel_id,
             input_tokens,
             output_tokens,
             platform_input_tokens,
             platform_output_tokens,
             usage_audit_status
           FROM request_logs
           WHERE usage_audit_status IN ('clamped_drift', 'inflation_flagged')
             AND created_at >= ?
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(since30dMs, MAX_BPE_LOG_ROWS_FOR_STATUS) as Array<{
        channel_id: string | null;
        input_tokens: number;
        output_tokens: number;
        platform_input_tokens: number;
        platform_output_tokens: number;
        usage_audit_status: string;
      }>,
    );
    const driftPct =
      Math.max(
        1,
        Number(settings.verification.inflationDriftThresholdPct || 12),
      ) / 100;
    const fraudPct =
      Math.max(
        1,
        Number(settings.verification.inflationFraudThresholdPct || 30),
      ) / 100;
    const fraudMinDelta = Math.max(
      1,
      Math.round(
        Number(settings.verification.inflationFraudMinDeltaTokens || 100),
      ),
    );
    for (const br of bpeRows) {
      const chId = br.channel_id ? String(br.channel_id) : '';
      if (!chId || !publicChannelIdSet.has(chId)) continue;
      bpeProtectedRequests30d += 1;
      const settledIn = Math.max(0, Number(br.input_tokens || 0));
      const settledOut = Math.max(0, Number(br.output_tokens || 0));
      const platIn = Math.max(0, Number(br.platform_input_tokens || 0));
      const platOut = Math.max(0, Number(br.platform_output_tokens || 0));
      const inEligible = !(platIn > 0 && settledIn > platIn);
      const outEligible = !(platOut > 0 && settledOut > platOut);
      const baseIn = inEligible ? (settledIn > 0 ? settledIn : platIn) : 0;
      const baseOut = outEligible ? (settledOut > 0 ? settledOut : platOut) : 0;
      const baseTotal = baseIn + baseOut;
      if (baseTotal > 0) {
        const isFraud = br.usage_audit_status === 'inflation_flagged';
        const minSaved = isFraud
          ? Math.max(fraudMinDelta, Math.round(baseTotal * fraudPct))
          : Math.max(25, Math.round(baseTotal * driftPct));
        bpeSavedTokens30d += minSaved;
      }
    }
  }

  return {
    generatedAt: now,
    cacheTtlSec: PUBLIC_STATUS_CACHE_TTL_SEC,
    overallStatus,
    summary: {
      availability24hPct: overallAvailability24hPct,
      sampleCount24h: totalPublicRequests24h,
      publicModelCount: models.length,
      healthyModelCount,
    },
    trustMetrics: {
      modelDialVerifiedRatePct,
      modelDialTestedModels,
      modelDialCatalogSize: MODEL_DIAL_CATALOG_SIZE,
      bpeProtectedRequests30d,
      bpeSavedTokens30d,
    },
    models,
    announcements,
  };
}

export function getCachedPublicStatus(
  deps: {
    db: FlashDatabase;
    repo: FlashRepository;
    runtime: RuntimeState;
  },
  now = Date.now(),
): { payload: PublicStatusPayload; json: string; cacheHit: boolean } {
  const cached = statusCacheByDb.get(deps.db);
  if (cached && now < cached.expiresAt) {
    return {
      payload: cached.payload,
      json: cached.json,
      cacheHit: true,
    };
  }
  const payload = computePublicStatusSnapshot(deps, now);
  const json = JSON.stringify(payload);
  statusCacheByDb.set(deps.db, {
    expiresAt: now + PUBLIC_STATUS_CACHE_TTL_MS,
    payload,
    json,
  });
  return { payload, json, cacheHit: false };
}
