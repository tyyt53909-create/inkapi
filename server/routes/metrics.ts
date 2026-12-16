import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import {
  isLoopbackBindHost,
  isProductionEnv,
  type AppConfig,
} from '../config.js';
import { roundMicroCny } from '../core/billing-chain.js';
import { HOUR_MS } from '../core/hourly-stats.js';
import { metricsCollector } from '../core/metrics-collector.js';
import { getReconciliationMetricsSnapshot } from '../core/payments/reconciliation-sentinel.js';
import type { RuntimeState } from '../core/runtime-state.js';
import { DAY_MS } from '../core/time.js';
import { IdentityRepository } from '../db/identity-repo.js';
import type {
  ChannelHealthStatus,
  ChannelSourceType,
  FlashRepository,
} from '../db/repositories.js';
import {
  ADMIN_PASSWORD_SETTING_KEY,
  BOOTSTRAP_ADMIN_USERNAME,
  type FlashDatabase,
} from '../db/sqlite.js';
import { APP_VERSION } from '../version.js';
import { SESSION_COOKIE_NAME, isLoopbackRequest } from './auth.js';
import { renderOtelMetrics } from '../core/trace.js';

export interface MetricsRouteDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
  identity?: IdentityRepository;
}

const KNOWN_SOURCE_TYPES: readonly ChannelSourceType[] = [
  'official_payg',
  'subscription_relay',
  'self_hosted',
];
const KNOWN_HEALTH_STATUSES: readonly ChannelHealthStatus[] = [
  'healthy',
  'quarantined',
];

export function escapePromLabelValue(raw: string | number | boolean): string {
  return String(raw)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
}

function formatPromNumber(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return String(Object.is(val, -0) ? 0 : val);
}

function verifyBearerTokenTimingSafe(
  authHeader: string,
  configuredToken: string,
): boolean {
  if (!authHeader || configuredToken.length === 0) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const candidate = match[1]!.trim();
  if (!candidate) return false;

  const candidateDigest = crypto
    .createHash('sha256')
    .update(candidate, 'utf8')
    .digest();
  const expectedDigest = crypto
    .createHash('sha256')
    .update(configuredToken, 'utf8')
    .digest();
  return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

function isPasswordConfigured(
  deps: Pick<MetricsRouteDeps, 'config' | 'db'>,
  identity: IdentityRepository,
): boolean {
  if (deps.config.envAdminPassword) return true;
  if (deps.db.getSettingRaw<string>(ADMIN_PASSWORD_SETTING_KEY)) return true;
  const adminUser = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME);
  return Boolean(adminUser?.passwordHash);
}

function authorizeMetricsRequest(
  c: Context,
  deps: MetricsRouteDeps,
  metricsBearerToken: string,
  now: number,
): 'authorized' | 'forbidden' | 'password_change_required' | 'unauthorized' {
  const authHeader = c.req.header('authorization')?.trim() ?? '';
  if (
    authHeader.length > 0 &&
    metricsBearerToken.length > 0 &&
    verifyBearerTokenTimingSafe(authHeader, metricsBearerToken)
  ) {
    return 'authorized';
  }

  const identity = deps.identity ?? new IdentityRepository(deps.db);
  const rawSessionToken = getCookie(c, SESSION_COOKIE_NAME);
  let rejectedKnownSession = false;

  if (rawSessionToken) {
    const session = identity.getSessionByToken(rawSessionToken, now);
    if (session) {
      const userRecord = identity.getUserById(session.userId);
      if (userRecord && userRecord.status === 'active') {
        if (userRecord.mustChangePassword) {
          return 'password_change_required';
        }
        return userRecord.role === 'operator' ? 'authorized' : 'forbidden';
      }
      rejectedKnownSession = true;
    } else if (identity.hasKnownSessionToken(rawSessionToken)) {
      rejectedKnownSession = true;
    }
  } else {
    const ctxUser = c.get('user');
    if (ctxUser) {
      if (ctxUser.mustChangePassword) {
        return 'password_change_required';
      }
      return ctxUser.role === 'operator' ? 'authorized' : 'forbidden';
    }
  }

  // Loopback bypass matches operator console auth when no password is set and no bad token/session was sent
  if (
    authHeader.length === 0 &&
    !rejectedKnownSession &&
    !isPasswordConfigured(deps, identity) &&
    isLoopbackBindHost(deps.config.host) &&
    !isProductionEnv(deps.config) &&
    isLoopbackRequest(c, deps.config)
  ) {
    const adminUser = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME);
    if (!adminUser || adminUser.status === 'active') {
      return 'authorized';
    }
  }

  return 'unauthorized';
}

