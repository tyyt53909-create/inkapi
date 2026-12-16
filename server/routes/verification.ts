import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { roundMicroCny } from '../core/billing-chain.js';
import type {
  MysteryShopperEngine,
  ProbeVerdict,
} from '../core/mystery-shopper.js';
import {
  analyzeManualDetectorReplies,
  generateDetectorChallenges,
  getOrLoadCatalog,
  resolveChannelDetectorTarget,
  runModelFingerprintDetection,
  type DetectorMode,
  type DetectorUpstreamTarget,
} from '../core/model-detector.js';
import type { AuthType, ChannelProtocol } from '../core/presets.js';
import type { ProbeSuiteCode } from '../core/probe-suites.js';
import {
  computeChannelReputation,
  getPublicMarketReputation,
} from '../core/reputation.js';
import { validateUpstreamBaseUrlWithDns } from '../core/ssrf.js';
import type { FlashRepository } from '../db/repositories.js';
import { toPlainArray, type FlashDatabase } from '../db/sqlite.js';

export interface VerificationRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  mysteryShopper: MysteryShopperEngine;
  dataDir?: string;
}

const detectorModeEnum = z.enum([
  'standard',
  'precise',
  'random_swap',
  'long_input',
  'short_vs_long',
]);

const detectorProtocolEnum = z.enum([
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
]);

const runDetectorSchema = z.object({
  channelId: z.string().trim().max(80).optional(),
  adHoc: z
    .object({
      baseUrl: z.string().trim().url('请输入有效的 http:// 或 https:// 接口地址').max(512),
      apiKey: z.string().max(512).optional().default(''),
      authType: z.enum(['bearer', 'x-api-key', 'custom-header', 'none']).optional().default('bearer'),
      authHeaderName: z.string().max(80).optional().default(''),
      protocol: detectorProtocolEnum.optional().default('openai-chat'),
    })
    .optional(),
  targetModel: z.string().trim().min(1, '请输入或选择待测模型 ID').max(160),
  referenceModelId: z.string().trim().max(160).nullable().optional(),
  protocol: detectorProtocolEnum.optional(),
  mode: detectorModeEnum.optional().default('standard'),
});

const analyzeManualDetectorSchema = z.object({
  targetModel: z.string().trim().min(1, '请输入待测模型名').max(160),
  referenceModelId: z.string().trim().max(160).nullable().optional(),
  outputs: z
    .array(
      z.object({
        text: z.string().min(1, '请粘贴模型回答').max(200_000),
        expectedCount: z.number().int().min(100).max(500).default(300),
      }),
    )
    .min(1, '至少粘贴 1 条模型回答')
    .max(3, '单次最多分析 3 条回答'),
});

export const probeNowSchema = z.object({
  suite: z.enum(['P1', 'P2', 'P3', 'P4', 'P5', 'P6']).optional(),
  stream: z.boolean().optional(),
  haystackBlocks: z.number().int().min(12).max(200).optional(),
});

export async function executeManualProbeNowRoute(
  c: Context,
  deps: Pick<VerificationRouteDeps, 'repo' | 'mysteryShopper'>,
): Promise<Response> {
  const channelId = c.req.param('id')?.trim() ?? '';
  const channel = channelId ? deps.repo.getChannelById(channelId) : undefined;
  if (!channel) {
    return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
  }
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = probeNowSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return c.json(
      {
        error: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '参数无效',
      },
      400,
    );
  }

  const result = await deps.mysteryShopper.runProbe({
    channelId,
    triggerType: 'manual',
    suite: parsed.data.suite as ProbeSuiteCode | undefined,
    stream: parsed.data.stream,
    haystackBlocks: parsed.data.haystackBlocks,
    bypassBudget: true,
  });

  return c.json({
    ok: !result.skipped,
    ...result,
  });
}

export function createMarketReputationRoutes(db: FlashDatabase): Hono {
  const router = new Hono();

  router.get('/reputation', (c) => {
    if (!db.getSystemSettings().featureFlags.publicMarket) {
      return c.json(
        {
          error: 'feature_disabled',
          message: '公开算力市场当前未开放',
        },
        404,
      );
    }
    const items = getPublicMarketReputation(db);
    return c.json({ items, generatedAt: Date.now() });
  });

  return router;
}

