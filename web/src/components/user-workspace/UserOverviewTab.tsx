import {
  ArrowUpRight,
  CreditCard,
  Gift,
  KeyRound,
  Megaphone,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Store,
  Terminal,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  fetchMeSubscriptionsOverview,
  type MeSubscriptionsOverviewResponse,
} from '../../api/subscriptions-api';
import type {
  ApiKeyView,
  CreditsSettings,
  MeHourlyUsagePoint,
  MeResponse,
  MeUsageSummary,
  MeWalletSummary,
  MerchantApplicationView,
  MerchantOnboardingMode,
  UnlockedChannelAccessView,
} from '../../api';
import { formatTokens } from '../../utils/format';
import { useI18n } from '../../i18n';
import { CHART_SEMANTIC, Sparkline } from '../charts/VisualCharts';
import { QuickstartChecklistCard } from './QuickstartChecklistCard';
import { QuotaCockpitCard } from './QuotaCockpitCard';
import { SavingsTransparencyCard } from './SavingsTransparencyCard';
import { UserUsageAnalyticsCard } from './UserUsageAnalyticsCard';
import {
  SOURCE_PRESET_CARDS,
  type AccountSourceState,
  type WorkspaceTab,
} from './user-workspace-helpers';

export interface UserOverviewTabProps {
  displayName: string;
  me: MeResponse | null;
  meLoading: boolean;
  meError: string;
  wallet: MeWalletSummary | null;
  usage?: MeUsageSummary;
  effectiveCredits: CreditsSettings;
  unitName: string;
  isMobile?: boolean;
  currentSourcePreset: AccountSourceState;
  exposedModels: string[];
  keys: ApiKeyView[];
  unlockedChannels: UnlockedChannelAccessView[];
  hasMerchant: boolean;
  merchantSelfServiceEnabled: boolean;
  publicMarketEnabled: boolean;
  merchantOnboardingMode: MerchantOnboardingMode;
  effectiveMerchantApp: MerchantApplicationView | null;
  onReloadBase: () => void;
  onOpenCreateKeyModal: () => void;
  onOpenRedeemModal: () => void;
  onOpenCashier?: (opts?: {
    orderKind?: 'topup' | 'plan';
    planCode?: string;
    defaultTab?: 'epay' | 'stripe' | 'card_key';
  }) => void;
  onOpenChannelInviteModal: () => void;
  onOpenApplyModal: () => void;
  onOpenAnnouncements?: () => void;
  hasUnreadAnnouncement?: boolean;
  announcementCount?: number;
  onOpenCache?: (days: 7 | 30) => void;
  onNavigateTab: (tab: WorkspaceTab) => void;
}

