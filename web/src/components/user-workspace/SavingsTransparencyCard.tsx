import {
  ChevronDown,
  ChevronUp,
  Coins,
  Fingerprint,
  Moon,
  Share2,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  api,
  type CreditsSettings,
  type MeUsageStatsResponse,
  type PublicStatusTrustMetrics,
} from '../../api';
import { BILLING_SAVINGS_COPY } from '../../content/phase1-ux-presets';
import { useI18n } from '../../i18n';
import { formatCreditsParts, formatTokens } from '../../utils/format';
import { MonthlySavingsReportCard } from './MonthlySavingsReportCard';

// Reference 50x prefix cache delta (¥1.00 normal input vs ¥0.02 cached read per 1M tokens)
const FALLBACK_CACHE_SAVED_CNY_PER_M = 0.98;

export function SavingsTransparencyCard(props: {
  effectiveCredits: CreditsSettings;
  compact?: boolean;
  statsOverride?: MeUsageStatsResponse | null;
  trustMetricsOverride?: PublicStatusTrustMetrics | null;
  defaultShowReportCard?: boolean;
  onToast?: (message: string) => void;
}) {
  const { isEn, t } = useI18n();
  const {
    effectiveCredits,
    compact = false,
    statsOverride,
    trustMetricsOverride,
    defaultShowReportCard = false,
    onToast,
  } = props;
  const [stats, setStats] = useState<MeUsageStatsResponse | null>(
    statsOverride ?? null,
  );
  const [trustMetrics, setTrustMetrics] =
    useState<PublicStatusTrustMetrics | null>(trustMetricsOverride ?? null);
  const [showReportCard, setShowReportCard] = useState(defaultShowReportCard);
  const [loading, setLoading] = useState(!statsOverride);

  useEffect(() => {
    if (trustMetricsOverride !== undefined) {
      setTrustMetrics(trustMetricsOverride);
      return;
    }
    let active = true;
    void api
      .getPublicStatus()
      .then((res) => {
        if (!active) return;
        if (res.trustMetrics) {
          setTrustMetrics(res.trustMetrics);
        }
      })
      .catch(() => {
        // Non-blocking trust telemetry fetch
      });
    return () => {
      active = false;
    };
  }, [trustMetricsOverride]);

  useEffect(() => {
    if (statsOverride) {
      setStats(statsOverride);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void api
      .getMyUsageStats(30)
      .then((res) => {
        if (!active) return;
        setStats(res);
      })
      .catch(() => {
        // Gracefully show zero/active-shield state on error
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [statsOverride]);

  const cacheReadTokens =
    stats?.savings?.cacheReadTokens ?? stats?.totals?.cacheReadTokens ?? 0;
  const cacheSavedCny =
    typeof stats?.savings?.cacheSavedCny === 'number'
      ? stats.savings.cacheSavedCny
      : cacheReadTokens > 0
        ? (cacheReadTokens / 1_000_000) * FALLBACK_CACHE_SAVED_CNY_PER_M
        : 0;
  const cacheSavedParts = formatCreditsParts(cacheSavedCny, effectiveCredits);
  const equivalentTurns = Math.max(1, Math.round(cacheReadTokens / 4000));

  const bpeSavedTokens = stats?.savings?.bpeSavedTokens ?? 0;
  const bpeSavedCny = stats?.savings?.bpeSavedCny ?? 0;
  const bpeClampedCount = stats?.savings?.bpeClampedCount ?? 0;
  const bpeSavedParts = formatCreditsParts(bpeSavedCny, effectiveCredits);

  const offPeakSavedCny = stats?.savings?.offPeakSavedCny ?? 0;
  const offPeakParts = formatCreditsParts(offPeakSavedCny, effectiveCredits);

  const { cacheSavingsCard, bpeShieldCard, offPeakCard } = BILLING_SAVINGS_COPY;

  return (
    <section
      className={`p1-savings-card ${compact ? 'no-top-margin' : ''}`}
      aria-label={t('workspace.savingsCard.title')}
    >
      <div
        className="section-header"
        style={{ flexWrap: 'wrap', gap: 8, marginBottom: 4 }}
      >
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <Sparkles size={15} strokeWidth={1.8} color="var(--accent)" />
          <h2 className="section-title">
            {isEn
              ? t('workspace.savingsCard.title')
              : '近 30 天省钱实绩 & 防虚报透明盾牌'}
          </h2>
        </div>
        <span className="pill pill-success pill-xs">
          <ShieldCheck size={11} strokeWidth={2} />
          {isEn
            ? 'Local BPE Anti-Inflation Active'
            : bpeShieldCard.activeBadge}
        </span>
      </div>

      {loading && !stats ? (
        <div className="p1-savings-grid" style={{ marginTop: 12 }}>
          <div className="skeleton" style={{ height: 108 }} />
          <div className="skeleton" style={{ height: 108 }} />
          <div className="skeleton" style={{ height: 108 }} />
        </div>
      ) : (
        <div className={`p1-savings-grid ${compact ? 'two-col' : ''}`}>
          <div className="p1-savings-block">
            <div className="p1-savings-label">
              <span className="flex-inline-wrap" style={{ gap: 6 }}>
                <Coins size={14} strokeWidth={1.8} color="var(--success)" />
                <span>
                  {isEn
                    ? t('workspace.savingsCard.cacheSavedTitle')
                    : cacheSavingsCard.title}
                </span>
              </span>
              <span className="pill pill-success pill-xs">
                {isEn ? 'Up to 50×' : '最高 50×'}
              </span>
            </div>

            {cacheReadTokens > 0 ? (
              <>
                <div className="p1-savings-hero success">
                  {isEn ? 'Saved ' : '省下 '}
                  {cacheSavedParts.primary}
                  <span
                    style={{
                      fontSize: 12.5,
                      fontWeight: 500,
                      color: 'var(--muted)',
                      marginLeft: 6,
                    }}
                  >
                    {isEn
                      ? `(~${cacheSavedParts.secondary})`
                      : `（约 ${cacheSavedParts.secondary}）`}
                  </span>
                </div>
                <div className="p1-savings-sub tabular">
                  {isEn
                    ? `${formatTokens(cacheReadTokens)} cached tokens read (~${equivalentTurns} extra long coding turns via HRW sticky routing).`
                    : `累计命中缓存读取 ${formatTokens(cacheReadTokens)} Tokens，相当于多聊约 ${equivalentTurns} 轮常规长对话。${cacheSavingsCard.tipText}`}
                </div>
              </>
            ) : (
              <>
                <div className="p1-savings-hero">
                  {isEn ? '0 Hits' : '0 命中'}
                </div>
                <div className="p1-savings-sub">
                  {isEn
                    ? 'Multi-turn coding sessions automatically pin to warm KV nodes for up to 50× cache savings.'
                    : cacheSavingsCard.zeroStateText}
                </div>
              </>
            )}
          </div>

          <div className="p1-savings-block">
            <div className="p1-savings-label">
              <span className="flex-inline-wrap" style={{ gap: 6 }}>
                <ShieldCheck size={14} strokeWidth={1.8} color="var(--accent)" />
                <span>
                  {isEn
                    ? t('workspace.savingsCard.bpeShieldTitle')
                    : bpeShieldCard.title}
                </span>
              </span>
              <span className="pill pill-accent pill-xs">
                {isEn ? 'Active' : '实时护航'}
              </span>
            </div>

            {bpeSavedTokens > 0 || bpeClampedCount > 0 ? (
              <>
                <div className="p1-savings-hero">
                  {isEn ? 'Clamped ' : '拦截 '}
                  {formatTokens(bpeSavedTokens)} Tokens
                  {bpeClampedCount > 0 && (
                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: 500,
                        color: 'var(--muted)',
                        marginLeft: 6,
                      }}
                    >
                      ({t('workspace.savingsCard.bpeClampedBadge', {
                        count: bpeClampedCount,
                      })})
                    </span>
                  )}
                </div>
                <div className="p1-savings-sub tabular">
                  {isEn
                    ? t('workspace.savingsCard.bpeSavedMeta', {
                        tokens: formatTokens(bpeSavedTokens),
                      })
                    : `累计实测校准拦截虚报水分 ${formatTokens(bpeSavedTokens)} Tokens${bpeSavedCny > 0 ? `，已保住 ${bpeSavedParts.primary}` : ''}。`}
                </div>
              </>
            ) : (
              <>
                <div className="p1-savings-hero" style={{ fontSize: 17 }}>
                  {isEn ? 'Zero Inflation · Verified' : '零水分 · 全量吻合'}
                </div>
                <div className="p1-savings-sub">
                  {isEn
                    ? 'Local BPE audit runs in-memory on every request with zero prompt storage.'
                    : bpeShieldCard.zeroStateText}
                </div>
              </>
            )}
          </div>

          {!compact && (
            <div className="p1-savings-block">
              <div className="p1-savings-label">
                <span className="flex-inline-wrap" style={{ gap: 6 }}>
                  <Moon size={14} strokeWidth={1.8} color="var(--warn)" />
                  <span>
                    {isEn
                      ? t('workspace.savingsCard.offPeakTitle')
                      : offPeakCard.title}
                  </span>
                </span>
                <span className="pill pill-warn pill-xs">00:30–08:30</span>
              </div>

              {offPeakSavedCny > 0 ? (
                <>
                  <div className="p1-savings-hero">
                    {isEn ? 'Saved ' : '减免 '}
                    {offPeakParts.primary}
                  </div>
                  <div className="p1-savings-sub">
                    {isEn
                      ? `00:30–08:30 UTC+8 off-peak discount saved ${offPeakParts.primary} (~${offPeakParts.secondary}).`
                      : `北京时间 00:30–08:30 谷时调用已为您额外减免 ${offPeakParts.primary}（约 ${offPeakParts.secondary}）。`}
                  </div>
                </>
              ) : (
                <>
                  <div className="p1-savings-hero" style={{ fontSize: 17 }}>
                    {isEn ? 'Auto 50% Off-Peak' : '夜间自动半价'}
                  </div>
                  <div className="p1-savings-sub">
                    {isEn
                      ? t('workspace.savingsCard.offPeakMeta')
                      : offPeakCard.zeroStateText}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <div className="p2a-trust-inline-strip">
        <div className="p2a-trust-inline-badges">
          <span className="pill pill-success pill-xs tabular">
            <Fingerprint size={11} strokeWidth={2} />
            ModelDial {trustMetrics?.modelDialCatalogSize ?? 82}{' '}
            {isEn ? 'Models' : '型号验真'}
            {trustMetrics?.modelDialVerifiedRatePct !== null &&
            trustMetrics?.modelDialVerifiedRatePct !== undefined
              ? ` ${trustMetrics.modelDialVerifiedRatePct.toFixed(1)}%`
              : isEn
                ? ' · Active'
                : ' · 持续抽检'}
          </span>
          <span className="pill pill-accent pill-xs tabular">
            <ShieldCheck size={11} strokeWidth={2} />
            {isEn ? '30d Global BPE Clamped ' : '全站 30 天 BPE 拦截 '}
            {formatTokens(
              trustMetrics?.bpeSavedTokens30d ?? bpeSavedTokens,
            )}{' '}
            Tokens
          </span>
        </div>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => setShowReportCard((prev) => !prev)}
        >
          <Share2 size={13} strokeWidth={1.8} />
          {showReportCard
            ? isEn
              ? 'Hide Savings Report Card'
              : '收起本月省钱战报卡'
            : isEn
              ? 'Generate Savings Report Card'
              : '生成本月省钱战报卡'}
          {showReportCard ? (
            <ChevronUp size={13} strokeWidth={1.8} />
          ) : (
            <ChevronDown size={13} strokeWidth={1.8} />
          )}
        </button>
      </div>

      {showReportCard && (
        <MonthlySavingsReportCard
          stats={stats}
          effectiveCredits={effectiveCredits}
          trustMetrics={trustMetrics}
          onToast={onToast}
        />
      )}
    </section>
  );
}
