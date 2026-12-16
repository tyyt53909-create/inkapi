import {
  ArrowLeft,
  Check,
  Copy,
  Eye,
  EyeOff,
  Lock,
  RefreshCw,
  Search,
  Server,
  Users,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  api,
  type BillingMode,
  type CreditsSettings,
  type KeyQuotaReport,
} from '../api';
import { LanguageToggleButton } from '../components/LanguageToggleButton';
import { ThemeToggleButton } from '../components/ThemeToggleButton';
import { UiStyleToggleButton } from '../components/UiStyleToggleButton';
import { useI18n } from '../i18n';
import {
  DEFAULT_CREDITS_SETTINGS,
  formatBalanceSummary,
  formatCny,
  formatCredits,
  formatCreditsParts,
  formatExpiryLabel,
  formatTimeShort,
  formatTokens,
  formatUsd,
  reconcileTodayAndTotalCostCny,
} from '../utils/format';

const SESSION_KEY_STORAGE = 'fs_quota_lookup_key';

function isTeamSharedWallet(member: KeyQuotaReport['member']): boolean {
  if (!member) return false;
  if (typeof member.isSharedWallet === 'boolean') {
    return member.isSharedWallet;
  }
  if (typeof member.boundUserCount === 'number' && member.boundUserCount > 1) {
    return true;
  }
  return /(团队|共享|team|shared|组|部门)/i.test(member.name);
}

function getBillingModeLabel(
  mode: BillingMode,
  member: KeyQuotaReport['member'],
  isEn = false,
): string {
  const shared = isTeamSharedWallet(member);
  if (isEn) {
    switch (mode) {
      case 'key_total':
        return 'API Key Total Cap';
      case 'member_total':
        return shared ? 'Shared Team Wallet' : 'Personal Credits Wallet';
      case 'key_daily':
        return 'API Key Daily Cap';
      case 'member_daily':
        return shared ? 'Team Daily Cap' : 'Wallet Daily Cap';
      case 'upstream_pool':
        return 'Upstream Pool Balance';
      case 'unlimited':
      default:
        return 'Unlimited';
    }
  }
  switch (mode) {
    case 'key_total':
      return '子 Key 总额度';
    case 'member_total':
      return shared ? '团队共享钱包' : '个人积分钱包';
    case 'key_daily':
      return '子 Key 日预算';
    case 'member_daily':
      return shared ? '团队日预算' : '钱包日预算';
    case 'upstream_pool':
      return '上游中转池余额';
    case 'unlimited':
    default:
      return '无上限';
  }
}

function localizeQuotaError(raw: string, isEn = false): string {
  const lower = raw.toLowerCase();
  if (isEn) {
    if (lower.includes('expired')) return 'This API key has expired. Contact your operator to renew it.';
    if (lower.includes('member/team is disabled'))
      return 'The wallet member or team for this API key is disabled.';
    if (lower.includes('invalid or disabled'))
      return 'Invalid or disabled API key. Please check and try again.';
    return raw;
  }
  if (lower.includes('expired')) return '该子 Key 已过期，请联系管理员续期。';
  if (lower.includes('member/team is disabled'))
    return '该子 Key 所属成员/团队已被停用，请联系管理员。';
  if (lower.includes('invalid or disabled'))
    return '子 Key 无效或已被停用，请核对后重试。';
  return raw;
}