export function renderPrometheusMetrics(
  deps: Pick<MetricsRouteDeps, 'db' | 'repo' | 'runtime'> & {
    config?: Pick<AppConfig, 'dataDir'>;
  },
  now = Date.now(),
): string {
  const lines: string[] = [];
  const dbOk = deps.db.ping();
  const schemaVersion = deps.db.getSchemaVersion();

  lines.push(
    '# HELP flash_studio_info Flash Studio build and SQLite schema version info.',
    '# TYPE flash_studio_info gauge',
    `flash_studio_info{version="${escapePromLabelValue(APP_VERSION)}",schema_version="${escapePromLabelValue(schemaVersion)}"} 1`,
  );

  lines.push(
    '# HELP flash_studio_up Whether the Flash Studio gateway and SQLite database are healthy.',
    '# TYPE flash_studio_up gauge',
    `flash_studio_up ${dbOk ? 1 : 0}`,
  );

  const channels = deps.repo.listChannels();
  const channelCounts = new Map<string, number>();
  for (const enabled of ['true', 'false'] as const) {
    for (const health of KNOWN_HEALTH_STATUSES) {
      for (const sourceType of KNOWN_SOURCE_TYPES) {
        channelCounts.set(`${enabled}|${health}|${sourceType}`, 0);
      }
    }
  }
  for (const ch of channels) {
    const key = `${ch.enabled ? 'true' : 'false'}|${ch.healthStatus}|${ch.sourceType}`;
    channelCounts.set(key, (channelCounts.get(key) ?? 0) + 1);
  }

  lines.push(
    '# HELP flash_studio_channels_total Configured upstream channels by enabled state, health status, and source type.',
    '# TYPE flash_studio_channels_total gauge',
  );
  for (const [key, count] of channelCounts.entries()) {
    const [enabled, healthStatus, sourceType] = key.split('|');
    lines.push(
      `flash_studio_channels_total{enabled="${escapePromLabelValue(enabled!)}",health_status="${escapePromLabelValue(healthStatus!)}",source_type="${escapePromLabelValue(sourceType!)}"} ${formatPromNumber(count)}`,
    );
  }

  lines.push(
    '# HELP flash_studio_channel_in_cooldown Whether an upstream channel is currently in failure cooldown (1 = cooling, 0 = ready).',
    '# TYPE flash_studio_channel_in_cooldown gauge',
  );
  for (const ch of channels) {
    const cooling = deps.runtime.isInCooldown(ch.id, now) ? 1 : 0;
    lines.push(
      `flash_studio_channel_in_cooldown{channel_id="${escapePromLabelValue(ch.id)}",tier="${escapePromLabelValue(ch.tier)}",source_type="${escapePromLabelValue(ch.sourceType)}"} ${cooling}`,
    );
  }

  lines.push(
    '# HELP flash_studio_channel_active_concurrency Current in-flight upstream requests per channel.',
    '# TYPE flash_studio_channel_active_concurrency gauge',
  );
  for (const ch of channels) {
    const active = deps.runtime.getActiveCount(ch.id);
    lines.push(
      `flash_studio_channel_active_concurrency{channel_id="${escapePromLabelValue(ch.id)}"} ${formatPromNumber(active)}`,
    );
  }

  lines.push(
    '# HELP flash_studio_channel_key_pool_keys Upstream API keys per channel key pool grouped by state.',
    '# TYPE flash_studio_channel_key_pool_keys gauge',
  );
  for (const ch of channels) {
    const poolCount =
      ch.apiKeys && ch.apiKeys.length > 0
        ? ch.apiKeys.length
        : ch.apiKey
          ? 1
          : 0;
    const summary = deps.runtime.keyPool.getPoolSummary(ch.id, poolCount, now);
    const escapedId = escapePromLabelValue(ch.id);
    lines.push(
      `flash_studio_channel_key_pool_keys{channel_id="${escapedId}",state="healthy"} ${formatPromNumber(summary.healthyKeys)}`,
      `flash_studio_channel_key_pool_keys{channel_id="${escapedId}",state="cooled"} ${formatPromNumber(summary.cooledKeys)}`,
    );
  }

  // P2-2: Read rolling 24h metrics from pre-aggregated hourly_stats + in-memory
  // incremental counters/histograms instead of scanning raw request_logs.
  const since24hHourMs = Math.floor((now - DAY_MS) / HOUR_MS) * HOUR_MS;
  const hourlyAggRow = deps.db.raw
    .prepare(
      `SELECT
        COALESCE(SUM(requests), 0) AS requests,
        COALESCE(SUM(success_requests), 0) AS success_requests,
        COALESCE(SUM(error_requests), 0) AS error_requests,
        COALESCE(SUM(failover_requests), 0) AS failover_requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cost_cny), 0) AS cost_cny
       FROM hourly_stats
       WHERE hour_start_ms >= ?`,
    )
    .get(since24hHourMs) as
    | {
        requests?: number;
        success_requests?: number;
        error_requests?: number;
        failover_requests?: number;
        input_tokens?: number;
        output_tokens?: number;
        cache_read_tokens?: number;
        cost_cny?: number;
      }
    | undefined;

  const rollingReqs = metricsCollector.getRolling24hRequestCounts(deps.db, now);
  lines.push(
    '# HELP flash_studio_requests_24h_total Rolling 24-hour gateway requests grouped by outcome and client protocol.',
    '# TYPE flash_studio_requests_24h_total gauge',
  );
  if (rollingReqs.length > 0) {
    for (const r of rollingReqs) {
      lines.push(
        `flash_studio_requests_24h_total{outcome="${escapePromLabelValue(r.outcome)}",client_protocol="${escapePromLabelValue(r.clientProtocol)}"} ${formatPromNumber(r.count)}`,
      );
    }
  } else if (Number(hourlyAggRow?.requests ?? 0) > 0) {
    const failoverSucc = Number(hourlyAggRow?.failover_requests ?? 0);
    const directSucc = Math.max(
      0,
      Number(hourlyAggRow?.success_requests ?? 0) - failoverSucc,
    );
    const errReqs = Number(hourlyAggRow?.error_requests ?? 0);
    if (directSucc > 0) {
      lines.push(
        `flash_studio_requests_24h_total{outcome="success",client_protocol="all"} ${formatPromNumber(directSucc)}`,
      );
    }
    if (failoverSucc > 0) {
      lines.push(
        `flash_studio_requests_24h_total{outcome="failover_success",client_protocol="all"} ${formatPromNumber(failoverSucc)}`,
      );
    }
    if (errReqs > 0) {
      lines.push(
        `flash_studio_requests_24h_total{outcome="error",client_protocol="all"} ${formatPromNumber(errReqs)}`,
      );
    }
  }

  const input24h = Number(hourlyAggRow?.input_tokens ?? 0);
  const output24h = Number(hourlyAggRow?.output_tokens ?? 0);
  const cacheRead24h = Number(hourlyAggRow?.cache_read_tokens ?? 0);
  const costCny24h = roundMicroCny(Number(hourlyAggRow?.cost_cny ?? 0));

  lines.push(
    '# HELP flash_studio_tokens_24h_total Rolling 24-hour processed tokens grouped by direction.',
    '# TYPE flash_studio_tokens_24h_total gauge',
    `flash_studio_tokens_24h_total{direction="input"} ${formatPromNumber(input24h)}`,
    `flash_studio_tokens_24h_total{direction="output"} ${formatPromNumber(output24h)}`,
    `flash_studio_tokens_24h_total{direction="cache_read"} ${formatPromNumber(cacheRead24h)}`,
  );

  lines.push(
    '# HELP flash_studio_cost_cny_24h_total Rolling 24-hour billed request cost in CNY.',
    '# TYPE flash_studio_cost_cny_24h_total gauge',
    `flash_studio_cost_cny_24h_total ${formatPromNumber(costCny24h)}`,
  );

  lines.push(
    '# HELP flash_studio_sticky_sessions_active Currently active sticky routing sessions.',
    '# TYPE flash_studio_sticky_sessions_active gauge',
    `flash_studio_sticky_sessions_active ${formatPromNumber(deps.runtime.getStickyCount(now))}`,
  );

  // Core latency & runtime histograms / gauges
  lines.push(
    ...metricsCollector.ttftHistogram.render(
      'flash_studio_ttft_ms',
      'Time to first token (TTFT) latency distribution in milliseconds.',
    ),
  );

  lines.push(
    ...metricsCollector.tpotHistogram.render(
      'flash_studio_tpot_ms',
      'Time per output token (TPOT) generation latency distribution in milliseconds.',
    ),
  );

  const elLag = metricsCollector.getEventLoopLagStatsMs();
  lines.push(
    '# HELP flash_studio_event_loop_lag_ms Node.js event loop lag percentiles and max in milliseconds.',
    '# TYPE flash_studio_event_loop_lag_ms gauge',
    `flash_studio_event_loop_lag_ms{stat="p50"} ${formatPromNumber(elLag.p50)}`,
    `flash_studio_event_loop_lag_ms{stat="p95"} ${formatPromNumber(elLag.p95)}`,
    `flash_studio_event_loop_lag_ms{stat="p99"} ${formatPromNumber(elLag.p99)}`,
    `flash_studio_event_loop_lag_ms{stat="max"} ${formatPromNumber(elLag.max)}`,
  );

  lines.push(
    '# HELP flash_studio_process_rss_bytes Resident set size (RSS) memory of the Node.js gateway process in bytes.',
    '# TYPE flash_studio_process_rss_bytes gauge',
    `flash_studio_process_rss_bytes ${formatPromNumber(process.memoryUsage().rss)}`,
  );

  lines.push(
    ...metricsCollector.sqliteWriteHistogram.render(
      'flash_studio_sqlite_write_duration_ms',
      'SQLite write transaction and request log persistence duration in milliseconds.',
    ),
  );

  lines.push(
    '# HELP flash_studio_sqlite_busy_retries_total Total transient SQLite BUSY/LOCKED write retries.',
    '# TYPE flash_studio_sqlite_busy_retries_total counter',
    `flash_studio_sqlite_busy_retries_total ${formatPromNumber(metricsCollector.getSqliteBusyRetriesTotal())}`,
  );

  const budgetCounters = metricsCollector.getBudgetReserveCounters();
  lines.push(
    '# HELP flash_studio_budget_reserve_attempts_total Total in-flight budget reservation attempts.',
    '# TYPE flash_studio_budget_reserve_attempts_total counter',
    `flash_studio_budget_reserve_attempts_total ${formatPromNumber(budgetCounters.attempts)}`,
    '# HELP flash_studio_budget_reserve_failures_total Total rejected in-flight budget reservation attempts.',
    '# TYPE flash_studio_budget_reserve_failures_total counter',
    `flash_studio_budget_reserve_failures_total ${formatPromNumber(budgetCounters.failures)}`,
  );

  const dlqSize = metricsCollector.getDeadLetterQueueSize(deps.config?.dataDir);
  lines.push(
    '# HELP flash_studio_dead_letter_queue_size Pending request log records in the dead-letter queue file.',
    '# TYPE flash_studio_dead_letter_queue_size gauge',
    `flash_studio_dead_letter_queue_size ${formatPromNumber(dlqSize)}`,
  );

  const zeroSum = metricsCollector.getLedgerZeroSumStatus(deps.db, now);
  lines.push(
    '# HELP flash_studio_ledger_zero_sum_ok Whether the double-entry ledger net sum equals zero (1 = ok, 0 = drift).',
    '# TYPE flash_studio_ledger_zero_sum_ok gauge',
    `flash_studio_ledger_zero_sum_ok ${zeroSum.ok ? 1 : 0}`,
    '# HELP flash_studio_ledger_zero_sum_checked_at_seconds Unix timestamp in seconds when ledger zero-sum was last checked.',
    '# TYPE flash_studio_ledger_zero_sum_checked_at_seconds gauge',
    `flash_studio_ledger_zero_sum_checked_at_seconds ${formatPromNumber(zeroSum.checkedAtSec)}`,
  );

  const reconSnap = getReconciliationMetricsSnapshot(deps.db);
  lines.push(
    '# HELP flash_studio_reconciliation_ok Whether the latest hourly ledger & payment trial-balance reconciliation passed all invariants (1 = ok, 0 = drift).',
    '# TYPE flash_studio_reconciliation_ok gauge',
    `flash_studio_reconciliation_ok ${reconSnap.ok ? 1 : 0}`,
    '# HELP flash_studio_reconciliation_diff_micro_cny Total absolute reconciliation discrepancy in micro-CNY from the latest sentinel run.',
    '# TYPE flash_studio_reconciliation_diff_micro_cny gauge',
    `flash_studio_reconciliation_diff_micro_cny ${formatPromNumber(reconSnap.diffMicroCny)}`,
    '# HELP flash_studio_reconciliation_last_run_seconds Unix timestamp in seconds when the reconciliation sentinel last ran.',
    '# TYPE flash_studio_reconciliation_last_run_seconds gauge',
    `flash_studio_reconciliation_last_run_seconds ${formatPromNumber(reconSnap.lastRunSeconds)}`,
  );

  // Media gateway task & hold metrics (strictly no user_id, api_key_id, or task_id labels)
  try {
    const taskRows = deps.db.raw
      .prepare(
        `SELECT status, operation, COUNT(*) AS cnt
         FROM media_tasks
         GROUP BY status, operation
         ORDER BY status ASC, operation ASC`,
      )
      .all() as Array<{ status?: string; operation?: string; cnt?: number }>;
    lines.push(
      '# HELP flash_studio_media_tasks_total Media tasks grouped by internal status and operation.',
      '# TYPE flash_studio_media_tasks_total gauge',
    );
    let reconcilingCount = 0;
    for (const row of taskRows) {
      const st = String(row.status ?? '');
      const op = String(row.operation ?? '');
      const cnt = Math.trunc(Number(row.cnt ?? 0));
      if (st === 'reconciling') reconcilingCount += cnt;
      lines.push(
        `flash_studio_media_tasks_total{status="${escapePromLabelValue(st)}",operation="${escapePromLabelValue(op)}"} ${formatPromNumber(cnt)}`,
      );
    }
    lines.push(
      '# HELP flash_studio_media_reconciling_tasks Media tasks currently in reconciling state awaiting verification or expiry.',
      '# TYPE flash_studio_media_reconciling_tasks gauge',
      `flash_studio_media_reconciling_tasks ${formatPromNumber(reconcilingCount)}`,
    );

    const holdRow = deps.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS active_micro_cny
         FROM media_holds
         WHERE status = 'active'`,
      )
      .get() as { cnt?: number; active_micro_cny?: number } | undefined;
    const reconcilingHoldRow = deps.db.raw
      .prepare(
        `SELECT COALESCE(SUM(h.reserved_micro_cny - h.settled_micro_cny - h.released_micro_cny), 0) AS reconciling_micro_cny
         FROM media_holds h
         JOIN media_tasks t ON t.id = h.task_id
         WHERE h.status = 'active' AND t.status = 'reconciling'`,
      )
      .get() as { reconciling_micro_cny?: number } | undefined;
    lines.push(
      '# HELP flash_studio_media_active_holds_count Currently active media balance holds.',
      '# TYPE flash_studio_media_active_holds_count gauge',
      `flash_studio_media_active_holds_count ${formatPromNumber(Math.trunc(Number(holdRow?.cnt ?? 0)))}`,
      '# HELP flash_studio_media_active_holds_micro_cny Total currently held media balance across active holds in micro-CNY.',
      '# TYPE flash_studio_media_active_holds_micro_cny gauge',
      `flash_studio_media_active_holds_micro_cny ${formatPromNumber(Math.trunc(Number(holdRow?.active_micro_cny ?? 0)))}`,
      '# HELP flash_studio_media_reconciling_holds_micro_cny Total held balance for media tasks in reconciling state in micro-CNY.',
      '# TYPE flash_studio_media_reconciling_holds_micro_cny gauge',
      `flash_studio_media_reconciling_holds_micro_cny ${formatPromNumber(Math.trunc(Number(reconcilingHoldRow?.reconciling_micro_cny ?? 0)))}`,
    );

    const chTaskRows = deps.db.raw
      .prepare(
        `SELECT channel_id, status, COUNT(*) AS cnt
         FROM media_tasks
         GROUP BY channel_id, status
         ORDER BY channel_id ASC, status ASC`,
      )
      .all() as Array<{ channel_id?: string; status?: string; cnt?: number }>;
    lines.push(
      '# HELP flash_studio_media_channel_tasks_total Media tasks grouped by channel_id and internal status.',
      '# TYPE flash_studio_media_channel_tasks_total gauge',
    );
    for (const row of chTaskRows) {
      lines.push(
        `flash_studio_media_channel_tasks_total{channel_id="${escapePromLabelValue(String(row.channel_id ?? ''))}",status="${escapePromLabelValue(String(row.status ?? ''))}"} ${formatPromNumber(Math.trunc(Number(row.cnt ?? 0)))}`,
      );
    }

    const assetRow = deps.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS total_bytes
         FROM media_assets
         WHERE visibility IN ('staging', 'published')`,
      )
      .get() as { cnt?: number; total_bytes?: number } | undefined;
    lines.push(
      '# HELP flash_studio_media_assets_count Active staged or published media asset files.',
      '# TYPE flash_studio_media_assets_count gauge',
      `flash_studio_media_assets_count ${formatPromNumber(Math.trunc(Number(assetRow?.cnt ?? 0)))}`,
      '# HELP flash_studio_media_assets_bytes Total bytes of active staged or published media asset files.',
      '# TYPE flash_studio_media_assets_bytes gauge',
      `flash_studio_media_assets_bytes ${formatPromNumber(Math.trunc(Number(assetRow?.total_bytes ?? 0)))}`,
    );
  } catch {
    // Ignore if media tables are absent in minimal synthetic fixtures
  }

  return `${lines.join('\n')}\n`;
}

