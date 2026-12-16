import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import type {
  CreditsSettings,
  KeyQuotaReport,
  MeUsageStatsResponse,
  PublicStatusResponse,
} from '../web/src/api';
import type { PaymentConfigResponse } from '../web/src/api/payments-api';
import type {
  OrgBillingOverview,
  OrgByokChannelView,
  OrgDetailResponse,
  OrgMemberView,
  OrgProjectView,
  OrgSummaryListItem,
} from '../web/src/api/orgs-api';
import type { MeSubscriptionsOverviewResponse } from '../web/src/api/subscriptions-api';
import { LanguageToggleButton } from '../web/src/components/LanguageToggleButton';
import { LoginView } from '../web/src/components/LoginView';
import { OrgWorkspaceTab } from '../web/src/components/orgs/OrgWorkspaceTab';
import { CashierModal } from '../web/src/components/payments/CashierModal';
import { SubscriptionPlansPanel } from '../web/src/components/subscriptions/SubscriptionPlansPanel';
import { MonthlySavingsReportCard } from '../web/src/components/user-workspace/MonthlySavingsReportCard';
import { buildRoutePath, parseRoute } from '../web/src/utils/router';
import {
  I18nProvider,
  LOCALE_STORAGE_KEY,
  applyLocale,
  en,
  getStoredLocale,
  initLocale,
  normalizeLocale,
  translate,
  zhCN,
  type Locale,
} from '../web/src/i18n';
import { PricingPage } from '../web/src/pages/PricingPage';
import { QuotaLookupPage } from '../web/src/pages/QuotaLookupPage';
import { StatusPage } from '../web/src/pages/StatusPage';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const WEB_SRC_DIR = path.join(ROOT_DIR, 'web', 'src');

const CREDITS: CreditsSettings = {
  unitName: '积分',
  perCny: 100,
};

const noop = () => {};

function collectLeafEntries(
  obj: Record<string, unknown>,
  prefix = '',
): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.push({ key: fullKey, value: v });
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafEntries(v as Record<string, unknown>, fullKey));
    }
  }
  return out;
}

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

const SAMPLE_STATUS: PublicStatusResponse = {
  generatedAt: 1730000600000,
  cacheTtlSec: 60,
  overallStatus: 'healthy',
  summary: '全站线路平稳运行',
  models: [
    {
      modelId: 'deepseek-v4.1-flash',
      availability24hPct: 99.9,
      ttftTier: 'fast',
      ttftP50Ms: 390,
      ttftP95Ms: 880,
      verificationBadge: 'verified',
      lastVerifiedAt: 1730000000000,
    },
  ],
  announcements: [],
  trustMetrics: {
    modelDialCatalogSize: 82,
    modelDialTestedModels: 12,
    modelDialVerifiedRatePct: 99.4,
    bpeProtectedRequests30d: 18,
    bpeSavedTokens30d: 245_000,
  },
};

