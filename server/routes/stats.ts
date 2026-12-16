import path from 'node:path';
import { Hono } from 'hono';
import {
  computeHourlyStatsSeries,
  type HourlySeriesPoint,
  type HourlyStatsPayload,
} from '../core/hourly-stats.js';
import {
  computeSavingsBreakdown,
  type SavingsBreakdown,
  type SavingsLogSample,
} from '../core/pricing.js';
import {
  getBeijingMinutesOfDay,
  getCurrentPeriodStatus,
  isBeijingOffPeak,
} from '../core/time.js';
import type { QuotaAdjustmentTargetType } from '../db/repositories.js';
import type { StatsRouteDeps } from './stats/helpers.js';
import {
  buildMagpieSnapshotPayload,
  syncMagpieSnapshotToDisk,
} from './stats/magpie-snapshot.js';
import { buildOverviewPayload } from './stats/overview-report.js';
import {
  computeDiagnosticsData,
  computeTrendsData,
} from './stats/trends-diagnostics.js';

export {
  computeHourlyStatsSeries,
  computeSavingsBreakdown,
  getBeijingMinutesOfDay,
  getCurrentPeriodStatus,
  isBeijingOffPeak,
  type HourlySeriesPoint,
  type HourlyStatsPayload,
  type SavingsBreakdown,
  type SavingsLogSample,
};
export {
  computeLatencyPercentiles,
  type LatencyPercentiles,
  type StatsRouteDeps,
} from './stats/helpers.js';
export {
  classifyErrorCategory,
  computeDiagnosticsData,
  computeTrendsData,
  type ApiKeyTrendRow,
  type ChannelTrendRow,
  type DailyTrendPoint,
  type DiagnosticsPayload,
  type ErrorCategoryId,
  type ErrorCategoryRow,
  type SlowChannelSummary,
  type SlowRequestSample,
  type TrendsPayload,
} from './stats/trends-diagnostics.js';
export {
  buildDailyReportSummary,
  buildOverviewPayload,
  type DailyReportSummary,
} from './stats/overview-report.js';
export {
  buildMagpieSnapshotPayload,
  syncMagpieSnapshotToDisk,
  type MagpieSnapshotSyncResult,
} from './stats/magpie-snapshot.js';

export function createStatsRoutes(deps: StatsRouteDeps): Hono {
  const router = new Hono();

  router.get('/overview', (c) => {
    return c.json(buildOverviewPayload(deps.db, deps.repo, deps.runtime));
  });

  router.get('/trends', (c) => {
    const daysParam = Number(c.req.query('days')) || 7;
    const days = [7, 14, 30].includes(daysParam)
      ? daysParam
      : Math.min(30, Math.max(1, Math.round(daysParam)));
    return c.json(computeTrendsData(deps.db, days));
  });

  router.get('/hourly', (c) => {
    const hoursParam = Number(c.req.query('hours')) || 24;
    const hours = Math.min(720, Math.max(1, Math.round(hoursParam)));
    return c.json(computeHourlyStatsSeries(deps.db, hours));
  });

  router.get('/diagnostics', (c) => {
    const daysParam = Number(c.req.query('days')) || 7;
    const days = [7, 14, 30].includes(daysParam)
      ? daysParam
      : Math.min(30, Math.max(1, Math.round(daysParam)));
    const slowMsParam = Number(c.req.query('slowMs')) || 5000;
    return c.json(computeDiagnosticsData(deps.db, days, slowMsParam));
  });

  router.get('/adjustments', (c) => {
    const rawTargetType = c.req.query('targetType')?.trim();
    let targetType: QuotaAdjustmentTargetType | undefined;
    if (rawTargetType) {
      if (rawTargetType !== 'api_key' && rawTargetType !== 'member') {
        return c.json(
          { error: 'invalid_request', message: '无效的目标类型' },
          400,
        );
      }
      targetType = rawTargetType;
    }
    const targetId = c.req.query('targetId')?.trim() || undefined;
    const rawLimit = c.req.query('limit')?.trim();
    const parsedLimit = rawLimit ? Number(rawLimit) : Number.NaN;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    const adjustments = deps.repo.listQuotaAdjustments({
      targetType,
      targetId,
      limit,
    });
    return c.json({ adjustments });
  });

  // Redacted, share-safe snapshot for Magpie Artifact dashboard sync
  router.get('/magpie-snapshot', (c) => {
    c.header('cache-control', 'no-store');
    return c.json(buildMagpieSnapshotPayload(deps.db, deps.repo, deps.runtime));
  });

  // Atomically writes redacted snapshot to <dataDir>/magpie-snapshot.json for Magpie Artifact `files` sync
  router.post('/magpie-snapshot/sync', async (c) => {
    const targetDir = deps.dataDir ?? path.resolve(process.cwd(), 'data');
    const result = await syncMagpieSnapshotToDisk(
      deps.db,
      deps.repo,
      deps.runtime,
      targetDir,
    );
    return c.json(result);
  });

  return router;
}
