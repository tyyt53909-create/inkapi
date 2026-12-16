import {
  ArrowUpRight,
  Check,
  Copy,
  Download,
  Play,
  RefreshCw,
  Save,
  Share2,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  formatApiError,
  type ChannelView,
  type CreditsSettings,
  type DiagnosticsPayload,
  type LedgerSummary,
  type OverviewStats,
  type TrendsPayload,
} from '../api';
import { Modal } from '../components/UiPrimitives';
import { useI18n } from '../i18n';
import type { LogFilterPreset } from './LogsPage';
import {
  OverviewChannelsTable,
  OverviewRecentErrorsCard,
} from './overview/OverviewChannelsTable';
import { BudgetCenterSection } from './overview/BudgetCenterSection';
import {
  OverviewTrendChartCard,
  type ChartRange,
} from './overview/OverviewChartsSection';
import {
  BreakdownRankingCard,
  type BreakdownTab,
} from './overview/BreakdownRankingCard';
import {
  OverviewStatsCards,
  type LedgerDaysOption,
} from './overview/OverviewStatsCards';

export function OverviewPage(props: {
  stats: OverviewStats | null;
  channels?: ChannelView[];
  credits?: CreditsSettings;
  hasKeys: boolean;
  loading: boolean;
  refreshing: boolean;
  autoRefresh: boolean;
  onToggleAutoRefresh: (next: boolean) => void;
  onRefresh: () => void;
  onOpenPlayground: () => void;
  onNavigate: (
    tab: 'channels' | 'keys' | 'logs',
    logPreset?: LogFilterPreset,
  ) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { isEn, t } = useI18n();
  const { stats, loading, refreshing } = props;
  const [chartRange, setChartRange] = useState<ChartRange>('24h');
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('channel');

  const [trendsDays, setTrendsDays] = useState<7 | 30>(7);
  const [trends, setTrends] = useState<TrendsPayload | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsPayload | null>(
    null,
  );
  const [trendsLoading, setTrendsLoading] = useState(false);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagError, setDiagError] = useState('');

  // Platform revenue ledger summary (v0.8.0)
  const [ledgerDays, setLedgerDays] = useState<LedgerDaysOption>('7');
  const [ledgerSummary, setLedgerSummary] = useState<LedgerSummary | null>(
    null,
  );
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState('');
  const ledgerReqIdRef = useRef(0);

  // Magpie snapshot modal
  const [magpieOpen, setMagpieOpen] = useState(false);
  const [magpieLoading, setMagpieLoading] = useState(false);
  const [magpieSyncing, setMagpieSyncing] = useState(false);
  const [magpieSyncedPath, setMagpieSyncedPath] = useState('');
  const [magpieJson, setMagpieJson] = useState('');
  const [magpieCopied, setMagpieCopied] = useState(false);

  const lastTrendsFetchRef = useRef<{
    at: number;
    days: 7 | 30;
    requests: number;
  } | null>(null);
  const lastDiagFetchRef = useRef<{
    at: number;
    days: 7 | 30;
    requests: number;
  } | null>(null);
  const trendsReqIdRef = useRef(0);
  const diagReqIdRef = useRef(0);

  const loadTrends = useCallback(async (days: 7 | 30, requestsSnapshot = 0) => {
    const reqId = ++trendsReqIdRef.current;
    setTrendsLoading(true);
    try {
      const trRes = await api.getTrends(days);
      if (reqId !== trendsReqIdRef.current) return;
      setTrends(trRes);
      lastTrendsFetchRef.current = {
        at: Date.now(),
        days,
        requests: requestsSnapshot,
      };
    } catch {
      // Keep previous trends silently on transient error
    } finally {
      if (reqId === trendsReqIdRef.current) {
        setTrendsLoading(false);
      }
    }
  }, []);

  const loadDiagnostics = useCallback(
    async (days: 7 | 30, requestsSnapshot = 0) => {
      const reqId = ++diagReqIdRef.current;
      setDiagLoading(true);
      setDiagError('');
      try {
        const diagRes = await api.getDiagnostics(days, 5000);
        if (reqId !== diagReqIdRef.current) return;
        setDiagnostics(diagRes);
        lastDiagFetchRef.current = {
          at: Date.now(),
          days,
          requests: requestsSnapshot,
        };
      } catch (err) {
        if (reqId !== diagReqIdRef.current) return;
        setDiagError(
          err instanceof Error ? err.message : '加载异常与慢请求诊断数据失败',
        );
      } finally {
        if (reqId === diagReqIdRef.current) {
          setDiagLoading(false);
        }
      }
    },
    [],
  );

  const loadLedgerSummary = useCallback(async (daysStr: LedgerDaysOption) => {
    const reqId = ++ledgerReqIdRef.current;
    setLedgerLoading(true);
    setLedgerError('');
    try {
      const res = await api.getLedgerSummary(Number(daysStr));
      if (reqId !== ledgerReqIdRef.current) return;
      setLedgerSummary(res);
    } catch (err) {
      if (reqId !== ledgerReqIdRef.current) return;
      setLedgerError(
        formatApiError(err, '账本汇总暂未就绪', '三方账本汇总接口尚未启用'),
      );
    } finally {
      if (reqId === ledgerReqIdRef.current) {
        setLedgerLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadLedgerSummary(ledgerDays);
  }, [ledgerDays, loadLedgerSummary]);

  const todayRequests = stats?.today.requests ?? null;
  useEffect(() => {
    if (todayRequests === null) return;
    const prev = lastTrendsFetchRef.current;
    const now = Date.now();
    const shouldFetch =
      !prev ||
      prev.days !== trendsDays ||
      (now - prev.at >= 60_000 && prev.requests !== todayRequests);
    if (shouldFetch) {
      void loadTrends(trendsDays, todayRequests);
    }
  }, [todayRequests, trendsDays, loadTrends]);

  useEffect(() => {
    if (breakdownTab !== 'diagnostics') return;
    if (todayRequests === null) return;
    const prev = lastDiagFetchRef.current;
    const now = Date.now();
    const shouldFetch =
      !prev ||
      prev.days !== trendsDays ||
      (now - prev.at >= 60_000 && prev.requests !== todayRequests);
    if (shouldFetch) {
      void loadDiagnostics(trendsDays, todayRequests);
    }
  }, [breakdownTab, todayRequests, trendsDays, loadDiagnostics]);

  const handleRangeChange = (next: ChartRange) => {
    setChartRange(next);
    if (next === '7d') setTrendsDays(7);
    if (next === '30d') setTrendsDays(30);
  };

  const openMagpieModal = async () => {
    setMagpieOpen(true);
    setMagpieLoading(true);
    setMagpieCopied(false);
    setMagpieSyncedPath('');
    try {
      const snap = await api.getMagpieSnapshot();
      setMagpieJson(JSON.stringify(snap, null, 2));
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '生成快照失败',
        'error',
      );
    } finally {
      setMagpieLoading(false);
    }
  };

  const handleSyncMagpieToDisk = async () => {
    setMagpieSyncing(true);
    try {
      const res = await api.syncMagpieSnapshot();
      setMagpieSyncedPath(`${res.relativePath}（${res.generatedAtBeijing}）`);
      const snap = res.snapshot ?? (await api.getMagpieSnapshot());
      setMagpieJson(JSON.stringify(snap, null, 2));
      props.onToast(`已同步落盘至 ${res.relativePath}`, 'success');
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '落盘同步失败',
        'error',
      );
    } finally {
      setMagpieSyncing(false);
    }
  };

  const handleCopyMagpie = async () => {
    if (!magpieJson) return;
    try {
      await navigator.clipboard.writeText(magpieJson);
      setMagpieCopied(true);
      props.onToast('已复制 Magpie 脱敏快照 JSON', 'success');
      setTimeout(() => setMagpieCopied(false), 1800);
    } catch {
      props.onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleDownloadMagpie = () => {
    if (!magpieJson) return;
    const blob = new Blob([magpieJson], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `flash-studio-magpie-snapshot-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    props.onToast('已下载 Magpie 脱敏快照', 'success');
  };

  if (loading && !stats) {
    return (
      <div className="page-view">
        <div className="page-header">
          <h1 className="page-title">{t('admin.overview.title')}</h1>
        </div>
        <div className="stats-grid">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="skeleton" style={{ height: 118 }} />
          ))}
        </div>
        <div className="skeleton" style={{ height: 240 }} />
      </div>
    );
  }

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('admin.overview.title')}</h1>
          <p className="page-subtitle">{t('admin.overview.subtitle')}</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className={`btn btn-secondary btn-sm ${props.autoRefresh ? 'btn-live-on' : ''}`}
            onClick={() => props.onToggleAutoRefresh(!props.autoRefresh)}
            title={
              isEn
                ? 'Silently refresh live telemetry every 10s'
                : '每 10 秒静默刷新实时状态'
            }
          >
            <span className={`inline-dot ${props.autoRefresh ? 'on' : ''}`} />
            {props.autoRefresh
              ? t('admin.overview.autoRefreshOn')
              : t('admin.overview.autoRefreshOff')}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void openMagpieModal()}
            title={
              isEn
                ? 'Export anonymized snapshot for Magpie'
                : '导出脱敏快照同步到 Magpie 看板'
            }
          >
            <Share2 size={13} strokeWidth={1.8} />
            {isEn ? 'Magpie Snapshot' : 'Magpie 快照'}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={props.onOpenPlayground}
          >
            <Play size={13} strokeWidth={2} />
            试跑路由
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              props.onRefresh();
              void loadTrends(trendsDays, todayRequests ?? 0);
              void loadLedgerSummary(ledgerDays);
              if (breakdownTab === 'diagnostics') {
                void loadDiagnostics(trendsDays, todayRequests ?? 0);
              } else {
                lastDiagFetchRef.current = null;
              }
            }}
            disabled={refreshing}
          >
            <RefreshCw
              size={14}
              strokeWidth={1.7}
              className={refreshing ? 'icon-spin' : ''}
            />
            刷新
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => props.onNavigate('channels')}
          >
            管理渠道
            <ArrowUpRight size={14} strokeWidth={1.7} />
          </button>
        </div>
      </div>

      <OverviewStatsCards
        stats={stats}
        credits={props.credits}
        hasKeys={props.hasKeys}
        ledgerDays={ledgerDays}
        onChangeLedgerDays={setLedgerDays}
        ledgerSummary={ledgerSummary}
        ledgerLoading={ledgerLoading}
        ledgerError={ledgerError}
        onRetryLedger={() => void loadLedgerSummary(ledgerDays)}
        onNavigate={props.onNavigate}
      />

      <div className="two-col">
        <OverviewTrendChartCard
          stats={stats}
          trends={trends}
          trendsLoading={trendsLoading}
          chartRange={chartRange}
          onChangeRange={handleRangeChange}
        />

        <OverviewChannelsTable
          stats={stats}
          channels={props.channels}
          onRefresh={props.onRefresh}
          onNavigate={props.onNavigate}
          onToast={props.onToast}
        />
      </div>

      <BreakdownRankingCard
        trends={trends}
        trendsDays={trendsDays}
        breakdownTab={breakdownTab}
        onChangeBreakdownTab={setBreakdownTab}
        diagnostics={diagnostics}
        diagLoading={diagLoading}
        diagError={diagError}
        onRetryDiagnostics={() =>
          void loadDiagnostics(trendsDays, todayRequests ?? 0)
        }
        onNavigate={props.onNavigate}
      />

      <BudgetCenterSection trends={trends} trendsLoading={trendsLoading} />

      <OverviewRecentErrorsCard stats={stats} onNavigate={props.onNavigate} />

      <Modal
        open={magpieOpen}
        title="Magpie 脱敏看板快照"
        onClose={() => setMagpieOpen(false)}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="stat-meta" style={{ margin: 0 }}>
            已自动剔除所有 API Key、Webhook URL 与聊天明文。可一键写入本机工作区供
            Magpie 看板直接读取，也可复制或下载 JSON 手动同步。
          </div>

          {magpieSyncedPath && (
            <div className="delivery-status-bar ok tabular">
              已同步至 <code className="mono">{magpieSyncedPath}</code>，在
              Magpie 看板点击「一键从本机同步」即可刷新。
            </div>
          )}

          {magpieLoading ? (
            <div className="skeleton" style={{ height: 180 }} />
          ) : (
            <pre className="report-preview-box mono" style={{ maxHeight: 260 }}>
              {magpieJson}
            </pre>
          )}

          <div className="modal-footer" style={{ marginTop: 4 }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleDownloadMagpie}
              disabled={!magpieJson}
            >
              <Download size={14} strokeWidth={1.7} />
              下载 JSON
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void handleCopyMagpie()}
              disabled={!magpieJson}
            >
              {magpieCopied ? (
                <Check size={14} strokeWidth={2} />
              ) : (
                <Copy size={14} strokeWidth={1.7} />
              )}
              {magpieCopied ? '已复制' : '复制 JSON'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleSyncMagpieToDisk()}
              disabled={magpieSyncing}
            >
              {magpieSyncing ? (
                <span className="spinner" />
              ) : (
                <Save size={14} strokeWidth={1.8} />
              )}
              写入本机快照
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