const SAMPLE_QUOTA_REPORT: KeyQuotaReport = {
  key: {
    id: 'key_i18n_1',
    name: 'claude-code-laptop',
    keyPrefix: 'fs-sk-1234',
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
    name: 'Alice',
    enabled: true,
    isSharedWallet: false,
    dailyCostLimitCny: null,
    totalCostLimitCny: 20,
    enforceDailyCostLimit: false,
    enforceTotalCostLimit: true,
    usedCostCny: 1.25,
    earnedCny: 0,
    spendableCny: 18.75,
    usedTokens: 12000,
    usedRequests: 8,
    todayTokens: 3000,
    todayRequests: 2,
    todayCostCny: 0.25,
    allowedGroups: [],
    allowedModels: [],
  },
  usage: {
    todayTokens: 3000,
    todayRequests: 2,
    todayCostCny: 0.25,
    totalTokens: 12000,
    totalRequests: 8,
    totalCostCny: 1.25,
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
    memberRemainingTotalCostCny: 18.75,
    expiresAt: null,
    allowedGroups: [],
    effectiveGroups: [],
    exposedModels: ['claude-sonnet-4-6', 'deepseek-v4.1-flash'],
  },
  billingMode: 'member_total',
  effectiveUsd: {
    hardLimitUsd: 2.78,
    usedUsd: 0.17,
    remainingUsd: 2.61,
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

const SAMPLE_PAYMENT_CONFIG: PaymentConfigResponse = {
  credits: { unitName: '积分', perCny: 100 },
  providers: {
    epay: { enabled: true, methods: ['alipay', 'wechat'], expireMinutes: 30 },
    stripe: {
      enabled: true,
      publishableKey: 'pk_test_123',
      currency: 'USD',
      fxRateMicro: 7_200_000,
      expireMinutes: 30,
    },
  },
  newcomerEligible: true,
  tiers: [
    {
      id: 'topup_50',
      name: '标准按量包',
      badge: null,
      amountCny: 50,
      amountMicroCny: 50_000_000,
      baseCredits: 5000,
      bonusRate: 0,
      bonusCredits: 0,
      bonusMicroCny: 0,
      totalCredits: 5000,
      totalMicroCny: 50_000_000,
      limitPerUser: null,
      supportedProviders: ['epay', 'stripe'],
      eligibleForReferral: true,
      referralBaseCredits: 5000,
      highlightNote: 'Supports Alipay, WeChat Pay, and Stripe.',
    },
  ],
  plans: [
    {
      id: 'plan_coding_pro',
      name: 'Coding Pro 月卡',
      badge: '主力推荐',
      priceCny: 149,
      priceCredits: 14900,
      priceMicroCny: 149_000_000,
      durationDays: 30,
      supportedProviders: ['epay', 'stripe'],
    },
  ],
};

const SAMPLE_USAGE_STATS: MeUsageStatsResponse = {
  days: 30,
  credits: CREDITS,
  totals: {
    requests: 120,
    successRequests: 119,
    errorRequests: 1,
    successRate: 0.9917,
    inputTokens: 4_000_000,
    cacheReadTokens: 3_200_000,
    outputTokens: 280_000,
    totalTokens: 4_280_000,
    cacheHitRate: 0.8,
    spentCny: 2.4,
    spentCredits: 240,
  },
  daily: [
    {
      date: '2026-12-08',
      requests: 40,
      successRequests: 40,
      inputTokens: 1_200_000,
      cacheReadTokens: 960_000,
      outputTokens: 80_000,
      totalTokens: 1_280_000,
      spentCny: 0.8,
      avgTtftMs: 410,
    },
  ],
  byModel: [
    {
      model: 'claude-sonnet-4-6',
      requests: 100,
      totalTokens: 3_800_000,
      spentCny: 2.1,
    },
  ],
  byKey: [],
  savings: {
    cacheSavedCny: 3.14,
    cacheReadTokens: 3_200_000,
    bpeSavedTokens: 42_000,
    bpeSavedCny: 0.32,
    bpeClampedCount: 5,
    offPeakSavedCny: 0.65,
  },
};

const SAMPLE_SUB_OVERVIEW: MeSubscriptionsOverviewResponse = {
  credits: { unitName: '积分', perCny: 100 },
  wallet: {
    spendableCredits: 12500,
    spendableMicroCny: 125_000_000,
    validityNote: '永不过期',
  },
  offPeak: {
    isOffPeak: false,
    beijingTimeLabel: '14:30',
    windowStart: '00:30',
    windowEnd: '08:30',
    remainingOffPeakMinutes: 0,
    minutesUntilNextOffPeak: 600,
    nonStackingRule: 'No double-stacking inside plan quota.',
  },
  activeSubscription: null,
  plans: [
    {
      code: 'plan_coding_pro',
      name: 'Coding Pro',
      badge: 'Recommended',
      priceCny: 149,
      priceCredits: 14900,
      priceMicroCny: 149_000_000,
      durationDays: 30,
      window5hCredits: 1200,
      window5hMicroCny: 12_000_000,
      dailyLimitCredits: 2500,
      dailyLimitMicroCny: 25_000_000,
      monthlyLimitCredits: 32000,
      monthlyLimitMicroCny: 320_000_000,
      maxConcurrency: 6,
      rpmLimit: 60,
      valueLeverage: '~2.15× pool leverage',
      targetUsers: 'Full-time Coding Agent workflows',
    },
  ],
  topupTiers: [
    {
      id: 'topup_100',
      name: 'Popular PAYG Pack',
      badge: 'Popular',
      amountCny: 100,
      totalCredits: 10000,
      bonusCredits: 0,
      highlightNote: 'Never expires.',
    },
  ],
};

function renderWithLocale(locale: Locale, element: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nProvider initialLocale={locale}>{element}</I18nProvider>,
  );
}

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;

afterEach(() => {
  if (originalWindow === undefined) {
    // @ts-expect-error restore test global
    delete globalThis.window;
  } else {
    globalThis.window = originalWindow;
  }
  if (originalDocument === undefined) {
    // @ts-expect-error restore test global
    delete globalThis.document;
  } else {
    globalThis.document = originalDocument;
  }
});

describe('Phase 2B L2: Full-Site Bilingual i18n, Site Storage Sync & Audit R3 Docs', () => {
  it('1. guarantees 100% key parity between zh-CN and en dictionaries with 0 empty strings and all 9 glossary namespaces', () => {
    const zhEntries = collectLeafEntries(zhCN as unknown as Record<string, unknown>);
    const enEntries = collectLeafEntries(en as unknown as Record<string, unknown>);

    const zhKeys = zhEntries.map((e) => e.key).sort();
    const enKeys = enEntries.map((e) => e.key).sort();

    expect(zhKeys.length).toBeGreaterThan(150);
    expect(enKeys).toEqual(zhKeys);

    const emptyZh = zhEntries.filter((e) => e.value.trim().length === 0);
    const emptyEn = enEntries.filter((e) => e.value.trim().length === 0);
    expect(emptyZh).toEqual([]);
    expect(emptyEn).toEqual([]);

    const requiredNamespaces = [
      'nav',
      'cashier',
      'pricing',
      'status',
      'plansWidget',
      'oauth',
      'savingsReport',
      'orgTeam',
      'common',
    ] as const;

    for (const ns of requiredNamespaces) {
      expect(zhCN).toHaveProperty(ns);
      expect(en).toHaveProperty(ns);
    }

    // Spot-check commercial glossary terminology & {var} interpolation
    expect(translate('en', 'nav.userWorkspaceTitle')).toBe('Personal Workspace');
    expect(translate('en', 'cashier.modalTitle')).toBe('Cashier & Top-Up');
    expect(translate('en', 'pricing.anchorPill')).toBe(
      '100 Credits = ¥1 · Zero Hidden Multipliers',
    );
    expect(translate('en', 'status.title')).toBe('Live Service Status');
    expect(translate('en', 'plansWidget.resetsIn', { time: '2h 15m' })).toBe(
      'Resets in 2h 15m',
    );
    expect(translate('en', 'oauth.securityPolicyBadge')).toBe(
      'Anchored by Provider Subject ID · Auto Email-Merge Disabled',
    );
    expect(translate('en', 'orgTeam.guardrailFormula')).toBe(
      'Virtual Key ∧ Member ∧ Org',
    );
    expect(translate('en', 'orgTeam.byokLabel')).toBe('Bring Your Own Key (BYOK)');
  });

  it('2. shares flash-studio-lang storage key with site/ and syncs <html lang> on boot and toggle', () => {
    const siteAppSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'site', 'app.js'),
      'utf8',
    );
    const siteThemeInitSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'site', 'theme-init.js'),
      'utf8',
    );
    const webThemeInitSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'web', 'public', 'assets', 'theme-init.js'),
      'utf8',
    );

    expect(LOCALE_STORAGE_KEY).toBe('flash-studio-lang');
    expect(siteAppSrc).toContain('var LANG_KEY = "flash-studio-lang"');
    expect(siteThemeInitSrc).toContain('var LANG_KEY = "flash-studio-lang"');
    expect(webThemeInitSrc).toContain("localStorage.getItem('flash-studio-lang')");

    // Mock browser storage + documentElement simulating arriving from EN marketing site
    const store = new Map<string, string>([['flash-studio-lang', 'en']]);
    const attrs = new Map<string, string>([['lang', 'zh-CN']]);
    const dataset: Record<string, string> = {};
    const dispatched: Array<{ type: string; detail: unknown }> = [];

    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    };

    const mockRoot = {
      dataset,
      style: { colorScheme: 'light' },
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
    };

    // @ts-expect-error minimal DOM mock for node test env
    globalThis.window = {
      localStorage: mockStorage,
      dispatchEvent: (ev: { type: string; detail?: unknown }) => {
        dispatched.push({ type: ev.type, detail: ev.detail });
        return true;
      },
      addEventListener: noop,
      removeEventListener: noop,
    };
    // @ts-expect-error minimal DOM mock for node test env
    globalThis.document = { documentElement: mockRoot };

    // 2a. First-paint external script theme-init.js picks up 'en' from site/
    const runInitScript = new Function(
      'window',
      'document',
      'localStorage',
      webThemeInitSrc,
    );
    runInitScript(globalThis.window, globalThis.document, mockStorage);
    expect(attrs.get('lang')).toBe('en');
    expect(dataset.lang).toBe('en');

    // 2b. Console runtime reads the same key and initializes to 'en'
    expect(getStoredLocale()).toBe('en');
    expect(initLocale()).toBe('en');
    expect(attrs.get('lang')).toBe('en');

    // 2c. Switching to zh-CN persists back to flash-studio-lang and updates <html lang>
    applyLocale('zh-CN');
    expect(store.get('flash-studio-lang')).toBe('zh-CN');
    expect(attrs.get('lang')).toBe('zh-CN');
    expect(attrs.get('data-lang')).toBe('zh');
    expect(dispatched.length).toBeGreaterThanOrEqual(1);

    // 2d. Normalization handles both site ('zh') and console ('zh-CN' / 'en-US')
    expect(normalizeLocale('en')).toBe('en');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('zh')).toBe('zh-CN');
    expect(normalizeLocale('zh-CN')).toBe('zh-CN');
  });

  it('3. SSR smoke renders 7 key views cleanly in both zh-CN and en without runtime errors', () => {
    // 1. LoginView + LanguageToggleButton
    const loginZh = renderWithLocale(
      'zh-CN',
      <LoginView
        auth={{
          passwordConfigured: true,
          isLoopback: false,
          registrationMode: 'invite',
        }}
      />,
    );
    const loginEn = renderWithLocale(
      'en',
      <LoginView
        auth={{
          passwordConfigured: true,
          isLoopback: false,
          registrationMode: 'invite',
        }}
      />,
    );
    expect(loginZh).toContain('登录');
    expect(loginZh).toContain('凭邀请码注册');
    expect(loginEn).toContain('Sign In');
    expect(loginEn).toContain('Invite Sign-Up');
    expect(loginEn).toContain('Forgot password? Recover via email');

    const toggleHtml = renderWithLocale('en', <LanguageToggleButton size="full" />);
    expect(toggleHtml).toContain('中');
    expect(toggleHtml).toContain('EN');

    // 2. PricingPage
    const pricingZh = renderWithLocale('zh-CN', <PricingPage />);
    const pricingEn = renderWithLocale('en', <PricingPage />);
    expect(pricingZh).toContain('Coding Agent 日耗省钱估算器');
    expect(pricingEn).toContain('Clear numbers. Dual-track billing built for real coding workloads.');
    expect(pricingEn).toContain('Workload Cost Estimator');
    expect(pricingEn).toContain('Coding Monthly Plans (5h Sliding Window)');
    expect(pricingEn).toContain('Permanent PAYG Top-Up Packs');

    // 3. StatusPage
    const statusZh = renderWithLocale(
      'zh-CN',
      <StatusPage initialStatus={SAMPLE_STATUS} />,
    );
    const statusEn = renderWithLocale(
      'en',
      <StatusPage initialStatus={SAMPLE_STATUS} />,
    );
    expect(statusZh).toContain('实时服务状态');
    expect(statusZh).toContain('指纹验真通过');
    expect(statusEn).toContain('Live Service Status');
    expect(statusEn).toContain('All Systems Operational');
    expect(statusEn).toContain('Fingerprint Verified');
    expect(statusEn).toContain('ModelDial 82-Model Baseline');

    // 4. QuotaLookupPage
    const quotaZh = renderWithLocale(
      'zh-CN',
      <QuotaLookupPage
        initialCredits={CREDITS}
        initialReport={SAMPLE_QUOTA_REPORT}
      />,
    );
    const quotaEn = renderWithLocale(
      'en',
      <QuotaLookupPage
        initialCredits={CREDITS}
        initialReport={SAMPLE_QUOTA_REPORT}
      />,
    );
    expect(quotaZh).toContain('返回工作台');
    expect(quotaZh).toContain('个人积分钱包 · Alice');
    expect(quotaEn).toContain('Passwordless Quota Check');
    expect(quotaEn).toContain('Back to Workspace');
    expect(quotaEn).toContain('Personal Credits Wallet · Alice');

    // 5. CashierModal
    const cashierZh = renderWithLocale(
      'zh-CN',
      <CashierModal
        open={true}
        onClose={noop}
        initialConfig={SAMPLE_PAYMENT_CONFIG}
      />,
    );
    const cashierEn = renderWithLocale(
      'en',
      <CashierModal
        open={true}
        onClose={noop}
        initialConfig={SAMPLE_PAYMENT_CONFIG}
      />,
    );
    expect(cashierZh).toContain('收银台与充值');
    expect(cashierEn).toContain('Cashier &amp; Top-Up');
    expect(cashierEn).toContain('Stripe (Cards / Apple Pay)');
    expect(cashierEn).toContain('Proceed to Checkout');

    // 6. MonthlySavingsReportCard
    const reportZh = renderWithLocale(
      'zh-CN',
      <MonthlySavingsReportCard
        stats={SAMPLE_USAGE_STATS}
        effectiveCredits={CREDITS}
        trustMetrics={SAMPLE_STATUS.trustMetrics}
        monthLabel="2026-12"
      />,
    );
    const reportEn = renderWithLocale(
      'en',
      <MonthlySavingsReportCard
        stats={SAMPLE_USAGE_STATS}
        effectiveCredits={CREDITS}
        trustMetrics={SAMPLE_STATUS.trustMetrics}
        monthLabel="Dec 2026"
      />,
    );
    expect(reportZh).toContain('2026-12 省钱成绩单');
    expect(reportEn).toContain('Dec 2026 Savings Report Card');
    expect(reportEn).toContain('50× Prefix Cache Savings');
    expect(reportEn).toContain('BPE Anti-Inflation Protected');
    expect(reportEn).toContain('Save Report Image');

    // 7. SubscriptionPlansPanel
    const plansZh = renderWithLocale(
      'zh-CN',
      <SubscriptionPlansPanel initialOverview={SAMPLE_SUB_OVERVIEW} />,
    );
    const plansEn = renderWithLocale(
      'en',
      <SubscriptionPlansPanel initialOverview={SAMPLE_SUB_OVERVIEW} />,
    );
    expect(plansZh).toContain('永久按量钱包与 Coding 周期月卡');
    expect(plansEn).toContain('Permanent PAYG Wallet &amp; Coding Monthly Plans');
    expect(plansEn).toContain('5h Rolling Quota');
    expect(plansEn).toContain('Subscribe with Plan');

    // 8. OrgWorkspaceTab bilingual SSR + /app/user/orgs route integration
    expect(parseRoute('/app/user/orgs')).toEqual({ area: 'user', tab: 'orgs' });
    expect(buildRoutePath({ area: 'user', tab: 'orgs' })).toBe('/app/user/orgs');

    const sampleOrg: OrgSummaryListItem['org'] = {
      id: 'org_i18n_1',
      name: 'Spark AI Studio',
      slug: 'spark-studio',
      ownerUserId: 'usr_owner',
      walletBalanceMicroCny: 250_000_000,
      usedMicroCny: 42_000_000,
      monthlyBudgetMicroCny: 500_000_000,
      byokStrategy: 'byok_first',
      alertThresholds: [80, 90],
      status: 'active',
      createdAt: 1730000000000,
      updatedAt: 1730000500000,
    };
    const sampleOrgs: OrgSummaryListItem[] = [
      {
        org: sampleOrg,
        role: 'owner',
        memberMonthlyBudgetMicroCny: 100_000_000,
        monthKey: '2026-12',
        orgMonthSpentMicroCny: 32_000_000,
        orgMonthByokSpentMicroCny: 10_000_000,
        memberMonthSpentMicroCny: 15_000_000,
        activeMemberCount: 3,
        byokChannelCount: 1,
      },
    ];
    const sampleDetail: OrgDetailResponse = {
      org: sampleOrg,
      membership: {
        orgId: sampleOrg.id,
        userId: 'usr_owner',
        role: 'owner',
        monthlyBudgetMicroCny: 100_000_000,
        status: 'active',
        invitedBy: null,
        createdAt: 1730000000000,
        updatedAt: 1730000500000,
      },
      monthKey: '2026-12',
      orgMonthSpentMicroCny: 32_000_000,
      orgMonthByokSpentMicroCny: 10_000_000,
      memberMonthSpentMicroCny: 15_000_000,
      memberMonthByokSpentMicroCny: 5_000_000,
    };
    const sampleMembers: OrgMemberView[] = [
      {
        ...sampleDetail.membership,
        username: 'alice',
        displayName: 'Alice',
        monthSpentMicroCny: 15_000_000,
        monthByokSpentMicroCny: 5_000_000,
        monthRequestCount: 42,
      },
    ];
    const sampleProjects: OrgProjectView[] = [
      {
        id: 'proj_1',
        orgId: sampleOrg.id,
        name: 'Agent Core',
        monthlyBudgetMicroCny: 200_000_000,
        status: 'active',
        createdAt: 1730000000000,
        updatedAt: 1730000500000,
        monthSpentMicroCny: 15_000_000,
        monthByokSpentMicroCny: 5_000_000,
        monthRequestCount: 42,
      },
    ];
    const sampleByok: OrgByokChannelView[] = [
      {
        id: 'byok_1',
        orgId: sampleOrg.id,
        name: 'Anthropic Official',
        providerPreset: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        keyPrefix: 'sk-ant-...99',
        hasApiKey: true,
        protocols: ['anthropic'],
        models: ['claude-sonnet-4-6'],
        enabled: true,
        createdBy: 'usr_owner',
        createdAt: 1730000000000,
        updatedAt: 1730000500000,
      },
    ];
    const sampleBilling: OrgBillingOverview = {
      orgId: sampleOrg.id,
      orgName: sampleOrg.name,
      orgSlug: sampleOrg.slug,
      monthKey: '2026-12',
      viewerRole: 'owner',
      scopedToSelf: false,
      walletBalanceMicroCny: sampleOrg.walletBalanceMicroCny,
      orgMonthlyBudgetMicroCny: sampleOrg.monthlyBudgetMicroCny,
      orgMonthSpentMicroCny: 32_000_000,
      orgMonthByokSpentMicroCny: 10_000_000,
      orgMonthRemainingMicroCny: 458_000_000,
      orgMonthRequestCount: 84,
      byokRequestCount: 21,
      byokRequestSharePct: 25,
      activeMembersCount: 3,
      cacheReadTokens: 1_200_000,
      estimatedCacheSavedMicroCny: 8_500_000,
      bpeClampedTokens: 12_000,
      alerts: [],
      byMember: [
        {
          userId: 'usr_owner',
          username: 'alice',
          displayName: 'Alice',
          role: 'owner',
          monthlyBudgetMicroCny: 100_000_000,
          spentMicroCny: 15_000_000,
          byokSpentMicroCny: 5_000_000,
          requestCount: 42,
          budgetUtilizationPct: 20,
        },
      ],
      byProject: [],
      byModel: [],
    };

    const orgEmptyZh = renderWithLocale(
      'zh-CN',
      <OrgWorkspaceTab locale="zh-CN" effectiveCredits={CREDITS} initialOrgs={[]} />,
    );
    const orgEmptyEn = renderWithLocale(
      'en',
      <OrgWorkspaceTab locale="en" effectiveCredits={CREDITS} initialOrgs={[]} />,
    );
    expect(orgEmptyZh).toContain('尚未加入或创建任何团队预算空间');
    expect(orgEmptyEn).toContain('No Team Budget Space Yet');

    for (const subTab of ['overview', 'members', 'byok', 'billing'] as const) {
      const htmlZh = renderWithLocale(
        'zh-CN',
        <OrgWorkspaceTab
          locale="zh-CN"
          currentUserId="usr_owner"
          currentUserRole="user"
          effectiveCredits={CREDITS}
          initialOrgs={sampleOrgs}
          initialDetail={sampleDetail}
          initialMembers={sampleMembers}
          initialProjects={sampleProjects}
          initialByokChannels={sampleByok}
          initialBilling={sampleBilling}
          initialSubTab={subTab}
        />,
      );
      const htmlEn = renderWithLocale(
        'en',
        <OrgWorkspaceTab
          locale="en"
          currentUserId="usr_owner"
          currentUserRole="user"
          effectiveCredits={CREDITS}
          initialOrgs={sampleOrgs}
          initialDetail={sampleDetail}
          initialMembers={sampleMembers}
          initialProjects={sampleProjects}
          initialByokChannels={sampleByok}
          initialBilling={sampleBilling}
          initialSubTab={subTab}
        />,
      );
      expect(htmlZh).toContain('Spark AI Studio');
      expect(htmlEn).toContain('Spark AI Studio');
      if (subTab === 'overview') {
        expect(htmlZh).toContain('三层串联防呆护栏');
        expect(htmlEn).toContain('3-Layer Spend Guardrail');
        expect(htmlEn).toContain('Team Wallet Pool');
      } else if (subTab === 'members') {
        expect(htmlZh).toContain('成员与团队子 Key');
        expect(htmlEn).toContain('Members &amp; Team Keys');
      } else if (subTab === 'byok') {
        expect(htmlZh).toContain('BYOK 自带密钥');
        expect(htmlEn).toContain('Bring Your Own Key (BYOK)');
      } else if (subTab === 'billing') {
        expect(htmlZh).toContain('导出财务 CSV');
        expect(htmlEn).toContain('Export Financial CSV');
      }
    }
  });

  it('4. enforces CSP (0 inline scripts), 0 dangerouslySetInnerHTML, <= 1,500 lines, and Audit R3 Stripe webhook docs', () => {
    for (const relPath of ['web/index.html', 'site/index.html']) {
      const html = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
      const scripts = Array.from(
        html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi),
      );
      expect(scripts.length).toBeGreaterThanOrEqual(1);
      for (const [, attrs, body] of scripts) {
        expect(attrs).toMatch(/\bsrc\s*=\s*["'][^"']+["']/i);
        expect(body.trim()).toBe('');
      }
    }

    const webFiles = collectSourceFiles(WEB_SRC_DIR);
    const dangerousMatches: string[] = [];
    const oversizeFiles: Array<{ file: string; lines: number }> = [];

    for (const file of webFiles) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes('dangerouslySetInnerHTML')) {
        dangerousMatches.push(path.relative(ROOT_DIR, file));
      }
      const lineCount = content.split('\n').length;
      if (lineCount > 1500) {
        oversizeFiles.push({
          file: path.relative(ROOT_DIR, file),
          lines: lineCount,
        });
      }
    }
    expect(dangerousMatches).toEqual([]);
    expect(oversizeFiles).toEqual([]);

    // Audit R3 ops documentation notes
    for (const docPath of [
      'docs/deploy/上线部署指南.md',
      'docs/guides/运营手册.md',
    ]) {
      const docContent = fs.readFileSync(path.join(ROOT_DIR, docPath), 'utf8');
      expect(docContent).toContain('checkout.session.completed');
      expect(docContent).toContain('charge.refunded');
      expect(docContent).toContain('charge.dispute.created');
      expect(docContent).toContain('refund.created');
    }
  });
});