export function createMetricsRoutes(deps: MetricsRouteDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const settings = deps.db.getSystemSettings();
    if (!settings.observability.metricsEnabled) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    const now = Date.now();
    const authResult = authorizeMetricsRequest(
      c,
      deps,
      settings.observability.metricsBearerToken,
      now,
    );

    if (authResult === 'password_change_required') {
      return c.json(
        {
          error: 'password_change_required',
          message: '当前账号需要先修改初始密码后才能访问监控指标接口',
        },
        403,
        { 'Cache-Control': 'no-store' },
      );
    }

    if (authResult === 'forbidden') {
      return new Response('Forbidden', {
        status: 403,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    if (authResult !== 'authorized') {
      return new Response('Unauthorized', {
        status: 401,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'WWW-Authenticate': 'Bearer realm="flash-studio-metrics"',
        },
      });
    }

    const body = renderPrometheusMetrics(deps, now);
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  });

  // v0.18 M3: OTel-style trace span metrics. Separate endpoint and renderer
  // so the original Prometheus text is untouched.
  router.get('/otel', (c) => {
    const settings = deps.db.getSystemSettings();
    if (!settings.observability.metricsEnabled) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    const now = Date.now();
    const authResult = authorizeMetricsRequest(
      c,
      deps,
      settings.observability.metricsBearerToken,
      now,
    );

    if (authResult === 'password_change_required') {
      return c.json(
        {
          error: 'password_change_required',
          message: '当前账号需要先修改初始密码后才能访问监控指标接口',
        },
        403,
        { 'Cache-Control': 'no-store' },
      );
    }

    if (authResult === 'forbidden') {
      return new Response('Forbidden', {
        status: 403,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    if (authResult !== 'authorized') {
      return new Response('Unauthorized', {
        status: 401,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'WWW-Authenticate': 'Bearer realm="flash-studio-metrics"',
        },
      });
    }

    return new Response(renderOtelMetrics(), {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  });

  return router;
}
