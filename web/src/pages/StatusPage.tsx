import {
  Activity,
  AlertCircle,
  ArrowLeft,
  Bell,
  CheckCircle2,
  Clock,
  ExternalLink,
  Fingerprint,
  HelpCircle,
  RefreshCw,
  Scale,
  ShieldCheck,
  ShieldQuestion,
  Wrench,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  formatApiError,
  type ModelDialBadgeStatus,
  type PublicModelTtftTier,
  type PublicStatusResponse,
} from '../api';
import { LanguageToggleButton } from '../components/LanguageToggleButton';
import { ThemeToggleButton } from '../components/ThemeToggleButton';
import { UiStyleToggleButton } from '../components/UiStyleToggleButton';
import { useI18n, type TranslateFn } from '../i18n';
import { formatTimeShort, formatTokens } from '../utils/format';
import '../styles/phase2a-report-card.css';

function resolveOverallTone(
  overall: string,
  t: TranslateFn,
): {
  dotClass: 'success' | 'warn' | 'danger';
  label: string;
} {
  const lower = overall.toLowerCase();
  if (
    lower.includes('maint') ||
    lower.includes('outage') ||
    lower.includes('down')
  ) {
    return {
      dotClass: 'danger',
      label: t('status.overall.maintenance'),
    };
  }
  if (lower.includes('degrad') || lower.includes('warn') || lower.includes('partial')) {
    return {
      dotClass: 'warn',
      label: t('status.overall.partialDegraded'),
    };
  }
  return {
    dotClass: 'success',
    label: t('status.overall.allHealthy'),
  };
}

function getTierMeta(tier: PublicModelTtftTier, t: TranslateFn) {
  switch (tier) {
    case 'fast':
      return {
        id: 'fast' as const,
        label: t('status.tiers.fast'),
        tone: 'success' as const,
        criteriaNote: t('status.tiers.fastNote'),
        tooltip: t('status.tiers.fastNote'),
      };
    case 'crowded':
      return {
        id: 'crowded' as const,
        label: t('status.tiers.crowded'),
        tone: 'warn' as const,
        criteriaNote: t('status.tiers.crowdedNote'),
        tooltip: t('status.tiers.crowdedNote'),
      };
    case 'maintenance':
      return {
        id: 'maintenance' as const,
        label: t('status.tiers.maintenance'),
        tone: 'danger' as const,
        criteriaNote: t('status.tiers.maintenanceNote'),
        tooltip: t('status.tiers.maintenanceNote'),
      };
    default:
      return {
        id: 'normal' as const,
        label: t('status.tiers.normal'),
        tone: 'accent' as const,
        criteriaNote: t('status.tiers.normalNote'),
        tooltip: t('status.tiers.normalNote'),
      };
  }
}

function getTierPillClass(tone: 'success' | 'accent' | 'warn' | 'danger'): string {
  switch (tone) {
    case 'success':
      return 'pill-success';
    case 'warn':
      return 'pill-warn';
    case 'danger':
      return 'pill-danger';
    default:
      return 'pill-accent';
  }
}

function renderModelDialBadge(
  badge: ModelDialBadgeStatus,
  lastVerifiedAt: number | null,
  t: TranslateFn,
) {
  const timeTip = lastVerifiedAt
    ? t('status.modelsSection.lastProbedPrefix', {
        time: formatTimeShort(lastVerifiedAt),
      })
    : t('status.modelsSection.neverProbed');
  const fullTooltip = `${t('status.modelDial.hoverTitle')}: ${t('status.modelDial.tooltip')} (${timeTip})`;

  if (badge === 'verified') {
    return (
      <span className="pill pill-success pill-xs" title={fullTooltip}>
        <ShieldCheck size={12} strokeWidth={2} />
        {t('status.modelDial.verified')}
      </span>
    );
  }
  if (badge === 'close') {
    return (
      <span className="pill pill-warn pill-xs" title={fullTooltip}>
        <AlertCircle size={12} strokeWidth={2} />
        {t('status.modelDial.close')}
      </span>
    );
  }
  return (
    <span className="pill pill-neutral pill-xs" title={fullTooltip}>
      <ShieldQuestion size={12} strokeWidth={1.8} />
      {t('status.modelDial.untested')}
    </span>
  );
}