function resolvePrimaryCnyMetrics(report: KeyQuotaReport): {
  usedCny: number;
  limitCny: number | null;
  remainingCny: number | null;
  unlimited: boolean;
} {
  const rate = report.effectiveUsd.usdToCnyRate || 7.2;
  switch (report.billingMode) {
    case 'key_total': {
      const limit = report.limits.totalCostLimitCny;
      const used = report.usage.totalCostCny;
      const rem =
        report.limits.remainingTotalCostCny ??
        (limit !== null ? Math.max(0, limit - used) : null);
      return { usedCny: used, limitCny: limit, remainingCny: rem, unlimited: false };
    }
    case 'member_total': {
      const rawLimit = report.limits.memberTotalCostLimitCny;
      const earned = report.member?.earnedCny ?? 0;
      const effectiveLimit = rawLimit !== null ? rawLimit + earned : null;
      const used = report.member?.usedCostCny ?? 0;
      const rem =
        report.limits.memberRemainingTotalCostCny ??
        report.member?.spendableCny ??
        (effectiveLimit !== null ? Math.max(0, effectiveLimit - used) : null);
      return {
        usedCny: used,
        limitCny: effectiveLimit,
        remainingCny: rem !== null ? Math.max(0, rem) : null,
        unlimited: false,
      };
    }
    case 'key_daily': {
      const limit = report.limits.dailyCostLimitCny;
      const used = report.usage.todayCostCny;
      const rem =
        report.limits.remainingDailyCostCny ??
        (limit !== null ? Math.max(0, limit - used) : null);
      return { usedCny: used, limitCny: limit, remainingCny: rem, unlimited: false };
    }
    case 'member_daily': {
      const limit = report.limits.memberDailyCostLimitCny;
      const used = report.member?.todayCostCny ?? 0;
      const rem =
        report.limits.memberRemainingDailyCostCny ??
        (limit !== null ? Math.max(0, limit - used) : null);
      return { usedCny: used, limitCny: limit, remainingCny: rem, unlimited: false };
    }
    case 'upstream_pool': {
      if (report.effectiveUsd.unlimited) {
        return {
          usedCny: report.effectiveUsd.usedUsd * rate,
          limitCny: null,
          remainingCny: null,
          unlimited: true,
        };
      }
      return {
        usedCny: report.effectiveUsd.usedUsd * rate,
        limitCny: report.effectiveUsd.hardLimitUsd * rate,
        remainingCny:
          report.upstreamPool.summary?.remainingCny ??
          (report.effectiveUsd.remainingUsd ?? 0) * rate,
        unlimited: false,
      };
    }
    default:
      return {
        usedCny: report.usage.totalCostCny,
        limitCny: null,
        remainingCny: null,
        unlimited: true,
      };
  }
}

