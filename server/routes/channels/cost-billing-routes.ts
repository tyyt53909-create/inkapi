import type { Hono } from 'hono';
import { z } from 'zod';
import {
  detectChannelCostCapabilities,
  multiplierFromTargetMargin,
  targetMarginFromMultiplier,
} from '../../core/cost-billing/adapter.js';
import {
  buildCostReconciliationSummary,
  loadChannelCostConfigFromDb,
  reconcilePendingCostLookups,
  saveChannelCostConfig,
} from '../../core/cost-billing/recorder.js';
import type {
  ChannelCostBillingConfig,
  ChannelCostState,
} from '../../core/cost-billing/types.js';
import type { ChannelsRouteDeps } from './schemas.js';

const billingSourceEnum = z.enum([
  'response_actual',
  'async_generation_lookup',
  'synced_price_table',
  'manual_base_multiplier',
  'independent_price',
  'fixed_cost',
  'unpriced',
]);

const detectSchema = z.object({
  channelId: z.string().trim().min(1).max(80).optional(),
  baseUrl: z.string().trim().min(1).max(512).optional(),
  apiKey: z.string().max(512).optional(),
  providerPreset: z.string().max(64).optional(),
});

const modelPriceEntrySchema = z.object({
  pattern: z.string().trim().min(1).max(120),
  inputPerM: z.number().min(0),
  cacheReadPerM: z.number().min(0),
  cacheWritePerM: z.number().min(0).optional(),
  outputPerM: z.number().min(0),
  perRequest: z.number().min(0).optional(),
  unit: z.string().trim().max(32).optional(),
});

const independentPriceEntrySchema = z.object({
  pattern: z.string().trim().min(1).max(120),
  inputCreditsPerM: z.number().min(0),
  cacheReadCreditsPerM: z.number().min(0),
  cacheWriteCreditsPerM: z.number().min(0).optional(),
  outputCreditsPerM: z.number().min(0),
  perRequestCredits: z.number().min(0).optional(),
});

const updateCostConfigSchema = z.object({
  preferredSource: billingSourceEnum.nullable().optional(),
  manualOverride: z.boolean().optional(),
  detectedCapabilities: z.array(billingSourceEnum).optional(),
  purchaseCnyAmount: z.number().positive().nullable().optional(),
  purchaseUpstreamUnits: z.number().positive().nullable().optional(),
  purchaseUnitName: z.string().trim().min(1).max(32).optional(),
  purchaseFxCnyPerUnit: z.number().positive().nullable().optional(),
  saleMultiplier: z.number().positive().max(1000).optional(),
  targetGrossMarginPct: z.number().min(0).max(99).nullable().optional(),
  independentPricing: z.boolean().optional(),
  independentPrices: z.array(independentPriceEntrySchema).max(200).optional(),
  syncedPriceTable: z.array(modelPriceEntrySchema).max(500).optional(),
  manualBasePrices: z.array(modelPriceEntrySchema).max(200).optional(),
  asyncLookupPath: z.string().trim().max(240).optional(),
  fixedMonthlyCostCny: z.number().min(0).nullable().optional(),
  anomalyWarnPct: z.number().positive().max(10_000).optional(),
  anomalyThrottlePct: z.number().positive().max(10_000).optional(),
  anomalyPausePct: z.number().positive().max(10_000).optional(),
});

export function registerChannelCostBillingRoutes(
  router: Hono,
  deps: ChannelsRouteDeps,
): void {
  router.post('/detect-cost-capabilities', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = detectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    let baseUrl = parsed.data.baseUrl ?? '';
    let apiKey = parsed.data.apiKey ?? '';
    let providerPreset = parsed.data.providerPreset ?? '';
    if (parsed.data.channelId) {
      const ch = deps.repo.getChannelById(parsed.data.channelId);
      if (!ch) {
        return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
      }
      baseUrl = baseUrl || ch.baseUrl;
      apiKey = apiKey || ch.apiKey;
      providerPreset = providerPreset || ch.providerPreset;
    }
    if (!baseUrl) {
      return c.json(
        { error: 'invalid_request', message: '请提供渠道地址或渠道 ID' },
        400,
      );
    }

    const settings = deps.db?.getSystemSettings();
    const detected = await detectChannelCostCapabilities({
      baseUrl,
      apiKey,
      providerPreset,
      defaultUsdToCnyRate:
        settings?.credits.upstreamUsdToCnyRate ??
        settings?.relayQuota.usdToCnyRate ??
        7.2,
    });

    return c.json({
      detected,
      saleCreditsPerCny: settings?.credits.saleCreditsPerCny ?? 100,
      marginExamples: {
        margin20Multiplier: multiplierFromTargetMargin(20),
        margin33Multiplier: multiplierFromTargetMargin(33.33),
        margin50Multiplier: multiplierFromTargetMargin(50),
      },
    });
  });

  router.get('/cost-reconciliation', (c) => {
    if (!deps.db) {
      return c.json({ error: 'db_unavailable' }, 500);
    }
    const channelId = c.req.query('channelId')?.trim() || undefined;
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
    const summary = buildCostReconciliationSummary(deps.db, {
      channelId,
      limit,
    });
    return c.json({ summary });
  });

  router.post('/cost-reconciliation/retry', async (c) => {
    if (!deps.db) {
      return c.json({ error: 'db_unavailable' }, 500);
    }
    const res = await reconcilePendingCostLookups({
      db: deps.db,
      resolveChannelCredentials: (chId) => {
        const ch = deps.repo.getChannelById(chId);
        return ch ? { baseUrl: ch.baseUrl, apiKey: ch.apiKey } : null;
      },
    });
    return c.json({ ok: true, ...res });
  });

  router.get('/:id/cost-billing', (c) => {
    if (!deps.db) {
      return c.json({ error: 'db_unavailable' }, 500);
    }
    const id = c.req.param('id');
    const ch = deps.repo.getChannelById(id);
    if (!ch) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const { config, status } = loadChannelCostConfigFromDb(deps.db, ch.id);
    const settings = deps.db.getSystemSettings();
    const costStateFilter = c.req.query('costState') as
      | ChannelCostState
      | undefined;
    const summary = buildCostReconciliationSummary(deps.db, {
      channelId: ch.id,
      limit: 30,
    });
    return c.json({
      channelId: ch.id,
      status,
      config,
      impliedGrossMarginPct: targetMarginFromMultiplier(config.saleMultiplier),
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      summary: costStateFilter
        ? {
            ...summary,
            recentRecords: summary.recentRecords.filter(
              (r) => r.costState === costStateFilter,
            ),
          }
        : summary,
    });
  });

  router.put('/:id/cost-billing', async (c) => {
    if (!deps.db) {
      return c.json({ error: 'db_unavailable' }, 500);
    }
    const id = c.req.param('id');
    const ch = deps.repo.getChannelById(id);
    if (!ch) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = updateCostConfigSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '渠道成本计费配置无效',
        },
        400,
      );
    }

    const patch: ChannelCostBillingConfig = { ...parsed.data };
    if (
      patch.targetGrossMarginPct !== undefined &&
      patch.targetGrossMarginPct !== null &&
      patch.saleMultiplier === undefined
    ) {
      patch.saleMultiplier = multiplierFromTargetMargin(
        patch.targetGrossMarginPct,
      );
    }
    const saved = saveChannelCostConfig(deps.db, ch.id, patch);
    deps.repo.invalidateCaches();
    return c.json({
      channelId: ch.id,
      config: saved,
      impliedGrossMarginPct: targetMarginFromMultiplier(saved.saleMultiplier),
    });
  });
}
