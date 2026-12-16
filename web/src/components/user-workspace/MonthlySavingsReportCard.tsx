import {
  Activity,
  Check,
  Coins,
  Copy,
  Download,
  FileText,
  Gauge,
  Moon,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type {
  CreditsSettings,
  MeUsageStatsResponse,
  PublicStatusTrustMetrics,
} from '../../api';
import { useI18n } from '../../i18n';
import { formatTokens } from '../../utils/format';
import '../../styles/phase2a-report-card.css';

const FALLBACK_CACHE_SAVED_CNY_PER_M = 0.98;

export interface MonthlySavingsReportMetrics {
  monthLabel: string;
  totalSavedCny: number;
  totalSavedCredits: number;
  unitName: string;
  equivalentTurns: number;
  cacheSavedCny: number;
  cacheReadTokens: number;
  cacheHitRatePercent: number;
  bpeInterceptedTokens: number;
  bpeClampCount: number;
  bpeSavedCny: number;
  offPeakSavedCny: number;
  modelDialMatchRatePercent: number | null;
  modelDialCatalogSize: number;
  totalRequests: number;
  avgTtftMs: number | null;
  topModelName: string;
}

export interface MonthlySavingsReportCardProps {
  stats: MeUsageStatsResponse | null;
  effectiveCredits: CreditsSettings;
  trustMetrics?: PublicStatusTrustMetrics | null;
  monthLabel?: string;
  inviteCode?: string;
  inviteUrl?: string;
  pricingUrl?: string;
  onToast?: (message: string) => void;
}

function formatCnyAmount(cny: number): string {
  if (!Number.isFinite(cny) || cny <= 0) return '0.00';
  if (cny < 0.01) return cny.toFixed(4);
  return cny.toFixed(2);
}

function formatCreditsAmount(credits: number): string {
  if (!Number.isFinite(credits) || credits <= 0) return '0';
  if (credits < 1) return credits.toFixed(2);
  if (credits >= 100) return Math.round(credits).toLocaleString('en-US');
  return credits.toFixed(1).replace(/\.0$/, '');
}

function resolveDefaultMonthLabel(stats: MeUsageStatsResponse | null): string {
  const lastDate = stats?.daily?.[stats.daily.length - 1]?.date;
  if (lastDate && /^\d{4}-\d{2}/.test(lastDate)) {
    const [year, month] = lastDate.split('-');
    return `${year} 年 ${Number(month)} 月`;
  }
  const now = new Date();
  return `${now.getFullYear()} 年 ${now.getMonth() + 1} 月`;
}

export function deriveMonthlySavingsMetrics(params: {
  stats: MeUsageStatsResponse | null;
  effectiveCredits: CreditsSettings;
  trustMetrics?: PublicStatusTrustMetrics | null;
  monthLabel?: string;
}): MonthlySavingsReportMetrics {
  const { stats, effectiveCredits, trustMetrics } = params;
  const perCny = effectiveCredits.perCny > 0 ? effectiveCredits.perCny : 100;
  const unitName = effectiveCredits.unitName || '积分';

  const cacheReadTokens =
    stats?.savings?.cacheReadTokens ?? stats?.totals?.cacheReadTokens ?? 0;
  const cacheSavedCny =
    typeof stats?.savings?.cacheSavedCny === 'number'
      ? Math.max(0, stats.savings.cacheSavedCny)
      : cacheReadTokens > 0
        ? (cacheReadTokens / 1_000_000) * FALLBACK_CACHE_SAVED_CNY_PER_M
        : 0;
  const bpeInterceptedTokens = Math.max(0, stats?.savings?.bpeSavedTokens ?? 0);
  const bpeSavedCny = Math.max(0, stats?.savings?.bpeSavedCny ?? 0);
  const bpeClampCount = Math.max(0, stats?.savings?.bpeClampedCount ?? 0);
  const offPeakSavedCny = Math.max(0, stats?.savings?.offPeakSavedCny ?? 0);

  const totalSavedCny = cacheSavedCny + bpeSavedCny + offPeakSavedCny;
  const totalSavedCredits = totalSavedCny * perCny;
  const equivalentTurns =
    cacheReadTokens > 0 ? Math.max(1, Math.round(cacheReadTokens / 4000)) : 0;

  const rawHitRate = stats?.totals?.cacheHitRate ?? 0;
  const cacheHitRatePercent =
    rawHitRate > 1
      ? Math.min(100, Math.round(rawHitRate * 10) / 10)
      : Math.min(100, Math.round(rawHitRate * 1000) / 10);

  const totalRequests = Math.max(0, stats?.totals?.requests ?? 0);

  // Compute weighted average TTFT across daily points that report avgTtftMs
  let ttftWeightSum = 0;
  let ttftReqSum = 0;
  for (const pt of stats?.daily ?? []) {
    if (
      typeof pt.avgTtftMs === 'number' &&
      Number.isFinite(pt.avgTtftMs) &&
      pt.avgTtftMs > 0
    ) {
      const w = Math.max(1, pt.successRequests || pt.requests || 1);
      ttftWeightSum += pt.avgTtftMs * w;
      ttftReqSum += w;
    }
  }
  const avgTtftMs =
    ttftReqSum > 0 ? Math.round(ttftWeightSum / ttftReqSum) : null;

  const topModelName =
    stats?.byModel?.[0]?.model?.trim() || '主力编程模型';

  return {
    monthLabel: params.monthLabel?.trim() || resolveDefaultMonthLabel(stats),
    totalSavedCny,
    totalSavedCredits,
    unitName,
    equivalentTurns,
    cacheSavedCny,
    cacheReadTokens,
    cacheHitRatePercent,
    bpeInterceptedTokens,
    bpeClampCount,
    bpeSavedCny,
    offPeakSavedCny,
    modelDialMatchRatePercent:
      typeof trustMetrics?.modelDialVerifiedRatePct === 'number' &&
      Number.isFinite(trustMetrics.modelDialVerifiedRatePct)
        ? trustMetrics.modelDialVerifiedRatePct
        : null,
    modelDialCatalogSize: trustMetrics?.modelDialCatalogSize ?? 82,
    totalRequests,
    avgTtftMs,
    topModelName,
  };
}

export function buildMonthlySavingsPlainText(
  metrics: MonthlySavingsReportMetrics,
  links?: { inviteCode?: string; inviteUrl?: string },
): string {
  const totalCny = formatCnyAmount(metrics.totalSavedCny);
  const cacheCny = formatCnyAmount(metrics.cacheSavedCny);
  const bpeCny = formatCnyAmount(metrics.bpeSavedCny);
  const offPeakCny = formatCnyAmount(metrics.offPeakSavedCny);
  const matchRateStr =
    metrics.modelDialMatchRatePercent !== null
      ? `${metrics.modelDialMatchRatePercent.toFixed(1)}%`
      : '持续抽检中';
  const ttftLine =
    metrics.avgTtftMs !== null
      ? `· 本月共调用 ${metrics.totalRequests.toLocaleString('en-US')} 次，平均首字 ${metrics.avgTtftMs} ms`
      : `· 本月共调用 ${metrics.totalRequests.toLocaleString('en-US')} 次`;

  const lines = [
    `刚看了一眼 Flash Studio ${metrics.monthLabel} 的算力账单，算下来一共省了 ¥${totalCny}（折合 ${formatCreditsAmount(metrics.totalSavedCredits)} ${metrics.unitName}）：`,
    `- Prompt Cache（HRW 粘性 + 自动断点）缓存命中 ${metrics.cacheHitRatePercent}%，单靠缓存读少花了 ¥${cacheCny}`,
    `- 本地 BPE 核验拦了上游 ${formatTokens(metrics.bpeInterceptedTokens)} Tokens 虚报，硬保住 ¥${bpeCny}`,
    `- 所用线路 ModelDial ${metrics.modelDialCatalogSize} 型号指纹验真一致率 ${matchRateStr}`,
    metrics.offPeakSavedCny > 0
      ? `- 北京时间 00:30-08:30 谷时 5 折额外减免 ¥${offPeakCny}`
      : null,
    ttftLine,
    '100 积分 = ¥1 每笔都能拆开看明细，写 Claude Code 终于不用猜扣费黑盒了。',
  ].filter((line): line is string => Boolean(line));

  if (links?.inviteCode || links?.inviteUrl) {
    lines.push(
      `想试的话走我邀请码 ${links.inviteCode || '（站内获取）'} 注册，首充双方都有对应返佣/体验。`,
    );
    if (links.inviteUrl) {
      lines.push(links.inviteUrl);
    }
  }
  return lines.join('\n');
}

export function buildMonthlySavingsMarkdown(
  metrics: MonthlySavingsReportMetrics,
  links?: { inviteUrl?: string; pricingUrl?: string },
): string {
  const totalCny = formatCnyAmount(metrics.totalSavedCny);
  const cacheCny = formatCnyAmount(metrics.cacheSavedCny);
  const bpeCny = formatCnyAmount(metrics.bpeSavedCny);
  const offPeakCny = formatCnyAmount(metrics.offPeakSavedCny);
  const matchRateStr =
    metrics.modelDialMatchRatePercent !== null
      ? `**${metrics.modelDialMatchRatePercent.toFixed(1)}%**`
      : '**持续抽检中**';

  const lines = [
    `### ${metrics.monthLabel} Flash Studio 使用账单小记（实测省下 ¥${totalCny}）`,
    '',
    `主力跑 \`${metrics.topModelName}\`，本月调用 **${metrics.totalRequests.toLocaleString('en-US')} 次**${metrics.avgTtftMs !== null ? `（平均首字 **${metrics.avgTtftMs} ms**）` : ''}，共省下 **¥${totalCny}**（${formatCreditsAmount(metrics.totalSavedCredits)} ${metrics.unitName}）：`,
    `1. **缓存命中保底**：依托 HRW 前缀亲和与 Anthropic 自动断点注入，缓存命中率稳在 **${metrics.cacheHitRatePercent}%**，仅缓存读取一项省出 **¥${cacheCny}**；`,
    `2. **BPE 本地防虚报**：纯本地分词校验拦下 **${formatTokens(metrics.bpeInterceptedTokens)} Tokens** 上游虚报水分（触发 ${metrics.bpeClampCount} 次），直接保住 **¥${bpeCny}**；`,
    `3. **ModelDial 验真保单**：近一月所经模型 ${metrics.modelDialCatalogSize} 型号指纹基准一致率 ${matchRateStr}，零降智掺水。`,
  ];
  if (metrics.offPeakSavedCny > 0) {
    lines.push(
      `4. **谷时 5 折减免**：北京时间 00:30–08:30 夜间编码额外减免 **¥${offPeakCny}**。`,
    );
  }
  if (links?.pricingUrl) {
    lines.push('', `透明价目页：${links.pricingUrl}`);
  }
  if (links?.inviteUrl) {
    lines.push(`邀请链接（按实付 8% 返佣，T+7 透明结算）：${links.inviteUrl}`);
  }
  return lines.join('\n');
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generates a self-contained Warm Paper editorial SVG poster that matches both
 * light and dark themes and can be rasterized to PNG via Canvas or downloaded as SVG.
 */
export function buildMonthlySavingsPosterSvg(
  metrics: MonthlySavingsReportMetrics,
  theme: 'light' | 'dark' = 'light',
): string {
  const isDark = theme === 'dark';
  const palette = isDark
    ? {
        paper: '#171513',
        sheet: '#25211d',
        tile: '#1f1c19',
        inkBg: '#11100e',
        inkFg: '#efe9de',
        inkMuted: '#948b7d',
        fg: '#efe9de',
        muted: '#bfb6a7',
        accent: '#d9aa4d',
        success: '#8cc998',
        border: '#3b352e',
        grid: 'rgba(242,225,195,0.05)',
      }
    : {
        paper: '#faf8f4',
        sheet: '#fffdf9',
        tile: '#faf8f4',
        inkBg: '#262523',
        inkFg: '#f5efe4',
        inkMuted: '#b8b0a3',
        fg: '#262421',
        muted: '#6e685f',
        accent: '#8a682d',
        success: '#3f6548',
        border: '#d8d0c1',
        grid: 'rgba(38,36,33,0.04)',
      };

  const totalCny = escapeXml(`¥${formatCnyAmount(metrics.totalSavedCny)}`);
  const heroSub = escapeXml(
    `折合 ${formatCreditsAmount(metrics.totalSavedCredits)} ${metrics.unitName} · 相当于多聊约 ${metrics.equivalentTurns} 轮长代码上下文`,
  );
  const titleText = escapeXml(`${metrics.monthLabel} 省钱战报`);
  const cacheVal = escapeXml(`¥${formatCnyAmount(metrics.cacheSavedCny)}`);
  const cacheSub = escapeXml(
    `命中率 ${metrics.cacheHitRatePercent}% · 读取 ${formatTokens(metrics.cacheReadTokens)}`,
  );
  const bpeVal = escapeXml(`${formatTokens(metrics.bpeInterceptedTokens)} Tokens`);
  const bpeSub = escapeXml(
    `拦截 ${metrics.bpeClampCount} 次 · 保住 ¥${formatCnyAmount(metrics.bpeSavedCny)}`,
  );
  const dialVal = escapeXml(
    metrics.modelDialMatchRatePercent !== null
      ? `${metrics.modelDialMatchRatePercent.toFixed(1)}%`
      : '持续抽检中',
  );
  const dialSub = escapeXml(`${metrics.modelDialCatalogSize} 型号指纹抽检 · 零降智掺水`);
  const statsSummary = escapeXml(
    `调用 ${metrics.totalRequests.toLocaleString('en-US')} 次 · 首字 ${metrics.avgTtftMs !== null ? `${metrics.avgTtftMs} ms` : '实时采样'} · 谷时减免 ¥${formatCnyAmount(metrics.offPeakSavedCny)}`,
  );

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="520" viewBox="0 0 880 520">`,
    `<defs>`,
    `<pattern id="p2aGrid" width="28" height="28" patternUnits="userSpaceOnUse">`,
    `<path d="M 28 0 L 0 0 0 28" fill="none" stroke="${palette.grid}" stroke-width="1"/>`,
    `</pattern>`,
    `<linearGradient id="p2aTopBar" x1="0" y1="0" x2="1" y2="0">`,
    `<stop offset="0%" stop-color="${palette.accent}"/>`,
    `<stop offset="55%" stop-color="#f2c45a"/>`,
    `<stop offset="100%" stop-color="${palette.success}"/>`,
    `</linearGradient>`,
    `</defs>`,
    `<rect width="880" height="520" fill="${palette.paper}"/>`,
    `<rect width="880" height="520" fill="url(#p2aGrid)"/>`,
    `<rect x="28" y="24" width="824" height="472" rx="16" fill="${palette.sheet}" stroke="${palette.border}" stroke-width="1.5"/>`,
    `<rect x="28" y="24" width="824" height="5" rx="2" fill="url(#p2aTopBar)"/>`,
    `<text x="58" y="64" fill="${palette.accent}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="600" letter-spacing="1.6">FLASH STUDIO · MONTHLY SAVINGS LEDGER</text>`,
    `<text x="58" y="98" fill="${palette.fg}" font-family="'Noto Serif SC', Georgia, serif" font-size="28" font-weight="700">${titleText}</text>`,
    `<text x="822" y="96" text-anchor="end" fill="${palette.muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="13">${statsSummary}</text>`,
    `<rect x="58" y="122" width="764" height="122" rx="12" fill="${palette.inkBg}"/>`,
    `<text x="84" y="152" fill="${palette.inkMuted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="13">本月累计比直连无缓存少花</text>`,
    `<text x="84" y="202" fill="#f2c45a" font-family="'Noto Serif SC', Georgia, serif" font-size="44" font-weight="700">${totalCny}</text>`,
    `<text x="84" y="228" fill="${palette.inkMuted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="13">${heroSub}</text>`,
    `<rect x="58" y="264" width="244" height="142" rx="12" fill="${palette.tile}" stroke="${palette.border}" stroke-width="1"/>`,
    `<text x="76" y="294" fill="${palette.muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="13" font-weight="600">50× Prompt Cache 省钱额</text>`,
    `<text x="76" y="340" fill="${palette.success}" font-family="'Noto Serif SC', Georgia, serif" font-size="28" font-weight="700">${cacheVal}</text>`,
    `<text x="76" y="378" fill="${palette.muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="12">${cacheSub}</text>`,
    `<rect x="318" y="264" width="244" height="142" rx="12" fill="${palette.tile}" stroke="${palette.border}" stroke-width="1"/>`,
    `<text x="336" y="294" fill="${palette.muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="13" font-weight="600">BPE 防虚报拦截数</text>`,
    `<text x="336" y="340" fill="${palette.accent}" font-family="'Noto Serif SC', Georgia, serif" font-size="25" font-weight="700">${bpeVal}</text>`,
    `<text x="336" y="378" fill="${palette.muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="12">${bpeSub}</text>`,
    `<rect x="578" y="264" width="244" height="142" rx="12" fill="${palette.tile}" stroke="${palette.border}" stroke-width="1"/>`,
    `<text x="596" y="294" fill="${palette.muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="13" font-weight="600">ModelDial 验真一致率</text>`,
    `<text x="596" y="340" fill="${palette.fg}" font-family="'Noto Serif SC', Georgia, serif" font-size="28" font-weight="700">${dialVal}</text>`,
    `<text x="596" y="378" fill="${palette.muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="12">${dialSub}</text>`,
    `<line x1="58" y1="432" x2="822" y2="432" stroke="${palette.border}" stroke-dasharray="4 4"/>`,
    `<text x="58" y="466" fill="${palette.muted}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">100 积分 = ¥1 · 复式零和账本逐笔核验 · 原文零落盘</text>`,
    `<text x="822" y="466" text-anchor="end" fill="${palette.accent}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">Flash Studio</text>`,
    `</svg>`,
  ].join('');
}

export function MonthlySavingsReportCard(props: MonthlySavingsReportCardProps) {
  const { isEn, t } = useI18n();
  const {
    stats,
    effectiveCredits,
    trustMetrics,
    monthLabel,
    inviteCode,
    inviteUrl,
    pricingUrl,
    onToast,
  } = props;

  const [copiedMode, setCopiedMode] = useState<'none' | 'plain' | 'markdown'>(
    'none',
  );
  const [exportStatus, setExportStatus] = useState('');

  const metrics = useMemo(
    () =>
      deriveMonthlySavingsMetrics({
        stats,
        effectiveCredits,
        trustMetrics,
        monthLabel,
      }),
    [stats, effectiveCredits, trustMetrics, monthLabel],
  );

  const handleCopyText = async (mode: 'plain' | 'markdown') => {
    const content =
      mode === 'plain'
        ? buildMonthlySavingsPlainText(metrics, { inviteCode, inviteUrl })
        : buildMonthlySavingsMarkdown(metrics, { inviteUrl, pricingUrl });
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content);
      }
      setCopiedMode(mode);
      onToast?.(
        mode === 'plain' ? '已复制群聊省钱战报文案' : '已复制 Markdown 战报',
      );
      setTimeout(() => setCopiedMode('none'), 2200);
    } catch {
      onToast?.('复制失败，请检查浏览器剪贴板权限');
    }
  };

  const handleDownloadPoster = async () => {
    if (typeof document === 'undefined' || typeof URL === 'undefined') return;
    const isDark =
      document.documentElement.getAttribute('data-theme') === 'dark';
    const svgText = buildMonthlySavingsPosterSvg(
      metrics,
      isDark ? 'dark' : 'light',
    );
    const filenameBase = `flash-studio-savings-${metrics.monthLabel.replace(/\s+/g, '')}`;

    const triggerDownload = (href: string, filename: string) => {
      const a = document.createElement('a');
      a.href = href;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    };

    try {
      const svgBlob = new Blob([svgText], {
        type: 'image/svg+xml;charset=utf-8',
      });
      const svgUrl = URL.createObjectURL(svgBlob);
      const canvas = document.createElement('canvas');
      canvas.width = 1760;
      canvas.height = 1040;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        await new Promise<void>((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            ctx.scale(2, 2);
            ctx.drawImage(img, 0, 0, 880, 520);
            URL.revokeObjectURL(svgUrl);
            const pngUrl = canvas.toDataURL('image/png');
            triggerDownload(pngUrl, `${filenameBase}.png`);
            resolve();
          };
          img.onerror = () => {
            URL.revokeObjectURL(svgUrl);
            reject(new Error('svg rasterize failed'));
          };
          img.src = svgUrl;
        });
        setExportStatus('已导出 PNG 暖纸战报图');
        onToast?.('已导出 PNG 暖纸战报图');
        setTimeout(() => setExportStatus(''), 2500);
        return;
      }
      triggerDownload(svgUrl, `${filenameBase}.svg`);
      setTimeout(() => URL.revokeObjectURL(svgUrl), 1000);
    } catch {
      const fallbackBlob = new Blob([svgText], {
        type: 'image/svg+xml;charset=utf-8',
      });
      const fallbackUrl = URL.createObjectURL(fallbackBlob);
      triggerDownload(fallbackUrl, `${filenameBase}.svg`);
      setTimeout(() => URL.revokeObjectURL(fallbackUrl), 1000);
      setExportStatus('已导出 SVG 暖纸战报图');
      onToast?.('已导出 SVG 暖纸战报图');
      setTimeout(() => setExportStatus(''), 2500);
    }
  };

  return (
    <article
      className="p2a-report-wrap"
      aria-label={t('savingsReport.title', { month: metrics.monthLabel })}
      data-testid="monthly-savings-report-card"
    >
      <div className="p2a-report-inner">
        <header className="p2a-report-header">
          <div>
            <div className="p2a-report-eyebrow">
              FLASH STUDIO · MONTHLY SAVINGS LEDGER
            </div>
            <h3 className="p2a-report-title">
              {t('savingsReport.title', { month: metrics.monthLabel })}
            </h3>
            <p className="p2a-report-subtitle">
              {t('savingsReport.subtitle')}
            </p>
          </div>
          <span className="pill pill-accent pill-xs">
            <Sparkles size={12} strokeWidth={1.9} />
            {t('common.creditsRateAnchor')}
          </span>
        </header>

        <div className="p2a-report-hero">
          <div>
            <div className="p2a-report-hero-label">
              {t('savingsReport.heroPrefix')}
            </div>
            <div className="p2a-report-hero-amount">
              ¥{formatCnyAmount(metrics.totalSavedCny)}
            </div>
            <div className="p2a-report-hero-sub">
              {formatCreditsAmount(metrics.totalSavedCredits)}{' '}
              {isEn ? t('common.creditsUnit') : metrics.unitName} ·{' '}
              {t('savingsReport.equivalentTurns', {
                turns: metrics.equivalentTurns,
              })}
            </div>
          </div>

          <div className="p2a-report-telemetry">
            <span className="p2a-report-chip">
              <Activity size={13} strokeWidth={1.8} />
              {t('savingsReport.telemetryFooter.totalRequests')}:{' '}
              {metrics.totalRequests.toLocaleString('en-US')}
            </span>
            <span className="p2a-report-chip">
              <Gauge size={13} strokeWidth={1.8} />
              {t('savingsReport.telemetryFooter.avgTtft')}:{' '}
              {metrics.avgTtftMs !== null
                ? `${metrics.avgTtftMs} ms`
                : isEn
                  ? 'Pending'
                  : '待采样'}
            </span>
          </div>
        </div>

        <div className="p2a-report-pillars">
          <div className="p2a-report-pillar">
            <div className="p2a-report-pillar-head">
              <span>{t('savingsReport.cards.cacheTitle')}</span>
              <Coins size={14} strokeWidth={1.8} color="var(--success)" />
            </div>
            <div className="p2a-report-pillar-val success">
              ¥{formatCnyAmount(metrics.cacheSavedCny)}
            </div>
            <div className="p2a-report-pillar-detail">
              {t('savingsReport.cards.cacheMeta', {
                tokens: formatTokens(metrics.cacheReadTokens),
                hitRate: metrics.cacheHitRatePercent,
              })}
            </div>
          </div>

          <div className="p2a-report-pillar">
            <div className="p2a-report-pillar-head">
              <span>{t('savingsReport.cards.bpeTitle')}</span>
              <ShieldCheck size={14} strokeWidth={1.8} color="var(--accent)" />
            </div>
            <div className="p2a-report-pillar-val accent">
              {formatTokens(metrics.bpeInterceptedTokens)} Tokens
            </div>
            <div className="p2a-report-pillar-detail">
              {t('savingsReport.cards.bpeMeta', {
                tokens: formatTokens(metrics.bpeInterceptedTokens),
                count: metrics.bpeClampCount,
              })}
            </div>
          </div>

          <div className="p2a-report-pillar">
            <div className="p2a-report-pillar-head">
              <span>{t('savingsReport.cards.integrityTitle')}</span>
              <ShieldCheck size={14} strokeWidth={1.8} color="var(--success)" />
            </div>
            <div className="p2a-report-pillar-val">
              {metrics.modelDialMatchRatePercent !== null
                ? `${metrics.modelDialMatchRatePercent.toFixed(1)}%`
                : t('status.trust.policyReady')}
            </div>
            <div className="p2a-report-pillar-detail">
              {metrics.modelDialMatchRatePercent !== null
                ? t('savingsReport.cards.integrityMeta', {
                    rate: metrics.modelDialMatchRatePercent.toFixed(1),
                    catalogSize: metrics.modelDialCatalogSize,
                  })
                : t('savingsReport.cards.integrityPending', {
                    catalogSize: metrics.modelDialCatalogSize,
                  })}
            </div>
          </div>
        </div>

        <div className="p2a-report-offpeak">
          <Moon size={14} strokeWidth={1.8} color="var(--accent)" />
          <span>
            {t('savingsReport.cards.offPeakTitle')} ·{' '}
            {t('savingsReport.cards.offPeakMeta')} (¥
            {formatCnyAmount(metrics.offPeakSavedCny)})
          </span>
        </div>

        <footer className="p2a-report-footer">
          <span className="p2a-report-stamp">
            <ShieldCheck size={13} strokeWidth={1.8} />
            {isEn
              ? '100 Credits = ¥1 · Zero-Sum Double-Entry Ledger · Zero Prompt Storage'
              : '100 积分 = ¥1 · 复式零和账本逐笔核验 · 原文零落盘'}
          </span>

          <div className="p2a-report-actions">
            {exportStatus && (
              <span className="p2a-report-feedback">{exportStatus}</span>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleCopyText('plain')}
            >
              {copiedMode === 'plain' ? (
                <Check size={13} strokeWidth={2} />
              ) : (
                <Copy size={13} strokeWidth={1.8} />
              )}
              {copiedMode === 'plain'
                ? t('savingsReport.actions.copied')
                : t('savingsReport.actions.copySummary')}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleCopyText('markdown')}
            >
              {copiedMode === 'markdown' ? (
                <Check size={13} strokeWidth={2} />
              ) : (
                <FileText size={13} strokeWidth={1.8} />
              )}
              {copiedMode === 'markdown'
                ? t('common.copied')
                : isEn
                  ? 'Copy Markdown'
                  : '复制 Markdown'}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleDownloadPoster()}
            >
              <Download size={13} strokeWidth={1.8} />
              {t('savingsReport.actions.downloadPng')}
            </button>
          </div>
        </footer>
      </div>
    </article>
  );
}
