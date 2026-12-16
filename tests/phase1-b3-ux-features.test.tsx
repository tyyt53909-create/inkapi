import { describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import {
  api,
  normalizeKeyConnectivityTestResult,
  normalizePublicFaqResponse,
  normalizePublicStatusResponse,
  type CreditsSettings,
  type DesensitizedUserLogView,
  type PublicStatusResponse,
} from '../web/src/api';
import { FaqGuideDrawer } from '../web/src/components/FaqGuideDrawer';
import { KeyConnectivityTestButton } from '../web/src/components/KeyConnectivityTestButton';
import { KeyPresetSelector } from '../web/src/components/KeyPresetSelector';
import { OnboardingGuide } from '../web/src/components/OnboardingGuide';
import { LogBillingDetailDrawer } from '../web/src/components/user-workspace/LogBillingDetailDrawer';
import { QuickstartChecklistCard } from '../web/src/components/user-workspace/QuickstartChecklistCard';
import { SavingsTransparencyCard } from '../web/src/components/user-workspace/SavingsTransparencyCard';
import {
  DEFAULT_ERROR_MAPPINGS,
  DEFAULT_FAQ_ITEMS,
  KEY_GUARDRAIL_PRESETS,
  matchErrorGuideFromSummary,
} from '../web/src/content/phase1-ux-presets';
import { StatusPage } from '../web/src/pages/StatusPage';

const CREDITS: CreditsSettings = {
  unitName: '积分',
  perCny: 100,
};

const noop = () => {};

describe('Phase 1 B3: 3-Min Onboarding, Transparency UX & Public /status Page', () => {
  it('1. exports Phase 1 API methods and all 18 error mappings + 3 key guardrail presets', () => {
    expect(typeof api.getPublicStatus).toBe('function');
    expect(typeof api.getPublicFaq).toBe('function');
    expect(typeof api.testUserKey).toBe('function');
    expect(typeof api.testOperatorKey).toBe('function');

    expect(DEFAULT_ERROR_MAPPINGS.length).toBe(18);
    expect(DEFAULT_FAQ_ITEMS.length).toBe(11);
    expect(KEY_GUARDRAIL_PRESETS.length).toBe(3);

    const matched = matchErrorGuideFromSummary(
      'Daily cost budget limit reached for this API key',
      429,
    );
    expect(matched?.code).toBe('err_key_daily_limit_reached');
    expect(matched?.title).toContain('防跑飞');
  });

  it('2. renders public StatusPage with model availability bars, TTFT tiers, and ModelDial badge', () => {
    const sampleStatus: PublicStatusResponse = {
      generatedAt: 1730000600000,
      cacheTtlSec: 60,
      overallStatus: 'healthy',
      summary: '全站线路平稳运行',
      models: [
        {
          modelId: 'deepseek-v4.1-flash',
          availability24hPct: 99.85,
          ttftTier: 'fast',
          ttftP50Ms: 420,
          ttftP95Ms: 980,
          verificationBadge: 'verified',
          lastVerifiedAt: 1730000000000,
        },
        {
          modelId: 'claude-sonnet-4-6',
          availability24hPct: 96.4,
          ttftTier: 'crowded',
          ttftP50Ms: 1850,
          ttftP95Ms: 3900,
          verificationBadge: 'close',
          lastVerifiedAt: null,
        },
      ],
      announcements: [
        {
          id: 'ann_1',
          title: '夜间谷时 5 折持续生效',
          message: '每天 00:30–08:30 自动半价。',
          level: 'info',
          publishedAt: 1730000000000,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <StatusPage initialStatus={sampleStatus} />,
    );
    expect(html).toContain('实时服务状态');
    expect(html).toContain('deepseek-v4.1-flash');
    expect(html).toContain('99.85%');
    expect(html).toContain('420 ms');
    expect(html).toContain('指纹验真通过');
    expect(html).toContain('版本相近待复核');
    expect(html).toContain('夜间谷时 5 折持续生效');
  });

  it('3. renders FaqGuideDrawer, QuickstartChecklistCard, SavingsTransparencyCard, and LogBillingDetailDrawer', () => {
    const faqHtml = renderToStaticMarkup(
      <FaqGuideDrawer open={true} onClose={noop} onToast={noop} />,
    );
    expect(faqHtml).toContain('接入文档');
    expect(faqHtml).toContain('18 条高频人话报错排障指南');
    expect(faqHtml).toContain('Base URL 到底要不要加 /v1');

    const checklistHtml = renderToStaticMarkup(
      <QuickstartChecklistCard
        wallet={{
          id: 'w1',
          name: 'Alice',
          totalCostLimitCny: 20,
          usedCostCny: 0,
          earnedCny: 0,
          spendableCny: 20,
        }}
        keys={[]}
        onOpenRedeemModal={noop}
        onOpenCreateKeyModal={noop}
        onNavigateTab={noop}
      />,
    );
    expect(checklistHtml).toContain('3 分钟起飞清单');
    expect(checklistHtml).toContain('已完成 1 / 3');

    const savingsHtml = renderToStaticMarkup(
      <SavingsTransparencyCard
        effectiveCredits={CREDITS}
        statsOverride={{
          days: 30,
          credits: CREDITS,
          totals: {
            requests: 42,
            successRequests: 42,
            errorRequests: 0,
            successRate: 1,
            inputTokens: 2_000_000,
            cacheReadTokens: 1_500_000,
            outputTokens: 120_000,
            totalTokens: 2_120_000,
            spentCny: 1.2,
            spentCredits: 120,
          },
          daily: [],
          byModel: [],
          byKey: [],
          savings: {
            cacheSavedCny: 1.47,
            cacheReadTokens: 1_500_000,
            bpeSavedTokens: 18_500,
            bpeSavedCny: 0.15,
            bpeClampedCount: 3,
            offPeakSavedCny: 0.42,
          },
        }}
      />,
    );
    expect(savingsHtml).toContain('缓存省钱实绩');
    expect(savingsHtml).toContain('147 积分');
    expect(savingsHtml).toContain('BPE 实测防虚报盾牌');
    expect(savingsHtml).toContain('3 笔校准');

    const failedLog: DesensitizedUserLogView = {
      id: 'req_test_429',
      createdAt: 1730000600000,
      apiKeyId: 'key_1',
      apiKeyName: 'ClaudeCode-日常',
      sourceType: 'official_payg',
      clientProtocol: 'anthropic',
      requestModel: 'claude-sonnet-4-6',
      resolvedModel: 'deepseek-v4.1-flash',
      stream: true,
      statusCode: 429,
      outcome: 'error',
      attempts: 1,
      stickyHit: false,
      ttftMs: null,
      durationMs: 120,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costCny: 0,
      errorSummary: 'Daily cost budget limit reached for this API key',
    };

    const receiptHtml = renderToStaticMarkup(
      <LogBillingDetailDrawer
        log={failedLog}
        effectiveCredits={CREDITS}
        alreadyReported={false}
        onClose={noop}
      />,
    );
    expect(receiptHtml).toContain('单笔计费透视');
    expect(receiptHtml).toContain('deepseek-v4.1-flash');
    expect(receiptHtml).toContain('防跑飞保护生效');
    expect(receiptHtml).toContain('绝不落盘你的对话原文');
  });

  it('4. renders KeyPresetSelector, KeyConnectivityTestButton, and upgraded OnboardingGuide with Windows OS switch & Cherry Studio', () => {
    const presetHtml = renderToStaticMarkup(
      <KeyPresetSelector
        selectedPresetId="preset_claude_code_daily"
        unitName="积分"
        onSelectPreset={noop}
      />,
    );
    expect(presetHtml).toContain('Claude Code 日常编码防跑飞');
    expect(presetHtml).toContain('轻量日常对话');
    expect(presetHtml).toContain('自动化脚本 / 团队并发');

    const testBtnHtml = renderToStaticMarkup(
      <KeyConnectivityTestButton
        keyId="key_1"
        keyName="My Key"
        mode="user"
        onToast={noop}
      />,
    );
    expect(testBtnHtml).toContain('测试连通性');

    const guideHtml = renderToStaticMarkup(
      <OnboardingGuide
        publicModelId="deepseek-v4.1-flash"
        recentPlaintextKey="fs-sk-b3-test-key"
        onToast={noop}
      />,
    );
    expect(guideHtml).toContain('macOS / Linux');
    expect(guideHtml).toContain('Windows (PowerShell)');
    expect(guideHtml).toContain('Cherry Studio');
    expect(guideHtml).toContain('fs-sk-b3-test-key');
    expect(guideHtml).not.toContain('fs-sk-your-key');
  });

  it('5. normalizes 2A backend payloads for /api/public/status, /api/public/faq, and /keys/:id/test', () => {
    const normalizedStatus = normalizePublicStatusResponse({
      generatedAt: 1730000900000,
      cacheTtlSec: 20,
      overallStatus: 'degraded',
      summary: {
        availability24hPct: 98.75,
        sampleCount24h: 420,
        publicModelCount: 2,
        healthyModelCount: 1,
      },
      models: [
        {
          modelId: 'deepseek-v4.1-flash',
          status: 'operational',
          availability24hPct: 99.5,
          sampleCount24h: 320,
          ttftTier: 'congested',
          ttftP50Ms: 3800,
          ttftP95Ms: 8200,
          verificationBadge: {
            status: 'suspect',
            lastCheckedAt: 1730000800000,
          },
        },
        {
          modelId: 'claude-sonnet-4-6',
          status: 'outage',
          availability24hPct: null,
          sampleCount24h: 0,
          ttftTier: 'unknown',
          ttftP50Ms: null,
          ttftP95Ms: null,
          verificationBadge: {
            status: 'verified',
            lastCheckedAt: 1730000850000,
          },
        },
      ],
      announcements: [
        {
          id: 'ann_2a',
          level: 'warn',
          title: '上游维护',
          body: '预计 10 分钟内恢复。',
          updatedAt: 1730000880000,
        },
      ],
    });
    expect(normalizedStatus.summary).toContain('公开模型 1/2 在线');
    expect(normalizedStatus.summary).toContain('98.75%');
    expect(normalizedStatus.models[0]?.ttftTier).toBe('crowded');
    expect(normalizedStatus.models[0]?.verificationBadge).toBe('close');
    expect(normalizedStatus.models[0]?.lastVerifiedAt).toBe(1730000800000);
    expect(normalizedStatus.models[0]?.requests24h).toBe(320);
    expect(normalizedStatus.models[1]?.ttftTier).toBe('maintenance');
    expect(normalizedStatus.models[1]?.availability24hPct).toBe(0);
    expect(normalizedStatus.models[1]?.verificationBadge).toBe('verified');
    expect(normalizedStatus.announcements[0]?.message).toBe('预计 10 分钟内恢复。');

    const normalizedFaq = normalizePublicFaqResponse({
      schemaVersion: '1.0.0',
      updatedAt: '2026-12-08',
      categories: ['快速上手'],
      faqItems: DEFAULT_FAQ_ITEMS.slice(0, 2),
      errorGuides: [
        {
          code: 'err_invalid_api_key',
          category: '鉴权',
          httpStatus: 401,
          title: '子 Key 无效',
          explanation: '请检查 fs-sk- 前缀。',
          actions: ['重新复制 Key'],
          nextActions: [{ label: '前往密钥页', actionType: 'navigate_tab', targetTab: 'keys' }],
        },
      ],
    });
    expect(normalizedFaq.errorMappings).toHaveLength(1);
    expect(normalizedFaq.errorMappings[0]?.id).toBe('err_invalid_api_key');
    expect(normalizedFaq.errorMappings[0]?.scenario).toBe('子 Key 无效');

    const normalizedKeyTest = normalizeKeyConnectivityTestResult({
      ok: true,
      mode: 'preflight',
      keyId: 'key_99',
      keyPrefix: 'fs-sk-1234',
      checkedAt: 1730000900000,
      latencyMs: 12,
      targetModel: 'deepseek-v4.1-flash',
      resolvedModel: 'deepseek-v4.1-flash',
      availableModelCount: 5,
      sampleModels: ['deepseek-v4.1-flash', 'gpt-4o'],
      eligibleChannelCount: 2,
      checks: {
        keyActive: { ok: true, code: 'ok', message: 'ok' },
        ipAllowlist: { ok: true, code: 'ok', message: 'ok' },
        quotaAndLimits: { ok: true, code: 'ok', message: 'ok' },
        modelRouting: { ok: true, code: 'ok', message: 'ok' },
      },
      ping: null,
      errorGuide: null,
    });
    expect(normalizedKeyTest.ok).toBe(true);
    expect(normalizedKeyTest.modelCount).toBe(5);
    expect(normalizedKeyTest.testedModel).toBe('deepseek-v4.1-flash');
    expect(normalizedKeyTest.models).toEqual(['deepseek-v4.1-flash', 'gpt-4o']);
    expect(normalizedKeyTest.latencyMs).toBe(12);
  });
});