export function UserOverviewTab(props: UserOverviewTabProps) {
  const { isEn, t } = useI18n();
  const {
    displayName,
    me,
    meLoading,
    meError,
    wallet,
    usage,
    effectiveCredits,
    unitName,
    currentSourcePreset,
    exposedModels,
    keys,
    unlockedChannels,
    hasMerchant,
    merchantSelfServiceEnabled,
    publicMarketEnabled,
    merchantOnboardingMode,
    effectiveMerchantApp,
  } = props;

  const showChannelInviteBtn =
    merchantSelfServiceEnabled ||
    publicMarketEnabled ||
    unlockedChannels.length > 0;

  const activeKeysCount = keys.filter((k) => k.enabled).length;
  const sourcePresetLabel =
    SOURCE_PRESET_CARDS.find((c) => c.value === currentSourcePreset)?.title ??
    '自定义来源';

  const [hourly24h, setHourly24h] = useState<MeHourlyUsagePoint[]>([]);
  const handleHourlyData = useCallback((points: MeHourlyUsagePoint[]) => {
    setHourly24h(points);
  }, []);
  const [subOverview, setSubOverview] =
    useState<MeSubscriptionsOverviewResponse | null>(null);
  const [subRefreshing, setSubRefreshing] = useState(false);

  const loadSubscriptionOverview = useCallback(async () => {
    setSubRefreshing(true);
    try {
      const res = await fetchMeSubscriptionsOverview();
      setSubOverview(res);
    } catch {
      // Non-fatal: subscription widget hides gracefully if unavailable
    } finally {
      setSubRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadSubscriptionOverview();
  }, [loadSubscriptionOverview]);

  const reqSpark = hourly24h.map((p) => p.requests);
  const tokenSpark = hourly24h.map((p) => p.totalTokens);
  const ttftSpark = hourly24h.map((p) => p.avgTtftMs ?? 0);

  return (
    <>
      <div className="page-header" style={{ marginBottom: 20 }}>
        <div>
          <h1 className="page-title">
            {isEn ? `Hello, ${displayName}` : `你好，${displayName}`}
          </h1>
          <p className="page-subtitle">{t('workspace.overview.subtitle')}</p>
        </div>
        <div className="header-actions">
          {props.onOpenAnnouncements && (
            <button
              type="button"
              className="btn btn-secondary ann-trigger-btn"
              onClick={props.onOpenAnnouncements}
              title={
                isEn
                  ? 'View latest & historical platform announcements'
                  : '查看最新生效与历史平台公告'
              }
            >
              <Megaphone size={14} strokeWidth={1.75} />
              <span>{isEn ? 'Announcements' : '平台公告'}</span>
              {props.hasUnreadAnnouncement ? (
                <span
                  className="ann-unread-dot"
                  aria-label={isEn ? 'Unread announcement' : '有未读新公告'}
                />
              ) : typeof props.announcementCount === 'number' &&
                props.announcementCount > 0 ? (
                <span className="ann-count-badge tabular">
                  {props.announcementCount}
                </span>
              ) : null}
            </button>
          )}
          {showChannelInviteBtn ? (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onOpenChannelInviteModal}
            >
              <KeyRound size={14} strokeWidth={1.7} />
              {isEn ? 'Redeem Channel Invite' : '兑换渠道邀请码'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onOpenRedeemModal}
            >
              <Gift size={14} strokeWidth={1.7} />
              {t('workspace.overview.redeemCodeBtn')}
            </button>
          )}
          {props.onOpenCashier && wallet && wallet.spendableCny !== null && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => props.onOpenCashier?.()}
            >
              <CreditCard size={14} strokeWidth={1.7} />
              {t('workspace.overview.openCashierBtn')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              props.onReloadBase();
              void loadSubscriptionOverview();
            }}
            disabled={meLoading}
          >
            <RefreshCw
              size={14}
              strokeWidth={1.7}
              className={meLoading ? 'icon-spin' : ''}
            />
            {t('common.refresh')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={props.onOpenCreateKeyModal}
          >
            <Plus size={15} strokeWidth={2} />
            {t('workspace.overview.createKeyBtn')}
          </button>
        </div>
      </div>

      {meError && !me && (
        <div className="inline-error-bar">
          <span>{meError}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={props.onReloadBase}
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      <QuickstartChecklistCard
        wallet={wallet}
        keys={keys}
        usage={usage}
        meLoading={meLoading}
        onOpenRedeemModal={props.onOpenRedeemModal}
        onOpenCreateKeyModal={props.onOpenCreateKeyModal}
        onNavigateTab={props.onNavigateTab}
      />

      <div className="ws-hero-grid">
        {/* Left: Dual-Track Quota & Spend Cockpit */}
        <QuotaCockpitCard
          me={me}
          meLoading={meLoading}
          wallet={wallet}
          usage={usage}
          effectiveCredits={effectiveCredits}
          unitName={unitName}
          hasMerchant={hasMerchant}
          subOverview={subOverview}
          subRefreshing={subRefreshing}
          onRefreshSub={() => void loadSubscriptionOverview()}
          onOpenRedeemModal={props.onOpenRedeemModal}
          onOpenCashier={props.onOpenCashier}
        />

        {/* Right: Clean Live Telemetry & Quick Actions Card */}
        <div className="card ws-pulse-card">
          <div className="ws-pulse-metrics tabular">
            <div className="ws-pulse-cell">
              <div className="stat-label">今日请求</div>
              <div className="ws-pulse-val">{usage?.todayRequests ?? 0}</div>
              <div className="ws-pulse-spark">
                <Sparkline
                  values={reqSpark}
                  height={22}
                  color={CHART_SEMANTIC.accent}
                  ariaLabel="近 24 小时请求趋势"
                />
              </div>
            </div>
            <div className="ws-pulse-cell">
              <div className="stat-label">今日 Token</div>
              <div className="ws-pulse-val">
                {formatTokens(usage?.todayTokens ?? 0)}
              </div>
              <div className="ws-pulse-spark">
                <Sparkline
                  values={tokenSpark}
                  height={22}
                  color={CHART_SEMANTIC.ink}
                  ariaLabel="近 24 小时 Token 趋势"
                />
              </div>
            </div>
            <div className="ws-pulse-cell">
              <div className="stat-label">24h 平均首字</div>
              <div className="ws-pulse-val">
                {usage?.avgTtftMs24h !== null &&
                usage?.avgTtftMs24h !== undefined
                  ? `${usage.avgTtftMs24h} ms`
                  : '—'}
              </div>
              <div className="ws-pulse-spark">
                <Sparkline
                  values={ttftSpark}
                  height={22}
                  color={CHART_SEMANTIC.muted}
                  ariaLabel="近 24 小时首字延迟趋势"
                />
              </div>
            </div>
            <div className="ws-pulse-cell">
              <div className="stat-label">活跃 Key / 模型</div>
              <div className="ws-pulse-val">
                {activeKeysCount}
                <span className="ws-pulse-sub"> / {exposedModels.length}</span>
              </div>
              <div className="ws-pulse-spark">
                <Sparkline
                  values={hourly24h.map((p) => p.spentCredits)}
                  height={22}
                  color={CHART_SEMANTIC.accent}
                  ariaLabel="近 24 小时消耗趋势"
                />
              </div>
            </div>
          </div>

          <div className="ws-quick-links">
            <button
              type="button"
              className="ws-quick-link"
              onClick={() => props.onNavigateTab('keys')}
            >
              <span className="flex-inline-wrap" style={{ gap: 8 }}>
                <Terminal size={15} strokeWidth={1.7} color="var(--accent)" />
                <span>一键接入开发工具（Claude Code / Codex / OpenCode）</span>
              </span>
              <ArrowUpRight size={14} strokeWidth={1.8} color="var(--meta)" />
            </button>
            <button
              type="button"
              className="ws-quick-link"
              onClick={() => props.onNavigateTab('models')}
            >
              <span className="flex-inline-wrap" style={{ gap: 8 }}>
                <Sparkles size={15} strokeWidth={1.7} color="var(--fg-2)" />
                <span>浏览可用模型单价与在线试玩</span>
              </span>
              <ArrowUpRight size={14} strokeWidth={1.8} color="var(--meta)" />
            </button>
            <button
              type="button"
              className="ws-quick-link"
              onClick={() => props.onNavigateTab('settings')}
            >
              <span className="flex-inline-wrap" style={{ gap: 8 }}>
                <ShieldCheck size={15} strokeWidth={1.7} color="var(--fg-2)" />
                <span>算力偏好：{sourcePresetLabel}</span>
              </span>
              <ArrowUpRight size={14} strokeWidth={1.8} color="var(--meta)" />
            </button>
          </div>
        </div>
      </div>

      <UserUsageAnalyticsCard
        effectiveCredits={effectiveCredits}
        unitName={unitName}
        isMobile={props.isMobile}
        onHourlyData={handleHourlyData}
        onOpenCache={props.onOpenCache}
      />

      <SavingsTransparencyCard effectiveCredits={effectiveCredits} />

      {unlockedChannels.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="section-header" style={{ marginBottom: 10 }}>
            <div className="flex-inline-wrap" style={{ gap: 8 }}>
              <KeyRound size={15} strokeWidth={1.7} color="var(--muted)" />
              <h2 className="section-title">已解锁专属渠道</h2>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={props.onOpenChannelInviteModal}
            >
              继续兑换
            </button>
          </div>
          <div className="chip-row">
            {unlockedChannels.map((ch) => (
              <span
                key={ch.channelId}
                className="model-savings-chip"
                style={{ gap: 6 }}
              >
                <span className="model-savings-name">{ch.channelName}</span>
                <span className="model-savings-meta">{ch.merchantName}</span>
                <span className="pill pill-neutral pill-xs">
                  {ch.grantType === 'team' ? '团队白名单' : '邀请码'}
                </span>
                {ch.isResale && (
                  <span className="pill pill-accent pill-xs">转售</span>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      {!hasMerchant &&
        merchantSelfServiceEnabled &&
        merchantOnboardingMode !== 'closed' && (
          <div className="card mch-onboard-strip" style={{ marginTop: 16 }}>
            <div>
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <Store size={16} strokeWidth={1.7} color="var(--fg)" />
                <h2 className="section-title">成为算力供给商家</h2>
                {effectiveMerchantApp?.status === 'pending' && (
                  <span className="pill pill-warn pill-xs">
                    <span className="pill-dot" />
                    入驻申请审核中
                  </span>
                )}
                {effectiveMerchantApp?.status === 'rejected' && (
                  <span className="pill pill-danger pill-xs">已驳回</span>
                )}
              </div>
              <div
                style={{
                  fontSize: 13,
                  color: 'var(--muted)',
                  marginTop: 4,
                }}
              >
                {effectiveMerchantApp?.status === 'pending'
                  ? `已提交「${effectiveMerchantApp.proposedName}」，审核通过后开启商家工作台`
                  : effectiveMerchantApp?.status === 'rejected'
                    ? `未通过${effectiveMerchantApp.reviewNote ? `：${effectiveMerchantApp.reviewNote}` : ''}`
                    : '上架自有渠道或包装转卖，收益结算至统一积分钱包'}
              </div>
            </div>

            {effectiveMerchantApp?.status !== 'pending' && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ flexShrink: 0 }}
                onClick={props.onOpenApplyModal}
              >
                {effectiveMerchantApp?.status === 'rejected'
                  ? '重新申请'
                  : merchantOnboardingMode === 'open'
                    ? '即刻开通店铺'
                    : '申请入驻'}
              </button>
            )}
          </div>
        )}
    </>
  );
}