export function createVerificationRoutes(deps: VerificationRouteDeps): Hono {
  const router = new Hono();

  router.get('/probes', (c) => {
    const channelId = c.req.query('channelId')?.trim() || undefined;
    const merchantId = c.req.query('merchantId')?.trim() || undefined;
    const rawVerdict = c.req.query('verdict')?.trim() || undefined;
    const validVerdicts = new Set<ProbeVerdict>([
      'pass',
      'borderline',
      'fail',
      'network_error',
    ]);
    const verdict =
      rawVerdict && validVerdicts.has(rawVerdict as ProbeVerdict)
        ? (rawVerdict as ProbeVerdict)
        : undefined;
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
    const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0);

    const listed = deps.mysteryShopper.listProbes({
      channelId,
      merchantId,
      verdict,
      limit,
      offset,
    });

    const now = Date.now();
    const since7d = now - 7 * 24 * 60 * 60 * 1000;
    const settings = deps.db.getSystemSettings();

    const probeAgg7d = deps.db.raw
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN verdict = 'pass' THEN 1 ELSE 0 END) AS passed,
          SUM(CASE WHEN verdict = 'fail' THEN 1 ELSE 0 END) AS failed
         FROM verification_probes
         WHERE created_at >= ? AND verdict != 'network_error'`,
      )
      .get(since7d) as
      | { total?: number; passed?: number; failed?: number }
      | undefined;

    const total7d = Number(probeAgg7d?.total ?? 0);
    const passRate7d =
      total7d > 0
        ? Math.round((Number(probeAgg7d?.passed ?? 0) / total7d) * 1000) / 10
        : null;

    const inflationAgg7d = deps.db.raw
      .prepare(
        `SELECT
          COUNT(*) AS flagged_count,
          COALESCE(SUM(CASE WHEN usage_audit_status IN ('clamped_drift', 'inflation_flagged') THEN 1 ELSE 0 END), 0) AS clamped_count
         FROM request_logs
         WHERE created_at >= ?
           AND usage_audit_status IN ('clamped_drift', 'inflation_flagged')`,
      )
      .get(since7d) as
      | { flagged_count?: number; clamped_count?: number }
      | undefined;

    const openCompRow = deps.db.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM complaints WHERE status = 'open'",
      )
      .get() as { cnt?: number } | undefined;

    const channelStatusRows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT verification_status, COUNT(*) AS cnt
           FROM channels
           GROUP BY verification_status`,
        )
        .all() as Array<{ verification_status: string; cnt: number }>,
    );
    const statusCounts: Record<string, number> = {
      unverified: 0,
      verified: 0,
      suspect: 0,
      failed: 0,
    };
    for (const r of channelStatusRows) {
      statusCounts[String(r.verification_status)] = Number(r.cnt ?? 0);
    }

    const recentEvents = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT r.*, m.name AS merchant_name, c.name AS channel_name
           FROM reputation_events r
           LEFT JOIN merchants m ON m.id = r.merchant_id
           LEFT JOIN channels c ON c.id = r.channel_id
           ORDER BY r.created_at DESC
           LIMIT 20`,
        )
        .all() as Array<Record<string, unknown>>,
    ).map((r) => ({
      id: String(r.id),
      createdAt: Number(r.created_at),
      merchantId: String(r.merchant_id),
      merchantName: r.merchant_name ? String(r.merchant_name) : null,
      channelId: r.channel_id ? String(r.channel_id) : null,
      channelName: r.channel_name ? String(r.channel_name) : null,
      eventType: String(r.event_type),
      penaltyPoints: Number(r.penalty_points ?? 0),
      refId: r.ref_id ? String(r.ref_id) : null,
      summary: String(r.summary ?? ''),
    }));

    return c.json({
      ...listed,
      summary: {
        passRate7d,
        probeTotal7d: total7d,
        probeFailed7d: Number(probeAgg7d?.failed ?? 0),
        clampedRequests7d: Number(inflationAgg7d?.clamped_count ?? 0),
        openComplaints: Number(openCompRow?.cnt ?? 0),
        todayBudgetSpentCny: roundMicroCny(
          deps.mysteryShopper.getTodayProbeSpentCny(now),
        ),
        dailyBudgetLimitCny: settings.verification.dailyBudgetCny,
        channelStatusCounts: statusCounts,
      },
      recentEvents,
    });
  });

  router.get('/channels/:id/reputation', (c) => {
    const channelId = c.req.param('id');
    const breakdown = computeChannelReputation(deps.db, channelId);
    if (!breakdown) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    return c.json({ reputation: breakdown });
  });

  router.post('/channels/:id/probe-now', (c) =>
    executeManualProbeNowRoute(c, deps),
  );

  // --- Model Fingerprint Detector (Anti-Adulteration Workbench) ---

  router.get('/detector/catalog', async (c) => {
    const catalog = await getOrLoadCatalog(deps.dataDir);
    return c.json(catalog);
  });

  router.get('/detector/challenges', (c) => {
    const rawCount = Number(c.req.query('count') ?? 2);
    const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(3, Math.round(rawCount))) : 2;
    return c.json({ challenges: generateDetectorChallenges(count) });
  });

  router.post('/detector/run', async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    const parsed = runDetectorSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '检测参数无效',
        },
        400,
      );
    }

    const { channelId, adHoc, targetModel, referenceModelId, protocol, mode } =
      parsed.data;
    if (!channelId && !adHoc) {
      return c.json(
        {
          error: 'invalid_request',
          message: '请选择已有渠道，或填写临时外部中转站地址与 Key',
        },
        400,
      );
    }

    let target: DetectorUpstreamTarget;
    if (channelId) {
      const channel = deps.repo.getChannelById(channelId);
      if (!channel) {
        return c.json({ error: 'not_found', message: '目标渠道不存在' }, 404);
      }
      const physical = channel.upstreamChannelId
        ? deps.repo.getChannelById(channel.upstreamChannelId) ?? channel
        : channel;
      target = resolveChannelDetectorTarget(
        physical,
        protocol as ChannelProtocol | undefined,
      );
      target.sourceLabel = channel.name;
      target.channelId = channel.id;
    } else {
      const urlCheck = await validateUpstreamBaseUrlWithDns(adHoc!.baseUrl, {
        allowPrivateNetwork: false,
      });
      if (!urlCheck.ok) {
        return c.json(
          { error: 'invalid_request', message: urlCheck.message },
          400,
        );
      }
      if (adHoc!.authType !== 'none' && !adHoc!.apiKey.trim()) {
        return c.json(
          { error: 'invalid_request', message: '请填写临时测试用的 API Key' },
          400,
        );
      }
      target = {
        baseUrl: urlCheck.url.toString().replace(/\/+$/, ''),
        apiKey: adHoc!.apiKey.trim(),
        authType: adHoc!.authType as AuthType,
        authHeaderName: adHoc!.authHeaderName.trim(),
        protocol: (protocol ?? adHoc!.protocol) as ChannelProtocol,
        extraHeaders: {},
        allowPrivateNetwork: false,
        sourceLabel: `外部测试 (${urlCheck.url.host})`,
        channelId: null,
      };
    }

    try {
      const report = await runModelFingerprintDetection({
        target,
        targetModel,
        mode: mode as DetectorMode,
        referenceModelId,
        dataDir: deps.dataDir,
      });
      return c.json({ ok: true, report });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: 'detector_failed',
          message: err instanceof Error ? err.message : '模型指纹检测执行失败',
        },
        500,
      );
    }
  });

  router.post('/detector/analyze', async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    const parsed = analyzeManualDetectorSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '输入内容无效',
        },
        400,
      );
    }
    try {
      const report = await analyzeManualDetectorReplies({
        targetModel: parsed.data.targetModel,
        referenceModelId: parsed.data.referenceModelId,
        outputs: parsed.data.outputs,
        dataDir: deps.dataDir,
      });
      return c.json({ ok: true, report });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: 'detector_failed',
          message: err instanceof Error ? err.message : '手动回复指纹分析失败',
        },
        500,
      );
    }
  });

  return router;
}