function sanitizeSafeAnnouncementHref(url?: string): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export function StatusPage(props: {
  initialStatus?: PublicStatusResponse | null;
}) {
  const { isEn, t } = useI18n();
  const [status, setStatus] = useState<PublicStatusResponse | null>(
    props.initialStatus ?? null,
  );
  const [loading, setLoading] = useState(!props.initialStatus);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [showDialHelp, setShowDialHelp] = useState(false);

  const loadStatus = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError('');
    try {
      const res = await api.getPublicStatus();
      setStatus(res);
    } catch (err) {
      setError(formatApiError(err, t('status.modelsSection.errorFallback')));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [t]);

  useEffect(() => {
    if (props.initialStatus) return;
    void loadStatus(false);
  }, [props.initialStatus, loadStatus]);

  const overall = useMemo(
    () => resolveOverallTone(status?.overallStatus ?? 'healthy', t),
    [status?.overallStatus, t],
  );

  const healthTiers = useMemo(
    () => [
      getTierMeta('fast', t),
      getTierMeta('normal', t),
      getTierMeta('crowded', t),
      getTierMeta('maintenance', t),
    ],
    [t],
  );

  const metrics = useMemo(() => {
    const models = status?.models ?? [];
    if (models.length === 0) {
      return {
        avgAvailability: null as number | null,
        onlineCount: 0,
        totalCount: 0,
        verifiedCount: 0,
      };
    }
    const sumAvail = models.reduce((acc, m) => acc + m.availability24hPct, 0);
    const onlineCount = models.filter((m) => m.ttftTier !== 'maintenance').length;
    const verifiedCount = models.filter(
      (m) => m.verificationBadge === 'verified',
    ).length;
    return {
      avgAvailability: sumAvail / models.length,
      onlineCount,
      totalCount: models.length,
      verifiedCount,
    };
  }, [status]);

  const announcements = status?.announcements ?? [];
  const trustMetrics = useMemo(() => {
    const raw = status?.trustMetrics;
    const catalogSize = raw?.modelDialCatalogSize ?? 82;
    const testedModels = raw?.modelDialTestedModels ?? metrics.verifiedCount;
    const verifiedRatePct =
      raw && raw.modelDialVerifiedRatePct !== null
        ? raw.modelDialVerifiedRatePct
        : metrics.totalCount > 0 && metrics.verifiedCount > 0
          ? Math.round((metrics.verifiedCount / metrics.totalCount) * 1000) / 10
          : null;
    return {
      catalogSize,
      testedModels,
      verifiedRatePct,
      bpeProtectedRequests30d: raw?.bpeProtectedRequests30d ?? 0,
      bpeSavedTokens30d: raw?.bpeSavedTokens30d ?? 0,
    };
  }, [status?.trustMetrics, metrics.verifiedCount, metrics.totalCount]);

  return (
    <div className="p1-status-shell">
      <div className="p1-status-container">
        <header className="p1-status-topbar">
          <div className="p1-status-brand">
            <span className="brand-mark">
              <Zap size={16} strokeWidth={2} />
            </span>
            <div>
              <div className="brand-title">Flash Studio</div>
              <div className="brand-sub">{t('status.title')}</div>
            </div>
            <span className="p1-status-brand-badge">
              <Activity size={12} strokeWidth={1.9} />
              {t('status.publicTelemetryBadge')}
            </span>
          </div>

          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <LanguageToggleButton size="compact" />
            <UiStyleToggleButton variant="icon" />
            <ThemeToggleButton variant="icon" />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadStatus(true)}
              disabled={loading || refreshing}
            >
              <RefreshCw
                size={13}
                strokeWidth={1.8}
                className={loading || refreshing ? 'icon-spin' : ''}
              />
              {t('status.refreshBtn')}
            </button>
            <a href="/quota" className="btn btn-secondary btn-sm">
              <ExternalLink size={13} strokeWidth={1.7} />
              {t('status.quotaBtn')}
            </a>
            <a href="/app" className="btn btn-primary btn-sm">
              <ArrowLeft size={13} strokeWidth={1.9} />
              {t('status.loginBtn')}
            </a>
          </div>
        </header>

        <section className="p1-status-hero" aria-label={t('status.title')}>
          <div className="p1-status-hero-top">
            <div>
              <h1 className="p1-status-hero-title">{t('status.title')}</h1>
              <p className="p1-status-hero-sub">
                {(!isEn && status?.summary) || t('status.subtitle')}
              </p>
            </div>
            <span className="p1-status-overall-pill">
              <span className={`p1-status-dot ${overall.dotClass}`} />
              {overall.label}
            </span>
          </div>

          <div className="p1-status-hero-kpis">
            <div>
              <div className="p1-status-kpi-label">
                {t('status.kpis.avgAvailability')}
              </div>
              <div className="p1-status-kpi-val">
                {metrics.avgAvailability !== null
                  ? `${metrics.avgAvailability.toFixed(2)}%`
                  : '—'}
              </div>
            </div>
            <div>
              <div className="p1-status-kpi-label">
                {t('status.kpis.onlineModels')}
              </div>
              <div className="p1-status-kpi-val">
                {metrics.onlineCount} / {metrics.totalCount}
              </div>
            </div>
            <div>
              <div className="p1-status-kpi-label">
                {t('status.kpis.verifiedCount')}
              </div>
              <div className="p1-status-kpi-val">
                {t('status.kpis.verifiedUnit', {
                  count: metrics.verifiedCount,
                })}
              </div>
            </div>
            <div>
              <div className="p1-status-kpi-label">
                {t('status.kpis.lastUpdated')}
              </div>
              <div className="p1-status-kpi-val" style={{ fontSize: 15 }}>
                {status?.generatedAt
                  ? formatTimeShort(status.generatedAt)
                  : '—'}
              </div>
            </div>
          </div>
        </section>

        {error && (
          <div className="inline-error-bar" style={{ marginBottom: 0 }}>
            <span>
              {error}
              {t('status.modelsSection.errorHint')}
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadStatus(true)}
            >
              {t('common.retry')}
            </button>
          </div>
        )}

        <section
          className="p2a-trust-sheet"
          aria-label={t('status.trust.title')}
        >
          <div
            className="section-header"
            style={{ flexWrap: 'wrap', gap: 8, marginBottom: 0 }}
          >
            <div>
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <ShieldCheck size={16} strokeWidth={1.9} color="var(--success)" />
                <h2 className="section-title">{t('status.trust.title')}</h2>
              </div>
              <p
                style={{
                  margin: '4px 0 0',
                  fontSize: 12.5,
                  color: 'var(--muted)',
                }}
              >
                {t('status.trust.subtitle')}
              </p>
            </div>
            <span className="pill pill-success pill-xs">
              <Fingerprint size={12} strokeWidth={1.9} />
              {t('status.trust.catalogPill', {
                size: trustMetrics.catalogSize,
              })}
            </span>
          </div>

          <div className="p2a-trust-grid">
            <div className="p2a-trust-tile">
              <div className="p2a-trust-tile-head">
                <span>{t('status.trust.policyTitle')}</span>
                <Fingerprint size={14} strokeWidth={1.8} color="var(--success)" />
              </div>
              <div className="p2a-trust-tile-val success">
                {trustMetrics.verifiedRatePct !== null
                  ? `${trustMetrics.verifiedRatePct.toFixed(1)}%`
                  : t('status.trust.policyReady')}
              </div>
              <div className="p2a-trust-tile-sub tabular">
                {t('status.trust.policySub', {
                  size: trustMetrics.catalogSize,
                  tested: trustMetrics.testedModels,
                })}
              </div>
            </div>

            <div className="p2a-trust-tile">
              <div className="p2a-trust-tile-head">
                <span>{t('status.trust.bpeTitle')}</span>
                <ShieldCheck size={14} strokeWidth={1.8} color="var(--accent)" />
              </div>
              <div className="p2a-trust-tile-val accent">
                {trustMetrics.bpeSavedTokens30d > 0
                  ? `${formatTokens(trustMetrics.bpeSavedTokens30d)} Tokens`
                  : t('status.trust.bpeRealtime')}
              </div>
              <div className="p2a-trust-tile-sub tabular">
                {trustMetrics.bpeProtectedRequests30d > 0
                  ? t('status.trust.bpeSubWithCount', {
                      count: trustMetrics.bpeProtectedRequests30d.toLocaleString('en-US'),
                    })
                  : t('status.trust.bpeSubDefault')}
              </div>
            </div>

            <div className="p2a-trust-tile">
              <div className="p2a-trust-tile-head">
                <span>{t('status.trust.arbitrationTitle')}</span>
                <Scale size={14} strokeWidth={1.8} color="var(--fg-2)" />
              </div>
              <div className="p2a-trust-tile-val">
                {t('status.trust.arbitrationVal')}
              </div>
              <div className="p2a-trust-tile-sub">
                {t('status.trust.arbitrationSub')}
              </div>
            </div>
          </div>
        </section>

        <section
          className="p1-status-sheet"
          aria-label={t('status.modelsSection.title')}
        >
          <div
            className="section-header"
            style={{ flexWrap: 'wrap', gap: 10, marginBottom: 12 }}
          >
            <div className="flex-inline-wrap" style={{ gap: 8 }}>
              <Activity size={16} strokeWidth={1.8} color="var(--muted)" />
              <h2 className="section-title">{t('status.modelsSection.title')}</h2>
              {status?.cacheTtlSec ? (
                <span className="pill pill-neutral pill-xs tabular">
                  <Clock size={11} strokeWidth={1.8} />
                  {t('status.modelsSection.cacheTtl', {
                    sec: status.cacheTtlSec,
                  })}
                </span>
              ) : null}
            </div>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setShowDialHelp((v) => !v)}
            >
              <HelpCircle size={13} strokeWidth={1.8} />
              {t('status.modelsSection.whatIsModelDial')}
            </button>
          </div>

          {showDialHelp && (
            <div
              className="p1-preset-microcopy"
              style={{ marginTop: 0, marginBottom: 12 }}
            >
              <strong>{t('status.modelDial.hoverTitle')}: </strong>
              {t('status.modelDial.tooltip')}
            </div>
          )}

          <div className="p1-status-legend">
            {healthTiers.map((tier) => (
              <span
                key={tier.id}
                className="p1-status-legend-item"
                title={tier.tooltip}
              >
                <span
                  className={`pill pill-xs ${getTierPillClass(tier.tone)}`}
                >
                  {tier.label}
                </span>
                <span>{tier.criteriaNote}</span>
              </span>
            ))}
          </div>

          {loading && !status ? (
            <div style={{ marginTop: 16 }}>
              <div className="skeleton" style={{ height: 76, marginBottom: 10 }} />
              <div className="skeleton" style={{ height: 76, marginBottom: 10 }} />
              <div className="stat-meta" style={{ textAlign: 'center' }}>
                {t('status.modelsSection.loading')}
              </div>
            </div>
          ) : !status || status.models.length === 0 ? (
            <div className="empty-state" style={{ padding: '36px 16px' }}>
              <Wrench size={24} strokeWidth={1.6} color="var(--meta)" />
              <span>{t('status.modelsSection.empty')}</span>
            </div>
          ) : (
            <div className="p1-status-model-list">
              {status.models.map((m) => {
                const tierMeta = getTierMeta(m.ttftTier, t);
                const availPct = Number(m.availability24hPct.toFixed(2));
                const barTone =
                  m.ttftTier === 'maintenance' || availPct < 90
                    ? 'danger'
                    : m.ttftTier === 'crowded' || availPct < 97
                      ? 'warn'
                      : '';
                return (
                  <div key={m.modelId} className="p1-status-model-row">
                    <div className="p1-status-model-head">
                      <div className="flex-inline-wrap" style={{ gap: 8 }}>
                        <span className="p1-status-model-name">{m.modelId}</span>
                        {m.label && m.label !== m.modelId && (
                          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                            {m.label}
                          </span>
                        )}
                      </div>
                      <div className="p1-status-model-badges">
                        <span
                          className={`pill pill-xs ${getTierPillClass(tierMeta.tone)}`}
                          title={tierMeta.tooltip}
                        >
                          {tierMeta.label}
                        </span>
                        {renderModelDialBadge(
                          m.verificationBadge,
                          m.lastVerifiedAt,
                          t,
                        )}
                      </div>
                    </div>

                    <div className="p1-status-bar-wrap">
                      <div
                        className="p1-status-bar-track"
                        role="progressbar"
                        aria-valuenow={availPct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${m.modelId} ${t('status.metrics.availability24h')}`}
                      >
                        <div
                          className={`p1-status-bar-fill ${barTone}`}
                          style={{ width: `${Math.max(2, Math.min(100, availPct))}%` }}
                        />
                      </div>
                      <span
                        className="tabular"
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          minWidth: 58,
                          textAlign: 'right',
                        }}
                      >
                        {availPct.toFixed(2)}%
                      </span>
                    </div>

                    <div className="p1-status-model-meta">
                      <span>
                        TTFT P50{' '}
                        <strong>
                          {m.ttftP50Ms !== null ? `${m.ttftP50Ms} ms` : '—'}
                        </strong>
                        {' · '}P95{' '}
                        <strong>
                          {m.ttftP95Ms !== null ? `${m.ttftP95Ms} ms` : '—'}
                        </strong>
                      </span>
                      <span>
                        {m.lastVerifiedAt
                          ? t('status.modelsSection.lastProbedPrefix', {
                              time: formatTimeShort(m.lastVerifiedAt),
                            })
                          : t('status.modelsSection.waitingNextProbe')}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section
          className="p1-status-sheet"
          aria-label={t('status.announcements.title')}
        >
          <div className="section-header" style={{ marginBottom: 8 }}>
            <div className="flex-inline-wrap" style={{ gap: 8 }}>
              <Bell size={16} strokeWidth={1.8} color="var(--muted)" />
              <h2 className="section-title">{t('status.announcements.title')}</h2>
            </div>
          </div>

          {announcements.length === 0 ? (
            <div
              className="flex-inline-wrap"
              style={{ gap: 8, fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}
            >
              <CheckCircle2 size={15} strokeWidth={1.8} color="var(--success)" />
              <span>{t('status.announcements.empty')}</span>
            </div>
          ) : (
            <div className="p1-status-timeline">
              {announcements.map((ann, idx) => {
                const level =
                  ann.level === 'warning' || ann.level === 'warn'
                    ? 'warn warning'
                    : ann.level === 'danger' || ann.level === 'success'
                      ? ann.level
                      : '';
                const safeHref = sanitizeSafeAnnouncementHref(ann.linkUrl);
                return (
                  <div
                    key={ann.id ?? `ann_${idx}`}
                    className={`p1-status-announcement ${level}`}
                  >
                    <div
                      className="flex-inline-wrap"
                      style={{ justifyContent: 'space-between', gap: 8 }}
                    >
                      <strong style={{ fontSize: 13.5 }}>
                        {ann.title || t('status.announcements.defaultTitle')}
                      </strong>
                      {ann.publishedAt ? (
                        <span
                          className="tabular"
                          style={{ fontSize: 11.5, color: 'var(--meta)' }}
                        >
                          {formatTimeShort(ann.publishedAt)}
                        </span>
                      ) : null}
                    </div>
                    <div
                      style={{
                        fontSize: 13,
                        color: 'var(--fg-2)',
                        marginTop: 4,
                        lineHeight: 1.6,
                      }}
                    >
                      {ann.message || ann.content || '—'}
                    </div>
                    {safeHref && (
                      <div style={{ marginTop: 8 }}>
                        <a
                          href={safeHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-secondary btn-sm"
                        >
                          <ExternalLink size={12} strokeWidth={1.8} />
                          {ann.linkLabel?.trim() ||
                            t('status.announcements.viewDetail')}
                        </a>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <footer className="p1-status-footer">
          <p className="p1-status-disclaimer" style={{ margin: 0 }}>
            {t('status.disclaimer')}
          </p>
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <a href="/quota" className="btn btn-secondary btn-sm">
              {t('status.ctaQuota')}
            </a>
            <a href="/app" className="btn btn-primary btn-sm">
              {t('status.loginBtn')}
            </a>
          </div>
        </footer>
      </div>
    </div>
  );
}
