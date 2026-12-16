import { describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import {
  ChannelQuotaEstimateDrawer,
  type ChannelQuotaEstimateView,
} from '../web/src/components/ChannelQuotaEstimateDrawer';

const noop = () => {};

const SAMPLE_ESTIMATE: ChannelQuotaEstimateView = {
  channelId: 'ch_m5_demo',
  channelName: 'OpenCode-Go-Primary',
  poolKey: 'pool:demo_pool',
  keySharingMode: 'shared_account',
  sharedGroupKnown: true,
  aggregationNote: '已按共享额度池 pool:demo_pool 去重合并（1 个关联渠道）',
  state: 'estimated',
  limitingWindow: 'weekly',
  lastSuccessAt: 1_700_000_600_000,
  generatedAt: 1_700_000_630_000,
  scenariosAreMutuallyExclusive: true,
  usedForBillingOrFailover: false,
  windows: [
    {
      windowType: 'weekly',
      state: 'estimated',
      rawUsedPct: 20,
      rawRemainingPct: 80,
      precisionDecimals: 0,
      resetsAt: 1_700_432_000_000,
      lastSuccessAt: 1_700_000_600_000,
      tokensPerPct: 200_000,
      requestsPerPct: 20,
      estimatedRemainingTokens: 16_000_000,
      estimatedRemainingRequests: 1_600,
      sampleBatches: 2,
      sampleRequests: 100,
      cumulativeDeltaPct: 5,
      confidence: 'high',
    },
    {
      windowType: 'monthly',
      state: 'estimated',
      rawUsedPct: 60,
      rawRemainingPct: 40,
      precisionDecimals: 0,
      resetsAt: 1_701_728_000_000,
      lastSuccessAt: 1_700_000_600_000,
      tokensPerPct: 500_000,
      requestsPerPct: 50,
      estimatedRemainingTokens: 20_000_000,
      estimatedRemainingRequests: 2_000,
      sampleBatches: 2,
      sampleRequests: 100,
      cumulativeDeltaPct: 2,
      confidence: 'high',
    },
  ],
  combined: {
    scenarioId: 'combined',
    label: '近期真实组合',
    kind: 'combined',
    model: null,
    state: 'estimated',
    limitingWindow: 'weekly',
    estimatedRemainingTokens: 16_000_000,
    estimatedRemainingRequests: 1_600,
    projectedBreakdown: {
      totalTokens: 16_000_000,
      normalizedInputTokens: 12_800_000,
      cacheReadTokens: 9_600_000,
      otherInputTokens: 3_200_000,
      cacheWriteTokens: 0,
      outputTokens: 3_200_000,
      cacheHitRate: 0.75,
      cacheReported: true,
    },
    sampleBatches: 2,
    sampleRequests: 100,
    cumulativeDeltaPct: 5,
    windowEstimates: [],
    backtestErrorPct: null,
    empiricalRangeTokens: null,
    etaExhaustAtMs: null,
    resetComparison: 'insufficient_history',
  },
  modelScenarios: [
    {
      scenarioId: 'model:claude-sonnet-4',
      label: '全部用于 claude-sonnet-4',
      kind: 'single_model',
      model: 'claude-sonnet-4',
      state: 'estimated',
      limitingWindow: 'weekly',
      estimatedRemainingTokens: 12_000_000,
      estimatedRemainingRequests: 1_200,
      projectedBreakdown: {
        totalTokens: 12_000_000,
        normalizedInputTokens: 9_600_000,
        cacheReadTokens: 7_200_000,
        otherInputTokens: 2_400_000,
        cacheWriteTokens: 0,
        outputTokens: 2_400_000,
        cacheHitRate: 0.75,
        cacheReported: true,
      },
      sampleBatches: 2,
      sampleRequests: 80,
      cumulativeDeltaPct: 4,
      windowEstimates: [],
      backtestErrorPct: null,
      empiricalRangeTokens: null,
      etaExhaustAtMs: null,
      resetComparison: 'insufficient_history',
    },
  ],
  evidence: {
    comparableIntervals: [
      {
        windowType: 'weekly',
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_600_000,
        deltaUsedPct: 5,
        requests: 100,
        breakdown: {
          totalTokens: 1_000_000,
          normalizedInputTokens: 800_000,
          cacheReadTokens: 600_000,
          otherInputTokens: 200_000,
          cacheWriteTokens: 0,
          outputTokens: 200_000,
          cacheHitRate: 0.75,
          cacheReported: true,
        },
        models: ['claude-sonnet-4'],
        pureModel: 'claude-sonnet-4',
        precisionDecimals: 0,
        origin: 'natural',
      },
    ],
    excludedIntervals: [],
    observedRequestCount: 100,
    observedTotalTokens: 1_000_000,
  },
};

describe('v0.19 M5 Web UI: ChannelQuotaEstimateDrawer warm-paper responsive rendering', () => {
  it('renders combined estimate, window bars, model scenario pills, cache breakdown, and mutually exclusive notice without fake backtest intervals', () => {
    const html = renderToStaticMarkup(
      <ChannelQuotaEstimateDrawer
        open
        channelId={SAMPLE_ESTIMATE.channelId}
        channelName={SAMPLE_ESTIMATE.channelName}
        initialEstimate={SAMPLE_ESTIMATE}
        onClose={noop}
      />,
    );

    expect(html).toContain('OpenCode-Go-Primary');
    expect(html).toContain('历史估算');
    expect(html).toContain('周额度窗口');
    expect(html).toContain('当前先受限');
    expect(html).toContain('1600 万');
    expect(html).toContain('1,600 次');
    expect(html).toContain('75.0%');
    expect(html).toContain('960 万');
    expect(html).toContain('320 万');
    expect(html).toContain('claude-sonnet-4');
    expect(html).toContain('不可相加');
    expect(html).toContain('不参与计费与切源');
    expect(html).toContain('motion-reduce:transition-none');
    expect(html).not.toContain('历史回测误差');
  });

  it('renders insufficient_samples state cleanly without substituting 0 for unknown', () => {
    const sparse: ChannelQuotaEstimateView = {
      ...SAMPLE_ESTIMATE,
      state: 'insufficient_samples',
      limitingWindow: null,
      windows: [
        {
          ...SAMPLE_ESTIMATE.windows[0]!,
          state: 'insufficient_samples',
          estimatedRemainingTokens: null,
          estimatedRemainingRequests: null,
          sampleBatches: 0,
          sampleRequests: 0,
          cumulativeDeltaPct: 0,
          confidence: 'none',
        },
      ],
      combined: {
        ...SAMPLE_ESTIMATE.combined,
        state: 'insufficient_samples',
        limitingWindow: null,
        estimatedRemainingTokens: null,
        estimatedRemainingRequests: null,
        projectedBreakdown: null,
      },
      modelScenarios: [],
    };
    const html = renderToStaticMarkup(
      <ChannelQuotaEstimateDrawer
        open
        channelId={sparse.channelId}
        channelName={sparse.channelName}
        initialEstimate={sparse}
        onClose={noop}
      />,
    );

    expect(html).toContain('样本不足');
    expect(html).toContain('未知');
    expect(html).toContain('剩余 80%');
  });
});
