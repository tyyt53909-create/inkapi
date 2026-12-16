import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import {
  ApiError,
  api,
  formatApiError,
  formatTimeShort,
  formatTokens,
  type AuthSessionUser,
  type CreditsSettings,
  type FeatureFlagsSettings,
  type KeyQuotaReport,
} from '../web/src/api';
import { ChannelModal } from '../web/src/components/ChannelModal';
import { LoginView } from '../web/src/components/LoginView';
import { MerchantWorkspace } from '../web/src/components/MerchantWorkspace';
import { OnboardingGuide } from '../web/src/components/OnboardingGuide';
import { SettingsModal } from '../web/src/components/SettingsModal';
import { UserWorkspace } from '../web/src/components/UserWorkspace';
import { useIsMobile } from '../web/src/hooks/useIsMobile';
import { AccountsPage } from '../web/src/pages/AccountsPage';
import { KeysPage } from '../web/src/pages/KeysPage';
import { OverviewPage } from '../web/src/pages/OverviewPage';
import { QuotaLookupPage } from '../web/src/pages/QuotaLookupPage';
import { VerificationPage } from '../web/src/pages/VerificationPage';
import {
  formatCreditsParts,
  reconcileTodayAndTotalCostCny,
} from '../web/src/utils/format';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(__dirname, '../web/src');

const CREDITS: CreditsSettings = {
  unitName: '积分',
  perCny: 100,
};

const ALL_FLAGS_OFF: FeatureFlagsSettings = {
  merchantSelfService: false,
  multiHopResale: false,
  fraudArbitration3x: false,
  publicMarket: false,
};

const SAMPLE_BUYER: AuthSessionUser = {
  id: 'usr_alice',
  username: 'alice',
  displayName: 'Alice',
  role: 'user',
  status: 'active',
  walletMemberId: 'mem_alice',
  merchantIds: [],
};

const noop = () => {};
const asyncNoop = async () => {};

function collectSourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))
    ) {
      out.push(full);
    }
  }
  return out;
}

function buildSampleQuotaReport(overrides?: {
  memberName?: string;
  isSharedWallet?: boolean;
}): KeyQuotaReport {
  return {
    key: {
      id: 'key_alice_1',
      name: 'macbook-claude-code',
      keyPrefix: 'fs-sk-abcd...',
      enabled: true,
      memberId: 'mem_alice',
      priceMultiplier: 1,
      expiresAt: null,
      exposeUpstreamQuota: false,
      createdAt: 1730000000000,
      lastUsedAt: 1730000500000,
    },
    member: {
      id: 'mem_alice',
      name: overrides?.memberName ?? 'Alice',
      enabled: true,
      isSharedWallet: overrides?.isSharedWallet ?? false,
      dailyCostLimitCny: null,
      totalCostLimitCny: 20,
      enforceDailyCostLimit: false,
      enforceTotalCostLimit: true,
      usedCostCny: 0.000093,
      earnedCny: 0,
      spendableCny: 19.999907,
      usedTokens: 120,
      usedRequests: 1,
      todayTokens: 120,
      todayRequests: 1,
      todayCostCny: 0.0001,
      allowedGroups: [],
      allowedModels: [],
    },
    usage: {
      todayTokens: 120,
      todayRequests: 1,
      todayCostCny: 0.0001,
      totalTokens: 120,
      totalRequests: 1,
      totalCostCny: 0.000093,
    },
    limits: {
      dailyTokenLimit: null,
      enforceDailyTokenLimit: false,
      dailyCostLimitCny: null,
      enforceDailyCostLimit: false,
      totalCostLimitCny: null,
      enforceTotalCostLimit: false,
      remainingDailyCostCny: null,
      remainingTotalCostCny: null,
      memberDailyCostLimitCny: null,
      memberTotalCostLimitCny: 20,
      memberRemainingDailyCostCny: null,
      memberRemainingTotalCostCny: 19.999907,
      expiresAt: null,
      allowedGroups: [],
      effectiveGroups: [],
      exposedModels: ['deepseek-v4.1-flash'],
    },
    billingMode: 'member_total',
    effectiveUsd: {
      hardLimitUsd: 2.78,
      usedUsd: 0.000013,
      remainingUsd: 2.779987,
      unlimited: false,
      usdToCnyRate: 7.2,
    },
    upstreamPool: {
      exposed: false,
      summary: null,
      channels: [],
    },
    generatedAt: 1730000600000,
  };
}