export function QuotaLookupPage(props?: {
  initialCredits?: CreditsSettings;
  initialReport?: KeyQuotaReport | null;
}) {
  const { isEn, t } = useI18n();
  const [statusLoading, setStatusLoading] = useState(
    props?.initialReport === undefined,
  );
  const [pageEnabled, setPageEnabled] = useState(true);
  const [statusError, setStatusError] = useState('');
  const [credits, setCredits] = useState<CreditsSettings>(
    props?.initialCredits ?? DEFAULT_CREDITS_SETTINGS,
  );

  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [rememberInSession, setRememberInSession] = useState(false);

  const [querying, setQuerying] = useState(false);
  const [refreshingPool, setRefreshingPool] = useState(false);
  const [queryError, setQueryError] = useState('');
  const [report, setReport] = useState<KeyQuotaReport | null>(
    props?.initialReport ?? null,
  );
  const [showAllModels, setShowAllModels] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);

  const origin =
    typeof window !== 'undefined'
      ? window.location.origin
      : 'http://127.0.0.1:3456';

  const runLookup = useCallback(
    async (rawKey: string, refresh: boolean) => {
      const cleaned = rawKey.trim();
      if (!cleaned) {
        setQueryError(t('quota.invalidKeyErr'));
        return;
      }
      setQueryError('');
      if (refresh) setRefreshingPool(true);
      else setQuerying(true);

      try {
        const res = await api.fetchKeyQuota(cleaned, refresh);
        setReport(res);
        setShowAllModels(false);
        if (rememberInSession) {
          try {
            window.sessionStorage.setItem(SESSION_KEY_STORAGE, cleaned);
          } catch {
            // Ignore storage errors
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : t('quota.queryFailedErr');
        setQueryError(localizeQuotaError(msg, isEn));
        if (!refresh) setReport(null);
      } finally {
        setQuerying(false);
        setRefreshingPool(false);
      }
    },
    [rememberInSession, isEn, t],
  );

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      setStatusLoading(true);
      setStatusError('');
      try {
        const st = await api.getPublicAuthStatus();
        if (cancelled) return;
        const enabled = st.publicQuotaPageEnabled !== false;
        setPageEnabled(enabled);
        if (st.credits) {
          setCredits(st.credits);
        }

        if (enabled) {
          try {
            const saved = window.sessionStorage.getItem(SESSION_KEY_STORAGE);
            if (saved && saved.trim()) {
              setApiKeyInput(saved.trim());
              setRememberInSession(true);
              void api
                .fetchKeyQuota(saved.trim(), false)
                .then((res) => {
                  if (!cancelled) setReport(res);
                })
                .catch(() => {
                  // Let user submit manually if saved key changed
                });
            }
          } catch {
            // Ignore sessionStorage unavailability
          }
        }
      } catch (err) {
        if (!cancelled) {
          setStatusError(
            err instanceof Error ? err.message : '无法连接 Flash Studio 网关',
          );
        }
      } finally {
        if (!cancelled) setStatusLoading(false);
      }
    };
    void init();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleToggleRemember = (checked: boolean) => {
    setRememberInSession(checked);
    try {
      if (checked && apiKeyInput.trim()) {
        window.sessionStorage.setItem(SESSION_KEY_STORAGE, apiKeyInput.trim());
      } else if (!checked) {
        window.sessionStorage.removeItem(SESSION_KEY_STORAGE);
      }
    } catch {
      // Ignore storage errors
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runLookup(apiKeyInput, false);
  };

  const curlCmd = `curl -s ${origin}/v1/quota \\\n  -H "Authorization: Bearer ${report ? `${report.key.keyPrefix}...` : 'fs-sk-your-key'}"`;

  const handleCopyCurl = async () => {
    const copyValue = `curl -s ${origin}/v1/quota \\\n  -H "Authorization: Bearer ${apiKeyInput.trim() || 'fs-sk-your-key'}"`;
    try {
      await navigator.clipboard.writeText(copyValue);
      setCopiedCurl(true);
      window.setTimeout(() => setCopiedCurl(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const primary = report ? resolvePrimaryCnyMetrics(report) : null;
  const usedRatio =
    primary && !primary.unlimited && primary.limitCny !== null
      ? primary.limitCny === 0
        ? 1
        : Math.min(1, Math.max(0, primary.usedCny / primary.limitCny))
      : 0;
  const usedPct = Math.round(usedRatio * 100);
  const progressTone =
    usedPct >= 95 ? 'danger' : usedPct >= 80 ? 'warn' : '';

  const healthyChannelsCount = report?.upstreamPool.exposed
    ? report.upstreamPool.channels.filter((c) => c.status === 'healthy').length
    : 0;

  return (
    <div className="quota-shell">
      <div className="quota-wrap">
        <header className="quota-topbar">
          <div className="brand" style={{ padding: 0 }}>
            <span className="brand-mark">
              <Zap size={16} strokeWidth={2} />
            </span>
            <div>
              <div className="brand-title">Flash Studio</div>
              <div className="brand-sub">{t('quota.pageTitle')}</div>
            </div>
          </div>
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <LanguageToggleButton size="compact" />
            <UiStyleToggleButton variant="icon" />
            <ThemeToggleButton variant="icon" />
            <a href="/" className="btn btn-secondary btn-sm">
              <ArrowLeft size={13} strokeWidth={1.8} />
              {t('quota.backToWorkspace')}
            </a>
          </div>
        </header>

        {statusLoading ? (
          <div className="card">
            <div className="skeleton" style={{ height: 112 }} />
          </div>
        ) : statusError ? (
          <div className="card empty-state">
            <span style={{ color: 'var(--danger)' }}>{statusError}</span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => window.location.reload()}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : !pageEnabled ? (
          <div className="card empty-state" style={{ padding: '56px 24px' }}>
            <Lock size={28} strokeWidth={1.6} color="var(--meta)" />
            <div style={{ fontWeight: 600, color: 'var(--fg)', fontSize: 15 }}>
              {isEn ? 'Public Quota Lookup Is Disabled' : '公开查额页已关闭'}
            </div>
            <span style={{ maxWidth: 360 }}>
              {isEn
                ? 'The operator has disabled passwordless quota lookup. Contact your operator or query via the API.'
                : '管理员已停用免登录自助查额页，如需查看额度请联系管理员或使用 API 凭证查询。'}
            </span>
            <a href="/" className="btn btn-primary btn-sm">
              {t('quota.backToWorkspace')}
            </a>
          </div>
        ) : (
          <div className="quota-stack">
            {/* Key Lookup Input Card */}
            <form className="card" onSubmit={handleSubmit}>
              <div className="form-field">
                <label className="form-label" htmlFor="quota-key-input">
                  {t('quota.inputLabel')}
                </label>
                <div className="input-row stack-mobile">
                  <div className="input-with-action" style={{ flex: 1 }}>
                    <input
                      id="quota-key-input"
                      className="input mono"
                      type={showKey ? 'text' : 'password'}
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder="fs-sk-..."
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon input-action-btn"
                      onClick={() => setShowKey((v) => !v)}
                      aria-label={
                        showKey
                          ? isEn
                            ? 'Hide API key'
                            : '隐藏子 Key'
                          : isEn
                            ? 'Show API key'
                            : '显示子 Key'
                      }
                    >
                      {showKey ? (
                        <EyeOff size={15} strokeWidth={1.65} />
                      ) : (
                        <Eye size={15} strokeWidth={1.65} />
                      )}
                    </button>
                  </div>

                  <button
                    type="submit"
                    className="btn btn-primary"
                    style={{ height: 40, flexShrink: 0 }}
                    disabled={querying || refreshingPool}
                  >
                    {querying ? (
                      <span className="spinner" />
                    ) : (
                      <Search size={14} strokeWidth={1.8} />
                    )}
                    {querying ? t('quota.queryingBtn') : t('quota.submitBtn')}
                  </button>

                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ height: 40, flexShrink: 0 }}
                    disabled={querying || refreshingPool || !apiKeyInput.trim()}
                    onClick={() => void runLookup(apiKeyInput, true)}
                    title={
                      isEn
                        ? 'Refresh upstream pool balances (30s cooldown per channel)'
                        : '向中转上游重新拉取最新余额（单渠道 30 秒节流）'
                    }
                  >
                    <RefreshCw
                      size={14}
                      strokeWidth={1.7}
                      className={refreshingPool ? 'icon-spin' : ''}
                    />
                    {isEn ? 'Refresh Upstream' : '刷新上游余额'}
                  </button>
                </div>

                <label className="quota-remember-row">
                  <input
                    type="checkbox"
                    checked={rememberInSession}
                    onChange={(e) => handleToggleRemember(e.target.checked)}
                  />
                  <span>
                    {isEn
                      ? 'Remember in this tab only (cleared when closed)'
                      : '仅在当前标签页记住（关闭页面后自动清除）'}
                  </span>
                </label>

                {queryError && (
                  <div className="field-error" style={{ marginTop: 4 }}>
                    {queryError}
                  </div>
                )}
              </div>
            </form>

            {/* Report Cards */}
            {report && primary && (
              <div className="quota-stack page-view">
                {/* 1. Primary Effective Quota Card */}
                <section className="card">
                  <div className="section-header" style={{ flexWrap: 'wrap' }}>
                    <div className="flex-inline-wrap" style={{ gap: 8 }}>
                      <span className="pill pill-accent">
                        {getBillingModeLabel(report.billingMode, report.member, isEn)}
                      </span>
                      <span className="stat-meta tabular" style={{ margin: 0 }}>
                        {isEn
                          ? `${credits.perCny} ${t('common.creditsUnit')} = ¥1`
                          : `1 元 = ${credits.perCny} ${credits.unitName}`}
                      </span>
                    </div>
                    <span className="stat-meta tabular" style={{ margin: 0 }}>
                      {isEn
                        ? `Updated ${formatTimeShort(report.generatedAt)}`
                        : `更新于 ${formatTimeShort(report.generatedAt)}`}
                    </span>
                  </div>

                  <div className="quota-hero">
                    <div className="stat-label">{t('quota.remainingLabel')}</div>
                    {primary.unlimited ? (
                      <div className="quota-hero-row">
                        <span className="quota-hero-value">
                          {t('common.unlimited')}
                        </span>
                        <span className="quota-hero-usd tabular">
                          {isEn ? 'Total Used' : '累计已用'}{' '}
                          {formatCredits(primary.usedCny, credits)} (
                          {formatCny(primary.usedCny)})
                        </span>
                      </div>
                    ) : (
                      <div className="quota-hero-row tabular">
                        <span className="quota-hero-value">
                          {formatCredits(primary.remainingCny ?? 0, credits)}
                        </span>
                        <span className="quota-hero-usd">
                          {formatCreditsParts(primary.remainingCny ?? 0, credits).secondary}
                          {report.effectiveUsd.remainingUsd !== null
                            ? ` · ${formatUsd(report.effectiveUsd.remainingUsd)}`
                            : ''}
                        </span>
                      </div>
                    )}
                  </div>

                  {!primary.unlimited && primary.limitCny !== null && (
                    <div style={{ marginTop: 18 }}>
                      <div className="wallet-progress-track lg">
                        <div
                          className={`wallet-progress-bar ${progressTone}`}
                          style={{ width: `${usedPct}%` }}
                        />
                      </div>
                      <div className="quota-hero-breakdown tabular">
                        <div>
                          <span className="stat-label">{isEn ? 'Used' : '已用'}</span>
                          <strong>{formatCredits(primary.usedCny, credits)}</strong>
                          <span className="quota-sub-usd">
                            {formatCreditsParts(primary.usedCny, credits).secondary}
                          </span>
                        </div>
                        <div>
                          <span className="stat-label">
                            {isEn ? 'Total Cap' : '总额度'}
                          </span>
                          <strong>{formatCredits(primary.limitCny, credits)}</strong>
                          <span className="quota-sub-usd">
                            {formatCreditsParts(primary.limitCny, credits).secondary}
                          </span>
                        </div>
                        <div>
                          <span className="stat-label">
                            {isEn ? 'Utilization' : '使用率'}
                          </span>
                          <strong>{usedPct}%</strong>
                          <span className="quota-sub-usd">
                            {isEn
                              ? `${Math.max(0, 100 - usedPct)}% left`
                              : `剩余 ${Math.max(0, 100 - usedPct)}%`}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}
                </section>

                {/* 2. Key & Team Status Card */}
                <section className="card">
                  <div className="section-header" style={{ flexWrap: 'wrap' }}>
                    <div className="flex-inline-wrap" style={{ gap: 8 }}>
                      <h2 className="section-title">{report.key.name}</h2>
                      <span className="pill pill-neutral pill-xs mono">
                        {report.key.keyPrefix}
                      </span>
                      {report.key.priceMultiplier !== 1 && (
                        <span className="pill pill-accent pill-xs tabular">
                          倍率 ×{report.key.priceMultiplier}
                        </span>
                      )}
                      {report.limits.expiresAt ? (
                        <span
                          className={`pill pill-xs tabular ${
                            report.limits.expiresAt <= report.generatedAt
                              ? 'pill-danger'
                              : 'pill-neutral'
                          }`}
                        >
                          {formatExpiryLabel(
                            report.limits.expiresAt,
                            report.generatedAt,
                          )}
                        </span>
                      ) : (
                        <span className="pill pill-neutral pill-xs">
                          {t('common.neverExpires')}
                        </span>
                      )}
                    </div>
                    <span
                      className={`pill pill-xs ${
                        report.key.enabled ? 'pill-success' : 'pill-neutral'
                      }`}
                    >
                      <span className="pill-dot" />
                      {report.key.enabled
                        ? isEn
                          ? t('common.active')
                          : '启用中'
                        : t('common.disabled')}
                    </span>
                  </div>

                  <div className="quota-metrics-grid tabular">
                    <div className="savings-item">
                      <span className="savings-item-label">
                        {t('quota.todaySpendLabel')}
                      </span>
                      <span className="savings-item-val">
                        {formatCredits(
                          reconcileTodayAndTotalCostCny(
                            report.usage.todayCostCny,
                            report.usage.totalCostCny,
                          ),
                          credits,
                        )}
                      </span>
                      <span className="stat-meta" style={{ margin: 0 }}>
                        {report.limits.dailyCostLimitCny
                          ? `${isEn ? 'Daily cap' : '日限'} ${formatCredits(report.limits.dailyCostLimitCny, credits)}${report.limits.enforceDailyCostLimit ? (isEn ? ' · Hard' : ' · 硬限') : ''}`
                          : isEn
                            ? 'No daily budget cap'
                            : '无日预算上限'}
                      </span>
                    </div>

                    <div className="savings-item">
                      <span className="savings-item-label">
                        {t('quota.todayRequestsLabel')}
                      </span>
                      <span className="savings-item-val">
                        {formatTokens(report.usage.todayTokens)}
                      </span>
                      <span className="stat-meta" style={{ margin: 0 }}>
                        {report.usage.todayRequests} {isEn ? 'reqs' : '次请求'}
                        {report.limits.dailyTokenLimit
                          ? ` · ${isEn ? 'Cap' : '限'} ${formatTokens(report.limits.dailyTokenLimit)}`
                          : ''}
                      </span>
                    </div>

                    <div className="savings-item">
                      <span className="savings-item-label">
                        {t('quota.totalSpendLabel')}
                      </span>
                      <span className="savings-item-val">
                        {formatCredits(report.usage.totalCostCny, credits)}
                      </span>
                      <span className="stat-meta" style={{ margin: 0 }}>
                        {report.limits.totalCostLimitCny !== null &&
                        report.limits.totalCostLimitCny >= 0
                          ? `${isEn ? 'Total cap' : '总限'} ${formatCredits(report.limits.totalCostLimitCny, credits)}${report.limits.enforceTotalCostLimit ? (isEn ? ' · Hard' : ' · 硬限') : ''}`
                          : formatCreditsParts(report.usage.totalCostCny, credits).secondary}
                      </span>
                    </div>

                    <div className="savings-item">
                      <span className="savings-item-label">
                        {isEn ? 'Lifetime Tokens' : '永久累计用量'}
                      </span>
                      <span className="savings-item-val">
                        {formatTokens(report.usage.totalTokens)}
                      </span>
                      <span className="stat-meta" style={{ margin: 0 }}>
                        {report.usage.totalRequests} {isEn ? 'reqs' : '次请求'}
                      </span>
                    </div>
                  </div>

                  <div className="quota-meta-list">
                    <div className="quota-meta-row">
                      <span className="quota-meta-label">
                        {isEn ? 'Allowed Groups' : '可用分组'}
                      </span>
                      <div className="flex-inline-wrap">
                        {report.limits.effectiveGroups.length > 0 ? (
                          report.limits.effectiveGroups.map((g) => (
                            <span key={g} className="pill pill-neutral pill-xs mono">
                              {g}
                            </span>
                          ))
                        ) : report.limits.allowedGroups.length > 0 ||
                          (report.member?.allowedGroups.length ?? 0) > 0 ? (
                          <span className="pill pill-danger pill-xs">
                            {isEn ? 'No overlapping groups' : '无可用分组（与成员分组无交集）'}
                          </span>
                        ) : (
                          <span className="pill pill-neutral pill-xs">
                            {isEn ? 'All Groups' : '全部分组'}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="quota-meta-row">
                      <span className="quota-meta-label">
                        {t('quota.exposedModelsTitle')}
                      </span>
                      <div className="flex-inline-wrap">
                        {report.limits.exposedModels.length === 0 ? (
                          <span className="stat-meta" style={{ margin: 0 }}>
                            {isEn ? 'No exposed models' : '暂无可用模型'}
                          </span>
                        ) : (
                          <>
                            {(showAllModels
                              ? report.limits.exposedModels
                              : report.limits.exposedModels.slice(0, 8)
                            ).map((m) => (
                              <span
                                key={m}
                                className="pill pill-neutral pill-xs mono"
                              >
                                {m}
                              </span>
                            ))}
                            {report.limits.exposedModels.length > 8 && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                style={{ height: 22, padding: '0 8px', fontSize: 11.5 }}
                                onClick={() => setShowAllModels((v) => !v)}
                              >
                                {showAllModels
                                  ? t('common.collapse')
                                  : `+${report.limits.exposedModels.length - 8}`}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Bound / Shared Wallet */}
                  {report.member && (() => {
                    const sharedWallet = isTeamSharedWallet(report.member);
                    const reconciledMemberToday = reconcileTodayAndTotalCostCny(
                      report.member.todayCostCny,
                      report.member.usedCostCny,
                    );
                    return (
                    <div className="section-divider">
                      <div
                        className="section-header"
                        style={{ marginBottom: 10, flexWrap: 'wrap' }}
                      >
                        <div className="flex-inline-wrap" style={{ gap: 8 }}>
                          <Users size={14} strokeWidth={1.8} color="var(--fg-2)" />
                          <span style={{ fontWeight: 600, fontSize: 13.5 }}>
                            {sharedWallet
                              ? t('quota.sharedWalletPrefix', {
                                  name: report.member.name,
                                })
                              : t('quota.personalWalletPrefix', {
                                  name: report.member.name,
                                })}
                          </span>
                        </div>
                        <span
                          className={`pill pill-xs ${
                            report.member.enabled ? 'pill-success' : 'pill-danger'
                          }`}
                        >
                          <span className="pill-dot" />
                          {report.member.enabled
                            ? t('common.active')
                            : t('common.disabled')}
                        </span>
                      </div>

                      <div className="quota-team-summary tabular">
                        <div>
                          <span className="stat-label">
                            {isEn
                              ? sharedWallet
                                ? 'Shared Total'
                                : 'Wallet Total'
                              : sharedWallet
                                ? '共享累计'
                                : '钱包累计'}
                          </span>
                          <div style={{ fontWeight: 600, marginTop: 2 }}>
                            {formatCredits(report.member.usedCostCny, credits)}
                            {report.member.totalCostLimitCny !== null
                              ? ` / ${formatCredits(report.member.totalCostLimitCny + (report.member.earnedCny ?? 0), credits)}`
                              : isEn
                                ? ' (Unlimited)'
                                : '（无总限）'}
                          </div>
                          <div className="quota-sub-usd">
                            {formatCreditsParts(report.member.usedCostCny, credits).secondary}
                          </div>
                        </div>
                        <div>
                          <span className="stat-label">
                            {isEn
                              ? sharedWallet
                                ? 'Team Today'
                                : 'Wallet Today'
                              : sharedWallet
                                ? '团队今日'
                                : '钱包今日'}
                          </span>
                          <div style={{ fontWeight: 600, marginTop: 2 }}>
                            {formatCredits(reconciledMemberToday, credits)}
                            {report.member.dailyCostLimitCny !== null
                              ? ` / ${formatCredits(report.member.dailyCostLimitCny, credits)}`
                              : ''}
                          </div>
                          <div className="quota-sub-usd">
                            {formatCreditsParts(reconciledMemberToday, credits).secondary}
                          </div>
                        </div>
                        <div>
                          <span className="stat-label">
                            {isEn
                              ? sharedWallet
                                ? 'Team Requests'
                                : 'Wallet Requests'
                              : sharedWallet
                                ? '团队总请求'
                                : '钱包总请求'}
                          </span>
                          <div style={{ fontWeight: 600, marginTop: 2 }}>
                            {report.member.usedRequests} {t('common.requestsUnit')} ·{' '}
                            {formatTokens(report.member.usedTokens)}
                          </div>
                        </div>
                      </div>

                      {report.member.totalCostLimitCny !== null &&
                        report.member.totalCostLimitCny >= 0 && (() => {
                          const effectiveTotal =
                            report.member.totalCostLimitCny +
                            (report.member.earnedCny ?? 0);
                          const pct =
                            effectiveTotal <= 0
                              ? 100
                              : Math.min(
                                  100,
                                  Math.round(
                                    (report.member.usedCostCny / effectiveTotal) *
                                      100,
                                  ),
                                );
                          return (
                            <div style={{ marginTop: 10 }}>
                              <div className="wallet-progress-track">
                                <div
                                  className={`wallet-progress-bar ${
                                    pct >= 95 ? 'danger' : pct >= 80 ? 'warn' : ''
                                  }`}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })()}
                    </div>
                    );
                  })()}
                </section>

                {/* 3. Desensitized Upstream Pool Card */}
                {report.upstreamPool.exposed && (
                  <section className="card">
                    <div className="section-header" style={{ flexWrap: 'wrap' }}>
                      <div className="flex-inline-wrap" style={{ gap: 8 }}>
                        <Server size={15} strokeWidth={1.8} color="var(--fg-2)" />
                        <h2 className="section-title">
                          {t('quota.upstreamPoolTitle')}
                        </h2>
                      </div>
                      <div className="flex-inline-wrap tabular" style={{ gap: 8 }}>
                        <span className="pill pill-neutral pill-xs">
                          {isEn ? 'Healthy' : '健康'} {healthyChannelsCount} /{' '}
                          {report.upstreamPool.channels.length}
                        </span>
                        {report.upstreamPool.summary &&
                          report.upstreamPool.summary.finiteCount > 0 && (
                            <span className="pill pill-accent pill-xs">
                              {isEn ? 'Pool Rem.' : '池余'}{' '}
                              {formatCny(report.upstreamPool.summary.remainingCny)}{' '}
                              ({formatUsd(report.upstreamPool.summary.remainingUsd)})
                            </span>
                          )}
                      </div>
                    </div>

                    {report.upstreamPool.summary &&
                      report.upstreamPool.summary.unlimitedCount > 0 &&
                      report.upstreamPool.summary.finiteCount > 0 && (
                        <div
                          className="stat-meta"
                          style={{ marginTop: -4, marginBottom: 10 }}
                        >
                          {isEn
                            ? 'Includes unlimited channels; aggregate balance counts finite channels only.'
                            : '含无限额渠道，汇总金额仅统计有限额渠道'}
                        </div>
                      )}

                    {report.upstreamPool.channels.length === 0 ? (
                      <div className="empty-state" style={{ padding: '24px 12px' }}>
                        <span>
                          {isEn
                            ? 'No active channels in your authorized groups'
                            : '当前授权分组下暂无启用渠道'}
                        </span>
                      </div>
                    ) : (
                      <div className="overview-channel-list">
                        {report.upstreamPool.channels.map((ch) => {
                          const balText = formatBalanceSummary(ch.balance);
                          const windowParts: string[] = [];
                          if (ch.rollingPercent !== null)
                            windowParts.push(`5h ${ch.rollingPercent}%`);
                          if (ch.weeklyPercent !== null)
                            windowParts.push(`${isEn ? '7d' : '周'} ${ch.weeklyPercent}%`);
                          if (ch.monthlyPercent !== null)
                            windowParts.push(`${isEn ? '30d' : '月'} ${ch.monthlyPercent}%`);

                          return (
                            <div key={ch.id} className="overview-channel-row">
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div className="overview-channel-head">
                                  <span className="overview-channel-name">
                                    {ch.name}
                                  </span>
                                  <span className="pill pill-neutral pill-xs">
                                    {ch.providerLabel}
                                  </span>
                                  {ch.channelGroup !== 'default' && (
                                    <span className="pill pill-neutral pill-xs mono">
                                      {ch.channelGroup}
                                    </span>
                                  )}
                                  <span className="pill pill-neutral pill-xs">
                                    T{ch.tier}
                                  </span>
                                </div>
                                <div className="overview-channel-meta tabular">
                                  {balText && <span>{balText}</span>}
                                  {balText && windowParts.length > 0 && ' · '}
                                  {windowParts.length > 0 && (
                                    <span>
                                      {isEn ? 'Usage' : '水位'} {windowParts.join(' · ')}
                                    </span>
                                  )}
                                  {!balText && windowParts.length === 0 && (
                                    <span>{isEn ? 'No balance telemetry' : '暂无余额数据'}</span>
                                  )}
                                  {ch.fetchedAt && (
                                    <span>
                                      {' · '}
                                      {formatTimeShort(ch.fetchedAt)}
                                    </span>
                                  )}
                                </div>
                              </div>

                              <span
                                className={`pill pill-xs ${
                                  ch.status === 'healthy'
                                    ? 'pill-success'
                                    : 'pill-warn'
                                }`}
                              >
                                <span className="pill-dot" />
                                {ch.status === 'healthy'
                                  ? t('admin.channels.statusHealthy')
                                  : ch.status === 'cooldown'
                                    ? t('admin.channels.statusCooldown')
                                    : isEn
                                      ? 'Backing Off'
                                      : '避让中'}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}

            {/* Footer cURL helper */}
            <div className="card" style={{ padding: '16px 20px' }}>
              <div
                className="section-header"
                style={{ marginBottom: 10, flexWrap: 'wrap' }}
              >
                <span className="form-label" style={{ margin: 0 }}>
                  {isEn
                    ? 'CLI Quota Check (OpenAI Billing Compatible)'
                    : '命令行查额（兼容 OpenAI Billing 接口）'}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleCopyCurl()}
                >
                  {copiedCurl ? (
                    <Check size={13} strokeWidth={2} />
                  ) : (
                    <Copy size={13} strokeWidth={1.7} />
                  )}
                  {copiedCurl ? t('common.copied') : isEn ? 'Copy cURL' : '复制 cURL'}
                </button>
              </div>
              <div className="code-box" style={{ padding: '12px 14px' }}>
                <pre>{curlCmd}</pre>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
