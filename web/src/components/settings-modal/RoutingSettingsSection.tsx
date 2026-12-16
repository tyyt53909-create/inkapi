import { Gauge, Wallet } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, type SystemSettings } from '../../api';
import { ToggleSwitch } from '../UiPrimitives';

export function RoutingSettingsSection(props: {
  settings: SystemSettings;
  onSettingsUpdated: (next: SystemSettings) => void;
  onClose: () => void;
  onUpdated: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { settings } = props;

  const [publicModelId, setPublicModelId] = useState(settings.publicModelId);
  const [aliasesText, setAliasesText] = useState(
    settings.modelAliases.join(', '),
  );
  const [mapClaudeModels, setMapClaudeModels] = useState(
    settings.mapClaudeModels,
  );
  const [stickyTtlStr, setStickyTtlStr] = useState(
    String(settings.stickyTtlSeconds),
  );
  const [maxAttemptsStr, setMaxAttemptsStr] = useState(
    String(settings.maxFailoverAttempts),
  );
  const [firstByteStr, setFirstByteStr] = useState(
    String(settings.firstByteTimeoutMs),
  );
  const [streamTimeoutStr, setStreamTimeoutStr] = useState(
    String(settings.streamTimeoutMs),
  );
  const [retentionStr, setRetentionStr] = useState(
    String(settings.logRetentionDays),
  );
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // P95 adaptive weight routing settings
  const [adaptiveEnabled, setAdaptiveEnabled] = useState(
    settings.adaptiveRouting?.enabled ?? true,
  );
  const [adaptiveSlowP95Str, setAdaptiveSlowP95Str] = useState(
    String(settings.adaptiveRouting?.slowP95Ms ?? 3500),
  );
  const [adaptiveMinSamplesStr, setAdaptiveMinSamplesStr] = useState(
    String(settings.adaptiveRouting?.minSamples ?? 5),
  );
  const [adaptiveMinFactorStr, setAdaptiveMinFactorStr] = useState(
    String(settings.adaptiveRouting?.minWeightFactor ?? 0.25),
  );
  const [savingAdaptive, setSavingAdaptive] = useState(false);
  const [adaptiveError, setAdaptiveError] = useState('');

  // Relay quota & exchange rate settings
  const [usdToCnyRateStr, setUsdToCnyRateStr] = useState(
    String(settings.relayQuota?.usdToCnyRate ?? 7.2),
  );
  const [publicQuotaPageEnabled, setPublicQuotaPageEnabled] = useState(
    Boolean(settings.relayQuota?.publicQuotaPageEnabled ?? true),
  );
  const [exposeUpstreamPoolByDefault, setExposeUpstreamPoolByDefault] =
    useState(Boolean(settings.relayQuota?.exposeUpstreamPoolByDefault ?? true));
  const [savingRelayQuota, setSavingRelayQuota] = useState(false);
  const [relayQuotaError, setRelayQuotaError] = useState('');

  useEffect(() => {
    setPublicModelId(settings.publicModelId);
    setAliasesText(settings.modelAliases.join(', '));
    setMapClaudeModels(settings.mapClaudeModels);
    setStickyTtlStr(String(settings.stickyTtlSeconds));
    setMaxAttemptsStr(String(settings.maxFailoverAttempts));
    setFirstByteStr(String(settings.firstByteTimeoutMs));
    setStreamTimeoutStr(String(settings.streamTimeoutMs));
    setRetentionStr(String(settings.logRetentionDays));
    if (settings.adaptiveRouting) {
      setAdaptiveEnabled(settings.adaptiveRouting.enabled);
      setAdaptiveSlowP95Str(String(settings.adaptiveRouting.slowP95Ms));
      setAdaptiveMinSamplesStr(String(settings.adaptiveRouting.minSamples));
      setAdaptiveMinFactorStr(String(settings.adaptiveRouting.minWeightFactor));
    }
    if (settings.relayQuota) {
      setUsdToCnyRateStr(String(settings.relayQuota.usdToCnyRate ?? 7.2));
      setPublicQuotaPageEnabled(
        Boolean(settings.relayQuota.publicQuotaPageEnabled),
      );
      setExposeUpstreamPoolByDefault(
        Boolean(settings.relayQuota.exposeUpstreamPoolByDefault),
      );
    }
  }, [settings]);

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const stickyTtl = Number(stickyTtlStr.trim());
    const maxAttempts = Number(maxAttemptsStr.trim());
    const firstByte = Number(firstByteStr.trim());
    const streamTimeout = Number(streamTimeoutStr.trim());
    const retention = Number(retentionStr.trim());

    if (!publicModelId.trim()) {
      setErrorMsg('对外公开模型名不能为空');
      return;
    }
    if (!Number.isInteger(stickyTtl) || stickyTtl < 0 || stickyTtl > 86400) {
      setErrorMsg('会话粘性时长需为 0–86400 秒');
      return;
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
      setErrorMsg('最多切源次数需为 1–10');
      return;
    }
    if (
      !Number.isInteger(firstByte) ||
      firstByte < 3000 ||
      firstByte > 300000
    ) {
      setErrorMsg('首字超时需为 3000–300000 毫秒');
      return;
    }
    if (
      !Number.isInteger(streamTimeout) ||
      streamTimeout < 10000 ||
      streamTimeout > 3600000
    ) {
      setErrorMsg('流式空闲超时需为 10000–3600000 毫秒');
      return;
    }
    if (!Number.isInteger(retention) || retention < 1 || retention > 365) {
      setErrorMsg('日志保留天数需为 1–365 天');
      return;
    }

    setSaving(true);
    try {
      const aliases = aliasesText
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.updateSettings({
        publicModelId: publicModelId.trim(),
        modelAliases: aliases,
        mapClaudeModels,
        stickyTtlSeconds: stickyTtl,
        maxFailoverAttempts: maxAttempts,
        firstByteTimeoutMs: firstByte,
        streamTimeoutMs: streamTimeout,
        logRetentionDays: retention,
      });
      props.onSettingsUpdated(res.settings);
      props.onToast('网关设置已保存', 'success');
      props.onUpdated();
      props.onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAdaptive = async () => {
    setAdaptiveError('');
    const slowP95Ms = Number(adaptiveSlowP95Str.trim());
    const minSamples = Number(adaptiveMinSamplesStr.trim());
    const minWeightFactor = Number(adaptiveMinFactorStr.trim());
    if (!Number.isInteger(slowP95Ms) || slowP95Ms < 500 || slowP95Ms > 30000) {
      setAdaptiveError('慢首字降权阈值需为 500–30000 毫秒');
      return;
    }
    if (!Number.isInteger(minSamples) || minSamples < 1 || minSamples > 60) {
      setAdaptiveError('最小样本数需为 1–60');
      return;
    }
    if (
      !Number.isFinite(minWeightFactor) ||
      minWeightFactor < 0.1 ||
      minWeightFactor > 0.9
    ) {
      setAdaptiveError('最低降权系数需为 0.1–0.9');
      return;
    }
    setSavingAdaptive(true);
    try {
      const res = await api.updateSettings({
        adaptiveRouting: {
          enabled: adaptiveEnabled,
          slowP95Ms,
          minSamples,
          minWeightFactor: Math.round(minWeightFactor * 100) / 100,
        },
      });
      props.onSettingsUpdated(res.settings);
      props.onToast('P95 自适应权重调度已保存', 'success');
      props.onUpdated();
    } catch (err) {
      setAdaptiveError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingAdaptive(false);
    }
  };

  const handleSaveRelayQuota = async () => {
    setRelayQuotaError('');
    const rate = Number(usdToCnyRateStr.trim());
    if (!Number.isFinite(rate) || rate < 1 || rate > 50) {
      setRelayQuotaError('USD → CNY 折算汇率需为 1–50 之间的数字');
      return;
    }
    setSavingRelayQuota(true);
    try {
      const res = await api.updateSettings({
        relayQuota: {
          usdToCnyRate: Math.round(rate * 1000) / 1000,
          publicQuotaPageEnabled,
          exposeUpstreamPoolByDefault,
        },
      });
      props.onSettingsUpdated(res.settings);
      if (res.settings.relayQuota) {
        setUsdToCnyRateStr(String(res.settings.relayQuota.usdToCnyRate));
        setPublicQuotaPageEnabled(
          res.settings.relayQuota.publicQuotaPageEnabled,
        );
        setExposeUpstreamPoolByDefault(
          res.settings.relayQuota.exposeUpstreamPoolByDefault,
        );
      }
      props.onToast('中转查额与汇率设置已保存', 'success');
      props.onUpdated();
    } catch (err) {
      setRelayQuotaError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingRelayQuota(false);
    }
  };

  return (
    <>
      <form onSubmit={handleSaveSettings}>
        <div className="form-grid">
          <div className="form-field full">
            <label className="form-label">对外公开模型名</label>
            <input
              className="input mono"
              value={publicModelId}
              onChange={(e) => setPublicModelId(e.target.value)}
              required
            />
          </div>

          <div className="form-field full">
            <label className="form-label">
              允许的模型别名（逗号分隔，支持 * 通配）
            </label>
            <input
              className="input mono"
              value={aliasesText}
              onChange={(e) => setAliasesText(e.target.value)}
              placeholder="deepseek-flash, deepseek-v4-flash"
            />
          </div>

          <div
            className="form-field full"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '4px 0',
            }}
          >
            <span className="form-label" style={{ color: 'var(--fg)' }}>
              自动映射 Claude 系列模型名（claude-*）
            </span>
            <ToggleSwitch
              checked={mapClaudeModels}
              onChange={setMapClaudeModels}
              ariaLabel="自动映射 Claude 模型"
            />
          </div>

          <div className="form-field">
            <label className="form-label">会话粘性时长（秒）</label>
            <input
              className="input tabular"
              type="number"
              min={0}
              max={86400}
              value={stickyTtlStr}
              onChange={(e) => setStickyTtlStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label">首字前最多切源次数</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={10}
              value={maxAttemptsStr}
              onChange={(e) => setMaxAttemptsStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label">首字超时（毫秒）</label>
            <input
              className="input tabular"
              type="number"
              min={3000}
              max={300000}
              value={firstByteStr}
              onChange={(e) => setFirstByteStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label">流式空闲超时（毫秒）</label>
            <input
              className="input tabular"
              type="number"
              min={10000}
              max={3600000}
              value={streamTimeoutStr}
              onChange={(e) => setStreamTimeoutStr(e.target.value)}
            />
          </div>

          <div className="form-field full">
            <label className="form-label">日志保留天数（自动定期清理）</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={365}
              value={retentionStr}
              onChange={(e) => setRetentionStr(e.target.value)}
            />
          </div>
        </div>

        {errorMsg && (
          <div className="field-error" style={{ marginTop: 12 }}>
            {errorMsg}
          </div>
        )}

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={props.onClose}
            disabled={saving}
          >
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving && <span className="spinner" />}
            保存设置
          </button>
        </div>
      </form>

      {/* P95 Adaptive Weight Routing */}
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
            <Gauge size={13} strokeWidth={1.8} />
            P95 延迟自适应权重调度（同 Tier 内自动避让慢渠道）
          </span>
          <ToggleSwitch
            checked={adaptiveEnabled}
            onChange={setAdaptiveEnabled}
            ariaLabel="开启 P95 自适应权重调度"
          />
        </div>

        <div className="form-grid">
          <div className="form-field">
            <label className="form-label">慢首字降权阈值（ms）</label>
            <input
              className="input tabular"
              type="number"
              min={500}
              max={30000}
              step={100}
              value={adaptiveSlowP95Str}
              onChange={(e) => setAdaptiveSlowP95Str(e.target.value)}
            />
          </div>
          <div className="form-field">
            <label className="form-label">触发最小样本数（近 30m）</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={60}
              value={adaptiveMinSamplesStr}
              onChange={(e) => setAdaptiveMinSamplesStr(e.target.value)}
            />
          </div>
          <div className="form-field full">
            <label className="form-label">
              最低降权系数（0.1–0.9，越小越避让）
            </label>
            <input
              className="input tabular"
              type="number"
              min={0.1}
              max={0.9}
              step={0.05}
              value={adaptiveMinFactorStr}
              onChange={(e) => setAdaptiveMinFactorStr(e.target.value)}
            />
          </div>
        </div>

        {adaptiveError && (
          <div className="field-error" style={{ marginTop: 8 }}>
            {adaptiveError}
          </div>
        )}

        <div
          className="flex-inline-wrap"
          style={{ justifyContent: 'flex-end', marginTop: 12 }}
        >
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleSaveAdaptive()}
            disabled={savingAdaptive}
          >
            {savingAdaptive && <span className="spinner" />}
            保存调度
          </button>
        </div>
      </div>

      {/* Relay quota & exchange rate */}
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
            <Wallet size={13} strokeWidth={1.8} />
            中转查额与汇率
          </span>
        </div>

        <div className="form-grid">
          <div className="form-field full">
            <label className="form-label">USD → CNY 折算汇率（1–50）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={1}
              max={50}
              value={usdToCnyRateStr}
              onChange={(e) => setUsdToCnyRateStr(e.target.value)}
              placeholder="7.2"
            />
          </div>

          <div
            className="form-field full"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '4px 0',
            }}
          >
            <span className="form-label" style={{ color: 'var(--fg)' }}>
              开放免登录自助查额页（/quota）
            </span>
            <ToggleSwitch
              checked={publicQuotaPageEnabled}
              onChange={setPublicQuotaPageEnabled}
              ariaLabel="开放免登录自助查额页"
            />
          </div>

          <div
            className="form-field full"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '4px 0',
            }}
          >
            <span className="form-label" style={{ color: 'var(--fg)' }}>
              新建子 Key 默认透出脱敏上游池余额
            </span>
            <ToggleSwitch
              checked={exposeUpstreamPoolByDefault}
              onChange={setExposeUpstreamPoolByDefault}
              ariaLabel="新建子 Key 默认透出脱敏上游池余额"
            />
          </div>
        </div>

        {relayQuotaError && (
          <div className="field-error" style={{ marginTop: 8 }}>
            {relayQuotaError}
          </div>
        )}

        <div
          className="flex-inline-wrap"
          style={{ justifyContent: 'flex-end', marginTop: 12 }}
        >
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleSaveRelayQuota()}
            disabled={savingRelayQuota}
          >
            {savingRelayQuota && <span className="spinner" />}
            保存查额设置
          </button>
        </div>
      </div>
    </>
  );
}