describe('Phase 5B: Frontend Modularization, Friends-Alpha UX Fixes & SSR Smoke', () => {
  it('1. enforces <= 1,500 lines on every .ts and .tsx file in web/src/ and preserves api barrel exports', () => {
    const files = collectSourceFiles(WEB_SRC_DIR);
    expect(files.length).toBeGreaterThan(25);

    const violations: Array<{ file: string; lines: number }> = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const lineCount = content.split('\n').length;
      if (lineCount > 1500) {
        violations.push({
          file: path.relative(WEB_SRC_DIR, file),
          lines: lineCount,
        });
      }
    }
    expect(violations).toEqual([]);

    expect(typeof api.getAuthMe).toBe('function');
    expect(typeof api.getPublicAuthStatus).toBe('function');
    expect(typeof api.getMe).toBe('function');
    expect(typeof ApiError).toBe('function');
    expect(typeof formatApiError).toBe('function');
    expect(typeof formatTimeShort).toBe('function');
    expect(typeof formatTokens).toBe('function');
  });

  it('2. LoginView & QuotaLookupPage follow QA-016 copy, credits unit, and personal vs shared wallet labels', () => {
    const loginHtml = renderToStaticMarkup(
      <LoginView
        auth={{
          passwordConfigured: true,
          isLoopback: false,
          registrationMode: 'closed',
        }}
      />,
    );
    expect(loginHtml).toContain('登录');
    expect(loginHtml).toContain('输入用户名');
    expect(loginHtml).not.toContain('进入控制台');
    expect(loginHtml).not.toContain('留空则使用管理员密码登录');

    const defaultQuotaHtml = renderToStaticMarkup(<QuotaLookupPage />);
    expect(defaultQuotaHtml).toContain('返回工作台');
    expect(defaultQuotaHtml).not.toContain('返回管理台');

    const personalQuotaHtml = renderToStaticMarkup(
      <QuotaLookupPage
        initialCredits={CREDITS}
        initialReport={buildSampleQuotaReport({
          memberName: 'Alice',
          isSharedWallet: false,
        })}
      />,
    );
    expect(personalQuotaHtml).toContain('返回工作台');
    expect(personalQuotaHtml).not.toContain('返回管理台');
    expect(personalQuotaHtml).toContain('个人积分钱包 · Alice');
    expect(personalQuotaHtml).not.toContain('团队共享钱包');
    expect(personalQuotaHtml).toContain('积分');
    expect(personalQuotaHtml).toContain('0.0093 积分');

    const sharedQuotaHtml = renderToStaticMarkup(
      <QuotaLookupPage
        initialCredits={CREDITS}
        initialReport={buildSampleQuotaReport({
          memberName: '研发共享组',
          isSharedWallet: true,
        })}
      />,
    );
    expect(sharedQuotaHtml).toContain('团队共享钱包 · 研发共享组');
  });

  it('3. UserWorkspace & OnboardingGuide satisfy QA-007, QA-015, and QA-017 in Friends-Alpha vs Marketplace modes', () => {
    // QA-015: reconcileTodayAndTotalCostCny prevents today > total precision mismatch
    const reconciledToday = reconcileTodayAndTotalCostCny(0.0001, 0.000093);
    expect(reconciledToday).toBe(0.000093);
    const todayFormatted = formatCreditsParts(reconciledToday, CREDITS).primary;
    const totalFormatted = formatCreditsParts(0.000093, CREDITS).primary;
    expect(todayFormatted).toBe('0.0093 积分');
    expect(totalFormatted).toBe('0.0093 积分');

    // QA-017: OnboardingGuide pre-fills newly minted plaintext key into one-command setup snippet
    const guideHtml = renderToStaticMarkup(
      <OnboardingGuide
        publicModelId="deepseek-v4.1-flash"
        recentPlaintextKey="fs-sk-session-minted-123"
        onToast={noop}
      />,
    );
    expect(guideHtml).toContain('fs-sk-session-minted-123');
    expect(guideHtml).not.toContain('fs-sk-your-key');

    // QA-007 & QA-017: Friends-Alpha defaults (all flags false, merchantOnboarding = closed)
    const alphaWorkspaceHtml = renderToStaticMarkup(
      <UserWorkspace
        user={SAMPLE_BUYER}
        credits={CREDITS}
        featureFlags={ALL_FLAGS_OFF}
        merchantOnboarding="closed"
        onLogout={asyncNoop}
        onPasswordChanged={noop}
        onToast={noop}
      />,
    );
    expect(alphaWorkspaceHtml).toContain('兑换充值码');
    expect(alphaWorkspaceHtml).not.toContain('成为算力供给商家');
    expect(alphaWorkspaceHtml).not.toContain('商家工作台');
    expect(alphaWorkspaceHtml).not.toContain('兑换渠道邀请码');

    // Marketplace enabled: merchantSelfService = true shows onboarding / merchant portal entry
    const marketplaceOnboardingHtml = renderToStaticMarkup(
      <UserWorkspace
        user={SAMPLE_BUYER}
        credits={CREDITS}
        featureFlags={{ ...ALL_FLAGS_OFF, merchantSelfService: true }}
        merchantOnboarding="approval"
        onOpenMerchantWorkspace={noop}
        onLogout={asyncNoop}
        onPasswordChanged={noop}
        onToast={noop}
      />,
    );
    expect(marketplaceOnboardingHtml).toContain('成为算力供给商家');

    const merchantOwnerHtml = renderToStaticMarkup(
      <UserWorkspace
        user={{ ...SAMPLE_BUYER, merchantIds: ['mch_alice'] }}
        credits={CREDITS}
        featureFlags={{ ...ALL_FLAGS_OFF, merchantSelfService: true }}
        merchantOnboarding="open"
        onOpenMerchantWorkspace={noop}
        onLogout={asyncNoop}
        onPasswordChanged={noop}
        onToast={noop}
      />,
    );
    expect(merchantOwnerHtml).toContain('商家工作台');
  });

  it('4. MerchantWorkspace and operator pages gate resale & public market UI cleanly behind featureFlags', () => {
    const merchantUser: AuthSessionUser = {
      ...SAMPLE_BUYER,
      merchantIds: ['mch_alice'],
    };

    const mchNoResaleHtml = renderToStaticMarkup(
      <MerchantWorkspace
        user={merchantUser}
        credits={CREDITS}
        featureFlags={{ ...ALL_FLAGS_OFF, merchantSelfService: true }}
        onSwitchToBuyerWorkspace={noop}
        onLogout={asyncNoop}
        onToast={noop}
      />,
    );
    expect(mchNoResaleHtml).not.toContain('转卖市场');

    const mchWithResaleHtml = renderToStaticMarkup(
      <MerchantWorkspace
        user={merchantUser}
        credits={CREDITS}
        featureFlags={{
          ...ALL_FLAGS_OFF,
          merchantSelfService: true,
          multiHopResale: true,
        }}
        onSwitchToBuyerWorkspace={noop}
        onLogout={asyncNoop}
        onToast={noop}
      />,
    );
    expect(mchWithResaleHtml).toContain('转卖市场');

    const verifAlphaHtml = renderToStaticMarkup(
      <VerificationPage
        channels={[]}
        credits={CREDITS}
        featureFlags={ALL_FLAGS_OFF}
        onToast={noop}
      />,
    );
    expect(verifAlphaHtml).not.toContain('市场信誉公示');

    const verifMarketHtml = renderToStaticMarkup(
      <VerificationPage
        channels={[]}
        credits={CREDITS}
        featureFlags={{ ...ALL_FLAGS_OFF, publicMarket: true }}
        onToast={noop}
      />,
    );
    expect(verifMarketHtml).toContain('市场信誉公示');

    const accountsAlphaHtml = renderToStaticMarkup(
      <AccountsPage
        members={[]}
        credits={CREDITS}
        featureFlags={ALL_FLAGS_OFF}
        initialSubTab="merchants"
        onReloadMembers={noop}
        onMerchantsChanged={noop}
        onToast={noop}
      />,
    );
    expect(accountsAlphaHtml).not.toContain('商家排行榜');

    const accountsMarketHtml = renderToStaticMarkup(
      <AccountsPage
        members={[]}
        credits={CREDITS}
        featureFlags={{ ...ALL_FLAGS_OFF, publicMarket: true }}
        initialSubTab="merchants"
        onReloadMembers={noop}
        onMerchantsChanged={noop}
        onToast={noop}
      />,
    );
    expect(accountsMarketHtml).toContain('商家排行榜');

    // Refactored operator views also render cleanly in SSR without window errors
    const overviewHtml = renderToStaticMarkup(
      <OverviewPage
        stats={null}
        hasKeys={false}
        loading={false}
        refreshing={false}
        autoRefresh={false}
        onToggleAutoRefresh={noop}
        onRefresh={noop}
        onOpenPlayground={noop}
        onNavigate={noop}
        onToast={noop}
      />,
    );
    expect(overviewHtml).toContain('总览');

    const keysHtml = renderToStaticMarkup(
      <KeysPage
        keys={[]}
        members={[]}
        availableGroups={[]}
        publicModelId="deepseek-v4.1-flash"
        globalKeyDailyCostCny={null}
        exposeUpstreamPoolByDefault={true}
        exposedModels={[]}
        loading={false}
        onReload={noop}
        onToast={noop}
      />,
    );
    expect(keysHtml).toContain('子 Key 与接入');

    const channelModalAlphaHtml = renderToStaticMarkup(
      <ChannelModal
        open={true}
        presets={[]}
        editing={null}
        featureFlags={ALL_FLAGS_OFF}
        onClose={noop}
        onSaved={noop}
        onToast={noop}
      />,
    );
    expect(channelModalAlphaHtml).toContain('新增上游渠道');
    expect(channelModalAlphaHtml).not.toContain('允许下游商家继续包装转卖');

    const settingsModalHtml = renderToStaticMarkup(
      <SettingsModal
        open={true}
        auth={{
          authenticated: true,
          passwordConfigured: true,
          passwordSource: 'db',
          isLoopback: true,
          registrationMode: 'closed',
          merchantOnboarding: 'closed',
          featureFlags: ALL_FLAGS_OFF,
          user: { ...SAMPLE_BUYER, role: 'operator' },
        }}
        onClose={noop}
        onUpdated={noop}
        onAuthChanged={noop}
        onToast={noop}
      />,
    );
    expect(settingsModalHtml).toContain('网关设置');

    function MobileProbe() {
      const mobile = useIsMobile(768);
      return <span>{mobile ? 'mobile' : 'desktop'}</span>;
    }
    expect(renderToStaticMarkup(<MobileProbe />)).toBe('<span>desktop</span>');
  });
});
