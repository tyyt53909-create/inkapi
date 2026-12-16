import {
  Activity,
  Bell,
  CalendarClock,
  Check,
  Copy,
  Download,
  History,
  RefreshCw,
  Save,
  Send,
  Share2,
  Upload,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import {
  api,
  type ConfigImportResult,
  type SystemSettings,
  type WebhookDeliveryRecord,
  type WebhookProvider,
} from '../../api';
import { formatTimeShort } from '../../utils/format';
import { SegmentedControl, ToggleSwitch } from '../UiPrimitives';

const IMPORT_MODE_OPTIONS: Array<{
  value: 'merge' | 'replace';
  label: string;
}> = [
  { value: 'merge', label: '合并（保留已有 Key）' },
  { value: 'replace', label: '覆盖全部渠道' },
];

export function AlertAndBackupSection(props: {
  settings: SystemSettings;
  initialWebhookDelivery: WebhookDeliveryRecord | null;
  initialWebhookHistory: WebhookDeliveryRecord[];
  onSettingsUpdated: (next: SystemSettings) => void;
  onReloadSettings: () => Promise<void>;
  onUpdated: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { settings } = props;

  // Webhook alert settings
  const [whEnabled, setWhEnabled] = useState(Boolean(settings.webhook?.enabled));
  const [whProvider, setWhProvider] = useState<WebhookProvider>(
    settings.webhook?.provider ?? 'generic',
  );
  const [whUrl, setWhUrl] = useState(settings.webhook?.url ?? '');
  const [whChatId, setWhChatId] = useState(
    settings.webhook?.telegramChatId ?? '',
  );
  const [whIntervalStr, setWhIntervalStr] = useState(
    String(settings.webhook?.minIntervalSec ?? 600),
  );
  const [whAllUnavailable, setWhAllUnavailable] = useState(
    settings.webhook?.events.allUnavailable ?? true,
  );
  const [whFallbackTier, setWhFallbackTier] = useState(
    settings.webhook?.events.fallbackTier ?? true,
  );
  const [whChannelCooldown, setWhChannelCooldown] = useState(
    settings.webhook?.events.channelCooldown ?? false,
  );
  const [whQuotaGuard, setWhQuotaGuard] = useState(
    settings.webhook?.events.quotaGuard ?? true,
  );
  const [whBudgetAlert, setWhBudgetAlert] = useState(
    settings.webhook?.events.budgetAlert ?? true,
  );
  const [whChannelErrorRate, setWhChannelErrorRate] = useState(
    settings.webhook?.events.channelErrorRate ?? true,
  );
  const [whChannelQuarantined, setWhChannelQuarantined] = useState(
    settings.webhook?.events.channelQuarantined ?? true,
  );
  const [thKeyCostStr, setThKeyCostStr] = useState(
    settings.alertThresholds?.keyDailyCostCny !== null &&
      settings.alertThresholds?.keyDailyCostCny !== undefined
      ? String(settings.alertThresholds.keyDailyCostCny)
      : '',
  );
  const [thErrPctStr, setThErrPctStr] = useState(
    String(settings.alertThresholds?.channelErrorRatePercent ?? 25),
  );
  const [thErrWinStr, setThErrWinStr] = useState(
    String(settings.alertThresholds?.channelErrorWindowMin ?? 60),
  );
  const [thErrMinStr, setThErrMinStr] = useState(
    String(settings.alertThresholds?.channelErrorMinSamples ?? 10),
  );
  const [thSurgePctStr, setThSurgePctStr] = useState(
    String(settings.alertThresholds?.dailyCostSurgePct ?? 50),
  );
  const [savingWh, setSavingWh] = useState(false);
  const [testingWh, setTestingWh] = useState(false);
  const [whError, setWhError] = useState('');
  const [whDelivery, setWhDelivery] = useState<WebhookDeliveryRecord | null>(
    props.initialWebhookDelivery,
  );
  const [whHistory, setWhHistory] = useState<WebhookDeliveryRecord[]>(
    props.initialWebhookHistory,
  );
  const [showWhHistory, setShowWhHistory] = useState(false);

  // Daily health report settings
  const [dailyEnabled, setDailyEnabled] = useState(
    Boolean(settings.dailyReport?.enabled),
  );
  const [dailyTime, setDailyTime] = useState(
    settings.dailyReport?.timeHHMM || '09:00',
  );
  const [dailyLastSent, setDailyLastSent] = useState(
    settings.dailyReport?.lastSentDate || '',
  );
  const [savingDaily, setSavingDaily] = useState(false);
  const [sendingDaily, setSendingDaily] = useState(false);
  const [dailyPreview, setDailyPreview] = useState('');
  const [dailyError, setDailyError] = useState('');

  // Magpie snapshot auto-sync settings
  const [magpieSyncEnabled, setMagpieSyncEnabled] = useState(
    Boolean(settings.magpieSync?.enabled),
  );
  const [magpieSyncIntervalStr, setMagpieSyncIntervalStr] = useState(
    String(settings.magpieSync?.intervalMin || 15),
  );
  const [magpieLastSyncedAt, setMagpieLastSyncedAt] = useState<number | null>(
    settings.magpieSync?.lastSyncedAt ?? null,
  );
  const [savingMagpieSync, setSavingMagpieSync] = useState(false);
  const [syncingMagpieNow, setSyncingMagpieNow] = useState(false);
  const [magpieSyncError, setMagpieSyncError] = useState('');

  // Prometheus /metrics observability settings
  const [metricsEnabled, setMetricsEnabled] = useState(
    Boolean(settings.observability?.metricsEnabled),
  );
  const [metricsBearerToken, setMetricsBearerToken] = useState(
    settings.observability?.metricsBearerToken ?? '',
  );
  const [savingMetrics, setSavingMetrics] = useState(false);
  const [metricsError, setMetricsError] = useState('');
  const [copiedProm, setCopiedProm] = useState(false);

  // Config export / import
  const [exportWithSecrets, setExportWithSecrets] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [pendingBundle, setPendingBundle] = useState<unknown>(null);
  const [pendingFileName, setPendingFileName] = useState('');
  const [importPreview, setImportPreview] = useState<ConfigImportResult | null>(
    null,
  );
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setWhDelivery(props.initialWebhookDelivery);
    setWhHistory(props.initialWebhookHistory);
  }, [props.initialWebhookDelivery, props.initialWebhookHistory]);

  useEffect(() => {
    if (settings.webhook) {
      setWhEnabled(settings.webhook.enabled);
      setWhProvider(settings.webhook.provider);
      setWhUrl(settings.webhook.url);
      setWhChatId(settings.webhook.telegramChatId);
      setWhIntervalStr(String(settings.webhook.minIntervalSec));
      setWhAllUnavailable(settings.webhook.events.allUnavailable);
      setWhFallbackTier(settings.webhook.events.fallbackTier);
      setWhChannelCooldown(settings.webhook.events.channelCooldown);
      setWhQuotaGuard(settings.webhook.events.quotaGuard);
      setWhBudgetAlert(settings.webhook.events.budgetAlert ?? true);
      setWhChannelErrorRate(settings.webhook.events.channelErrorRate ?? true);
      setWhChannelQuarantined(
        settings.webhook.events.channelQuarantined ?? true,
      );
    }
    if (settings.alertThresholds) {
      setThKeyCostStr(
        settings.alertThresholds.keyDailyCostCny !== null
          ? String(settings.alertThresholds.keyDailyCostCny)
          : '',
      );
      setThErrPctStr(String(settings.alertThresholds.channelErrorRatePercent));
      setThErrWinStr(String(settings.alertThresholds.channelErrorWindowMin));
      setThErrMinStr(String(settings.alertThresholds.channelErrorMinSamples));
      setThSurgePctStr(String(settings.alertThresholds.dailyCostSurgePct ?? 50));
    }
    if (settings.dailyReport) {
      setDailyEnabled(settings.dailyReport.enabled);
      setDailyTime(settings.dailyReport.timeHHMM || '09:00');
      setDailyLastSent(settings.dailyReport.lastSentDate || '');
    }
    if (settings.magpieSync) {
      setMagpieSyncEnabled(settings.magpieSync.enabled);
      setMagpieSyncIntervalStr(String(settings.magpieSync.intervalMin || 15));
      setMagpieLastSyncedAt(settings.magpieSync.lastSyncedAt ?? null);
    }
    if (settings.observability) {
      setMetricsEnabled(Boolean(settings.observability.metricsEnabled));
      setMetricsBearerToken(settings.observability.metricsBearerToken ?? '');
    }
  }, [settings]);

  const handleSaveWebhook = async () => {
    setWhError('');
    const intervalSec = Number(whIntervalStr.trim());
    if (
      !Number.isInteger(intervalSec) ||
      intervalSec < 10 ||
      intervalSec > 86400
    ) {
      setWhError('防抖静默间隔需为 10–86400 秒');
      return;
    }
    if (whEnabled && !/^https?:\/\//i.test(whUrl.trim())) {
      setWhError('开启告警时请填写有效的 http:// 或 https:// Webhook URL');
      return;
    }
    if (whEnabled && whProvider === 'telegram' && !whChatId.trim()) {
      setWhError('Telegram 模式请填写 Chat ID');
      return;
    }
    const keyCostVal = thKeyCostStr.trim() ? Number(thKeyCostStr.trim()) : null;
    if (
      keyCostVal !== null &&
      (!Number.isFinite(keyCostVal) || keyCostVal <= 0 || keyCostVal > 100000)
    ) {
      setWhError('全局子 Key 日预算预警需为大于 0 的数字');
      return;
    }
    const errPct = Number(thErrPctStr.trim());
    const errWin = Number(thErrWinStr.trim());
    const errMin = Number(thErrMinStr.trim());
    if (!Number.isInteger(errPct) || errPct < 1 || errPct > 100) {
      setWhError('渠道错误率阈值需为 1–100%');
      return;
    }
    if (!Number.isInteger(errWin) || errWin < 5 || errWin > 1440) {
      setWhError('错误率统计窗口需为 5–1440 分钟');
      return;
    }
    if (!Number.isInteger(errMin) || errMin < 1 || errMin > 10000) {
      setWhError('最小样本数需为 1–10000');
      return;
    }
    const surgePct = Number(thSurgePctStr.trim());
    if (!Number.isFinite(surgePct) || surgePct < 1 || surgePct > 1000) {
      setWhError('日费用环比阈值需为 1–1000%');
      return;
    }

    setSavingWh(true);
    try {
      const res = await api.updateSettings({
        webhook: {
          enabled: whEnabled,
          provider: whProvider,
          url: whUrl.trim(),
          telegramChatId: whChatId.trim(),
          minIntervalSec: intervalSec,
          events: {
            allUnavailable: whAllUnavailable,
            fallbackTier: whFallbackTier,
            channelCooldown: whChannelCooldown,
            quotaGuard: whQuotaGuard,
            budgetAlert: whBudgetAlert,
            channelErrorRate: whChannelErrorRate,
            channelQuarantined: whChannelQuarantined,
          },
        },
        alertThresholds: {
          keyDailyCostCny:
            keyCostVal !== null ? Math.round(keyCostVal * 100) / 100 : null,
          channelErrorRatePercent: errPct,
          channelErrorWindowMin: errWin,
          channelErrorMinSamples: errMin,
          dailyCostSurgePct: Math.round(surgePct * 10) / 10,
        },
      });
      props.onSettingsUpdated(res.settings);
      if (res.webhookDelivery !== undefined) {
        setWhDelivery(res.webhookDelivery);
      }
      if (res.webhookDeliveryHistory) {
        setWhHistory(res.webhookDeliveryHistory);
      }
      props.onToast('告警与阈值设置已保存', 'success');
    } catch (err) {
      setWhError(err instanceof Error ? err.message : '保存告警设置失败');
    } finally {
      setSavingWh(false);
    }
  };

  const handleTestWebhook = async () => {
    setWhError('');
    setTestingWh(true);
    try {
      const res = await api.testWebhook({
        provider: whProvider,
        url: whUrl.trim(),
        telegramChatId: whChatId.trim(),
      });
      if (res.webhookDelivery !== undefined) {
        setWhDelivery(res.webhookDelivery);
      }
      if (res.webhookDeliveryHistory) {
        setWhHistory(res.webhookDeliveryHistory);
      }
      if (res.ok) {
        props.onToast(`测试通知发送成功 (${res.latencyMs}ms)`, 'success');
      } else {
        setWhError(res.error || `发送失败 (HTTP ${res.statusCode})`);
      }
    } catch (err) {
      setWhError(err instanceof Error ? err.message : '发送测试通知失败');
    } finally {
      setTestingWh(false);
    }
  };

  const handleSaveDailyReport = async () => {
    setDailyError('');
    const hhmm = dailyTime.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) {
      setDailyError('触发时刻格式需为 HH:MM（如 09:00）');
      return;
    }
    setSavingDaily(true);
    try {
      const res = await api.updateSettings({
        dailyReport: {
          enabled: dailyEnabled,
          timeHHMM: hhmm,
          lastSentDate: dailyLastSent,
        },
      });
      props.onSettingsUpdated(res.settings);
      props.onToast('每日巡检日报设置已保存', 'success');
    } catch (err) {
      setDailyError(err instanceof Error ? err.message : '保存日报设置失败');
    } finally {
      setSavingDaily(false);
    }
  };

  const handleSendDailyReport = async (dryRun: boolean) => {
    setDailyError('');
    setSendingDaily(true);
    try {
      const res = await api.sendDailyReport(dryRun);
      if (res.webhookDelivery !== undefined) {
        setWhDelivery(res.webhookDelivery);
      }
      if (res.webhookDeliveryHistory) {
        setWhHistory(res.webhookDeliveryHistory);
      }
      setDailyPreview(`${res.summary.title}\n${res.summary.message}`);
      if (dryRun) {
        props.onToast('已生成日报预览', 'info');
      } else if (res.ok) {
        props.onToast(`巡检日报发送成功 (${res.latencyMs ?? 0}ms)`, 'success');
      } else {
        setDailyError(res.error || `发送失败 (HTTP ${res.statusCode ?? 0})`);
      }
    } catch (err) {
      setDailyError(err instanceof Error ? err.message : '发送巡检日报失败');
    } finally {
      setSendingDaily(false);
    }
  };

  const handleSaveMagpieSync = async () => {
    setMagpieSyncError('');
    const intervalMin = Number(magpieSyncIntervalStr.trim());
    if (
      !Number.isInteger(intervalMin) ||
      intervalMin < 1 ||
      intervalMin > 1440
    ) {
      setMagpieSyncError('自动同步间隔需为 1–1440 分钟');
      return;
    }
    setSavingMagpieSync(true);
    try {
      const res = await api.updateSettings({
        magpieSync: {
          enabled: magpieSyncEnabled,
          intervalMin,
          lastSyncedAt: magpieLastSyncedAt,
        },
      });
      props.onSettingsUpdated(res.settings);
      setMagpieLastSyncedAt(res.settings.magpieSync?.lastSyncedAt ?? null);
      props.onToast('Magpie 快照同步设置已保存', 'success');
    } catch (err) {
      setMagpieSyncError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingMagpieSync(false);
    }
  };

  const handleSyncMagpieNow = async () => {
    setMagpieSyncError('');
    setSyncingMagpieNow(true);
    try {
      const res = await api.syncMagpieSnapshot();
      setMagpieLastSyncedAt(res.syncedAt);
      props.onToast(`已写入 ${res.relativePath}`, 'success');
    } catch (err) {
      setMagpieSyncError(err instanceof Error ? err.message : '同步落盘失败');
    } finally {
      setSyncingMagpieNow(false);
    }
  };

  const generateMetricsToken = () => {
    const bytes = new Uint8Array(18);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    const hex = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    setMetricsBearerToken(`fs-prom-${hex}`);
  };

  const handleSaveObservability = async () => {
    setMetricsError('');
    const cleanToken = metricsBearerToken.trim();
    if (metricsEnabled && cleanToken.length > 0 && cleanToken.length < 8) {
      setMetricsError('Bearer Token 长度至少 8 位');
      return;
    }
    setSavingMetrics(true);
    try {
      const res = await api.updateSettings({
        observability: {
          metricsEnabled,
          metricsBearerToken: cleanToken,
        },
      });
      props.onSettingsUpdated(res.settings);
      props.onToast('Prometheus 指标设置已保存', 'success');
    } catch (err) {
      setMetricsError(err instanceof Error ? err.message : '保存指标设置失败');
    } finally {
      setSavingMetrics(false);
    }
  };

  const promHost =
    typeof window !== 'undefined' ? window.location.host : '127.0.0.1:3456';
  const promScheme =
    typeof window !== 'undefined' && window.location.protocol === 'https:'
      ? 'https'
      : 'http';
  const promSnippet = `scrape_configs:
  - job_name: 'flash-studio'
    scheme: '${promScheme}'
    metrics_path: '/metrics'${
      metricsBearerToken.trim()
        ? `\n    authorization:\n      credentials: '${metricsBearerToken.trim()}'`
        : ''
    }
    static_configs:
      - targets: ['${promHost}']`;

  const copyPromSnippet = async () => {
    try {
      await navigator.clipboard.writeText(promSnippet);
      setCopiedProm(true);
      props.onToast('已复制 prometheus.yml 抓取片段', 'success');
      window.setTimeout(() => setCopiedProm(false), 1600);
    } catch {
      props.onToast('复制失败', 'error');
    }
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const bundle = await api.exportConfig(exportWithSecrets);
      const blob = new Blob([JSON.stringify(bundle, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `flash-studio-config-${stamp}${exportWithSecrets ? '-full' : '-redacted'}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      props.onToast(
        exportWithSecrets ? '已导出完整迁移配置' : '已导出脱敏配置',
        'success',
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '导出失败', 'error');
    } finally {
      setExporting(false);
    }
  };

  const previewBundle = useCallback(
    async (bundleObj: unknown, mode: 'merge' | 'replace') => {
      setImportError('');
      try {
        const res = await api.importConfig({
          mode,
          dryRun: true,
          bundle: bundleObj,
        });
        setImportPreview(res);
      } catch (err) {
        setImportPreview(null);
        setImportError(err instanceof Error ? err.message : '配置校验失败');
      }
    },
    [],
  );

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportError('');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      setPendingBundle(parsed);
      setPendingFileName(file.name);
      await previewBundle(parsed, importMode);
    } catch {
      setPendingBundle(null);
      setPendingFileName('');
      setImportPreview(null);
      setImportError('文件不是有效的 JSON 配置');
    }
  };

  const handleModeChange = (next: 'merge' | 'replace') => {
    setImportMode(next);
    if (pendingBundle) {
      void previewBundle(pendingBundle, next);
    }
  };

  const handleApplyImport = async () => {
    if (!pendingBundle) return;
    setImporting(true);
    setImportError('');
    try {
      const res = await api.importConfig({
        mode: importMode,
        dryRun: false,
        bundle: pendingBundle,
      });
      props.onToast(
        `导入完成：新增 ${res.summary.created ?? 0}，更新 ${res.summary.updated ?? 0}`,
        'success',
      );
      setPendingBundle(null);
      setPendingFileName('');
      setImportPreview(null);
      await props.onReloadSettings();
      props.onUpdated();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '导入失败');
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      {/* Webhook Alerting section */}
      <div className="section-divider">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 12,
          }}
        >
          <span
            className="form-label"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <Bell size={13} strokeWidth={1.8} />
            异常告警 Webhook
          </span>
          <ToggleSwitch
            checked={whEnabled}
            onChange={setWhEnabled}
            ariaLabel="开启异常告警 Webhook"
          />
        </div>

        <div className="form-grid">
          <div className="form-field">
            <label className="form-label">推送平台</label>
            <select
              className="select"
              value={whProvider}
              onChange={(e) => setWhProvider(e.target.value as WebhookProvider)}
            >
              <option value="feishu">飞书机器人</option>
              <option value="dingtalk">钉钉机器人</option>
              <option value="telegram">Telegram Bot</option>
              <option value="discord">Discord Webhook</option>
              <option value="generic">通用 JSON Webhook</option>
            </select>
          </div>

          <div className="form-field">
            <label className="form-label">同事件静默防抖（秒）</label>
            <input
              className="input tabular"
              type="number"
              min={10}
              max={86400}
              value={whIntervalStr}
              onChange={(e) => setWhIntervalStr(e.target.value)}
            />
          </div>

          <div className="form-field full">
            <label className="form-label">Webhook URL</label>
            <input
              className="input mono"
              value={whUrl}
              onChange={(e) => setWhUrl(e.target.value)}
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
            />
          </div>

          {whProvider === 'telegram' && (
            <div className="form-field full">
              <label className="form-label">Telegram Chat ID</label>
              <input
                className="input mono"
                value={whChatId}
                onChange={(e) => setWhChatId(e.target.value)}
                placeholder="例如：-1001234567890"
              />
            </div>
          )}

          <div className="form-field full">
            <label className="form-label">触发事件</label>
            <div className="chip-row">
              <button
                type="button"
                className={`chip ${whAllUnavailable ? 'selected' : ''}`}
                style={{ height: 28, fontSize: 12 }}
                onClick={() => setWhAllUnavailable((v) => !v)}
              >
                {whAllUnavailable && <Check size={12} strokeWidth={2} />}
                全池不可用
              </button>
              <button
                type="button"
                className={`chip ${whFallbackTier ? 'selected' : ''}`}
                style={{ height: 28, fontSize: 12 }}
                onClick={() => setWhFallbackTier((v) => !v)}
              >
                {whFallbackTier && <Check size={12} strokeWidth={2} />}
                切入按量兜底
              </button>
              <button
                type="button"
                className={`chip ${whQuotaGuard ? 'selected' : ''}`}
                style={{ height: 28, fontSize: 12 }}
                onClick={() => setWhQuotaGuard((v) => !v)}
              >
                {whQuotaGuard && <Check size={12} strokeWidth={2} />}
                水位触发保护
              </button>
              <button
                type="button"
                className={`chip ${whChannelCooldown ? 'selected' : ''}`}
                style={{ height: 28, fontSize: 12 }}
                onClick={() => setWhChannelCooldown((v) => !v)}
              >
                {whChannelCooldown && <Check size={12} strokeWidth={2} />}
                单渠道冷却
              </button>
              <button
                type="button"
                className={`chip ${whBudgetAlert ? 'selected' : ''}`}
                style={{ height: 28, fontSize: 12 }}
                onClick={() => setWhBudgetAlert((v) => !v)}
              >
                {whBudgetAlert && <Check size={12} strokeWidth={2} />}
                子 Key 日预算预警
              </button>
              <button
                type="button"
                className={`chip ${whChannelErrorRate ? 'selected' : ''}`}
                style={{ height: 28, fontSize: 12 }}
                onClick={() => setWhChannelErrorRate((v) => !v)}
              >
                {whChannelErrorRate && <Check size={12} strokeWidth={2} />}
                渠道错误率偏高
              </button>
              <button
                type="button"
                className={`chip ${whChannelQuarantined ? 'selected' : ''}`}
                style={{ height: 28, fontSize: 12 }}
                onClick={() => setWhChannelQuarantined((v) => !v)}
              >
                {whChannelQuarantined && <Check size={12} strokeWidth={2} />}
                订阅渠道被隔离（风控封禁 / 凭证失效移入小黑屋）
              </button>
            </div>
          </div>

          <div className="form-field">
            <label className="form-label">
              全局子 Key 日预算预警（¥，留空关闭）
            </label>
            <input
              className="input tabular"
              type="number"
              step="0.5"
              min={0.1}
              max={100000}
              value={thKeyCostStr}
              onChange={(e) => setThKeyCostStr(e.target.value)}
              placeholder="例如：15"
            />
          </div>

          <div className="form-field">
            <label className="form-label">渠道错误率预警阈值（%）</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={100}
              value={thErrPctStr}
              onChange={(e) => setThErrPctStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label">错误率统计窗口（分钟）</label>
            <input
              className="input tabular"
              type="number"
              min={5}
              max={1440}
              value={thErrWinStr}
              onChange={(e) => setThErrWinStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label">错误率最小样本数（次）</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={10000}
              value={thErrMinStr}
              onChange={(e) => setThErrMinStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label">全站日费用环比预警阈值（%）</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={1000}
              value={thSurgePctStr}
              onChange={(e) => setThSurgePctStr(e.target.value)}
              placeholder="例如：50"
            />
          </div>
        </div>

        {whDelivery && (
          <div
            className={`delivery-status-bar ${whDelivery.ok ? 'ok' : 'fail'}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <span className="tabular">
              最近投递（{formatTimeShort(whDelivery.at)} · {whDelivery.title}）：
              {whDelivery.ok
                ? `成功 (${whDelivery.latencyMs}ms)`
                : whDelivery.error || `HTTP ${whDelivery.statusCode}`}
            </span>
            {whHistory.length > 1 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                onClick={() => setShowWhHistory((v) => !v)}
              >
                <History size={12} strokeWidth={1.8} />
                {showWhHistory ? '收起记录' : `最近 ${whHistory.length} 条`}
              </button>
            )}
          </div>
        )}

        {showWhHistory && whHistory.length > 0 && (
          <div className="delivery-history-list tabular">
            {whHistory.map((item, idx) => (
              <div
                key={`${item.at}-${idx}`}
                className="delivery-history-item"
              >
                <span className="delivery-history-time">
                  {formatTimeShort(item.at)}
                </span>
                <span className="delivery-history-title" title={item.title}>
                  {item.title || item.event}
                </span>
                <span
                  className={`delivery-history-res ${item.ok ? 'ok' : 'fail'}`}
                  title={item.error || undefined}
                >
                  {item.ok
                    ? `OK · ${item.latencyMs}ms`
                    : item.error || `HTTP ${item.statusCode}`}
                </span>
              </div>
            ))}
          </div>
        )}

        {whError && (
          <div className="field-error" style={{ marginTop: 8 }}>
            {whError}
          </div>
        )}

        <div
          className="flex-inline-wrap"
          style={{ justifyContent: 'flex-end', marginTop: 12, gap: 8 }}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleTestWebhook()}
            disabled={testingWh || !whUrl.trim()}
          >
            {testingWh ? (
              <span className="spinner" />
            ) : (
              <Send size={12} strokeWidth={1.8} />
            )}
            发送测试通知
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleSaveWebhook()}
            disabled={savingWh}
          >
            {savingWh && <span className="spinner" />}
            保存告警
          </button>
        </div>
      </div>

      {/* Daily scheduled health digest */}
      <div className="section-divider">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 12,
          }}
        >
          <span
            className="form-label"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <CalendarClock size={13} strokeWidth={1.8} />
            每日定时巡检日报（复用上方 Webhook）
          </span>
          <ToggleSwitch
            checked={dailyEnabled}
            onChange={setDailyEnabled}
            ariaLabel="开启每日定时巡检日报"
          />
        </div>

        <div className="form-grid">
          <div className="form-field">
            <label className="form-label">北京时间推送时刻（HH:MM）</label>
            <input
              className="input mono tabular"
              value={dailyTime}
              onChange={(e) => setDailyTime(e.target.value)}
              placeholder="09:00"
            />
          </div>
          <div className="form-field">
            <label className="form-label">最近自动推送日期</label>
            <div
              className="input tabular"
              style={{
                display: 'flex',
                alignItems: 'center',
                color: 'var(--muted)',
              }}
            >
              {dailyLastSent || '尚未自动推送'}
            </div>
          </div>
        </div>

        {dailyPreview && (
          <pre className="report-preview-box mono">{dailyPreview}</pre>
        )}

        {dailyError && (
          <div className="field-error" style={{ marginTop: 8 }}>
            {dailyError}
          </div>
        )}

        <div
          className="flex-inline-wrap"
          style={{ justifyContent: 'flex-end', marginTop: 12, gap: 8 }}
        >
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void handleSendDailyReport(true)}
            disabled={sendingDaily}
          >
            预览内容
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleSendDailyReport(false)}
            disabled={sendingDaily || !whUrl.trim()}
          >
            {sendingDaily ? (
              <span className="spinner" />
            ) : (
              <Send size={12} strokeWidth={1.8} />
            )}
            立即发送日报
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleSaveDailyReport()}
            disabled={savingDaily}
          >
            {savingDaily && <span className="spinner" />}
            保存日报
          </button>
        </div>
      </div>

      {/* Magpie local snapshot auto-sync */}
      <div className="section-divider">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 12,
          }}
        >
          <span
            className="form-label"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <Share2 size={13} strokeWidth={1.8} />
            Magpie 脱敏快照自动落盘
          </span>
          <ToggleSwitch
            checked={magpieSyncEnabled}
            onChange={setMagpieSyncEnabled}
            ariaLabel="开启 Magpie 脱敏快照自动落盘"
          />
        </div>

        <div className="form-grid">
          <div className="form-field">
            <label className="form-label">自动刷新间隔（分钟）</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={1440}
              value={magpieSyncIntervalStr}
              onChange={(e) => setMagpieSyncIntervalStr(e.target.value)}
            />
          </div>
          <div className="form-field">
            <label className="form-label">最近落盘时间</label>
            <div
              className="input tabular"
              style={{
                display: 'flex',
                alignItems: 'center',
                color: 'var(--muted)',
              }}
            >
              {magpieLastSyncedAt
                ? formatTimeShort(magpieLastSyncedAt)
                : '尚未写入'}
            </div>
          </div>
        </div>

        {magpieSyncError && (
          <div className="field-error" style={{ marginTop: 8 }}>
            {magpieSyncError}
          </div>
        )}

        <div
          className="flex-inline-wrap"
          style={{ justifyContent: 'flex-end', marginTop: 12, gap: 8 }}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleSyncMagpieNow()}
            disabled={syncingMagpieNow}
          >
            {syncingMagpieNow ? (
              <span className="spinner" />
            ) : (
              <Save size={12} strokeWidth={1.8} />
            )}
            立即写入快照
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleSaveMagpieSync()}
            disabled={savingMagpieSync}
          >
            {savingMagpieSync && <span className="spinner" />}
            保存同步
          </button>
        </div>
      </div>

      {/* Prometheus /metrics observability */}
      <div className="section-divider">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <span className="form-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Activity size={13} strokeWidth={1.7} />
            Prometheus 指标暴露 (/metrics)
          </span>
          <ToggleSwitch checked={metricsEnabled} onChange={setMetricsEnabled} ariaLabel="开启 Prometheus /metrics 指标暴露" />
        </div>

        <div className="form-field full">
          <label className="form-label">Bearer Token（推荐设置，防公网裸奔）</label>
          <div className="input-row stack-mobile">
            <input
              className="input mono"
              value={metricsBearerToken}
              onChange={(e) => setMetricsBearerToken(e.target.value)}
              placeholder="点击右侧随机生成，或手动输入独立拉取凭证"
              maxLength={256}
            />
            <button type="button" className="btn btn-secondary btn-sm" style={{ height: 40, flexShrink: 0 }} onClick={generateMetricsToken}>
              <RefreshCw size={13} strokeWidth={1.65} />
              随机生成
            </button>
          </div>
        </div>

        <div style={{ marginTop: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <span className="stat-meta" style={{ margin: 0 }}>prometheus.yml 抓取片段</span>
            <button type="button" className="btn btn-ghost btn-sm" style={{ height: 26, fontSize: 12 }} onClick={() => void copyPromSnippet()}>
              {copiedProm ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.65} />}
              复制配置
            </button>
          </div>
          <pre className="report-preview-box mono" style={{ margin: 0 }}>{promSnippet}</pre>
        </div>

        {metricsError && <div className="field-error" style={{ marginTop: 8 }}>{metricsError}</div>}

        <div className="flex-inline-wrap" style={{ justifyContent: 'flex-end', marginTop: 12, gap: 8 }}>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleSaveObservability()} disabled={savingMetrics}>
            {savingMetrics && <span className="spinner" />}
            保存指标配置
          </button>
        </div>
      </div>

      {/* Config export & import for migration */}
      <div className="section-divider">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            marginBottom: 10,
          }}
        >
          <span className="form-label">配置导出 / 导入迁服</span>
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 12,
              color: 'var(--muted)',
              cursor: 'pointer',
            }}
          >
            <span>导出含明文 Key</span>
            <ToggleSwitch
              checked={exportWithSecrets}
              onChange={setExportWithSecrets}
              ariaLabel="导出包含明文 API Key"
            />
          </label>
        </div>

        <div className="flex-inline-wrap" style={{ gap: 10 }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleExport()}
            disabled={exporting}
          >
            {exporting ? (
              <span className="spinner" />
            ) : (
              <Download size={13} strokeWidth={1.7} />
            )}
            {exportWithSecrets ? '导出完整备份' : '导出脱敏配置'}
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={13} strokeWidth={1.7} />
            选择 JSON 导入
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => void handleFileChange(e)}
          />
        </div>

        {pendingBundle !== null && (
          <div className="preview-box">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
                marginBottom: 8,
              }}
            >
              <span className="mono" style={{ fontSize: 12 }}>
                {pendingFileName}
              </span>
              <SegmentedControl
                options={IMPORT_MODE_OPTIONS}
                value={importMode}
                onChange={handleModeChange}
              />
            </div>

            {importPreview && (
              <div className="tabular" style={{ lineHeight: 1.6 }}>
                将新增 <strong>{importPreview.summary.toCreate ?? 0}</strong>{' '}
                个渠道，更新{' '}
                <strong>{importPreview.summary.toUpdate ?? 0}</strong> 个
                {(importPreview.summary.toDelete ?? 0) > 0
                  ? `，删除 ${importPreview.summary.toDelete} 个旧渠道`
                  : ''}
                {importPreview.summary.preservedKeys > 0
                  ? `（保留 ${importPreview.summary.preservedKeys} 个本地 Key）`
                  : ''}
                {importPreview.summary.missingKeys > 0
                  ? `，${importPreview.summary.missingKeys} 个需后续补填 Key`
                  : ''}
                。
              </div>
            )}

            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                gap: 8,
                marginTop: 10,
              }}
            >
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setPendingBundle(null);
                  setPendingFileName('');
                  setImportPreview(null);
                  setImportError('');
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!importPreview || importing}
                onClick={() => void handleApplyImport()}
              >
                {importing && <span className="spinner" />}
                确认导入
              </button>
            </div>
          </div>
        )}

        {importError && (
          <div className="field-error" style={{ marginTop: 8 }}>
            {importError}
          </div>
        )}
      </div>
    </>
  );
}
