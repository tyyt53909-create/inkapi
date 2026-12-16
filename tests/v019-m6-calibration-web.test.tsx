import { describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import {
  ChannelQuotaEstimateDrawer,
  type ChannelQuotaEstimateView,
} from '../web/src/components/ChannelQuotaEstimateDrawer';
import { ChannelCalibrationPanel } from '../web/src/components/ChannelCalibrationPanel';

const noop = () => {};

const DEMO_EST: ChannelQuotaEstimateView = {
  channelId: 'ch_m6_ui',
  channelName: 'Claude-Sub-Pool',
  poolKey: 'pool:claude_sub_1',
  keySharingMode: 'shared_account',
  sharedGroupKnown: true,
  aggregationNote: '',
  state: 'insufficient_samples',
  limitingWindow: null,
  lastSuccessAt: 1_700_000_000_000,
  generatedAt: 1_700_000_010_000,
  scenariosAreMutuallyExclusive: true,
  usedForBillingOrFailover: false,
  windows: [
    {
      windowType: 'weekly',
      state: 'insufficient_samples',
      rawUsedPct: 15,
      rawRemainingPct: 85,
      precisionDecimals: 0,
      resetsAt: 1_700_500_000_000,
      lastSuccessAt: 1_700_000_000_000,
      tokensPerPct: null,
      requestsPerPct: null,
      estimatedRemainingTokens: null,
      estimatedRemainingRequests: null,
      sampleBatches: 0,
      sampleRequests: 0,
      cumulativeDeltaPct: 0,
      confidence: 'none',
    },
  ],
  combined: {
    scenarioId: 'combined',
    label: '近期真实组合',
    kind: 'combined',
    model: null,
    state: 'insufficient_samples',
    limitingWindow: null,
    estimatedRemainingTokens: null,
    estimatedRemainingRequests: null,
    projectedBreakdown: null,
    sampleBatches: 0,
    sampleRequests: 0,
    cumulativeDeltaPct: 0,
    windowEstimates: [],
    backtestErrorPct: null,
    empiricalRangeTokens: null,
    etaExhaustAtMs: null,
    resetComparison: 'insufficient_history',
  },
  modelScenarios: [],
  evidence: {
    comparableIntervals: [],
    excludedIntervals: [],
    observedRequestCount: 0,
    observedTotalTokens: 0,
  },
};

describe('v0.19 M6 Web UI: Channel detail + controlled calibration preview/confirm/cancel', () => {
  it('renders controlled calibration preview, explicit confirmation button, and cancel button inside channel detail drawer', () => {
    const html = renderToStaticMarkup(
      <ChannelQuotaEstimateDrawer
        open
        channelId={DEMO_EST.channelId}
        channelName={DEMO_EST.channelName}
        initialEstimate={DEMO_EST}
        calibrationSlot={
          <ChannelCalibrationPanel
            channelId={DEMO_EST.channelId}
            defaultModel="claude-sonnet-4"
            initialPreview={{
              canRunHardCapped: true,
              reason: '',
              poolKey: 'pool:claude_sub_1',
              model: 'claude-sonnet-4',
              budgetUnit: 'tokens',
              budgetLimit: 1000,
              perRequestUpperBound: 320,
              maxRequests: 5,
              maxTokensPerRequest: 256,
              estimatedMaxSpend: 960,
              maxExecutableRequestsByBudget: 3,
              activePoolJobId: null,
            }}
            initialJob={{
              id: 'cal_demo_1',
              status: 'running',
              stopReason: '',
              budgetUnit: 'tokens',
              budgetLimit: 1000,
              budgetSpent: 320,
              remainingBudget: 680,
              completedRequests: 1,
              maxRequests: 5,
              operatorCostMicroCny: 10_000,
              totalTokens: 300,
            }}
          />
        }
        onClose={noop}
      />,
    );

    expect(html).toContain('受控手动校准');
    expect(html).toContain('不扣用户资产');
    expect(html).toContain('明确确认并启动校准');
    expect(html).toContain('取消校准');
    expect(html).toContain('预计最多发起 3 次');
    expect(html).toContain('cal_demo_1');
  });
});
