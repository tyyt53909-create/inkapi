import {
  Calculator,
  CheckCircle2,
  FlaskConical,
  Image as ImageIcon,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  api,
  formatApiError,
  formatTimeShort,
  type ChannelMediaProfileView,
  type MediaAdapterId,
  type MediaOperation,
  type MediaResponseFormatPolicy,
  type ProfileQuotePreviewResult,
} from '../../api';
import { ToggleSwitch } from '../UiPrimitives';

interface ProfileDraft {
  id: string;
  entryModel: string;
  upstreamModel: string;
  operation: MediaOperation;
  adapterId: MediaAdapterId;
  submitMode: 'sync' | 'native_async';
  sizesText: string;
  qualitiesText: string;
  maxBatchN: string;
  responseFormat: MediaResponseFormatPolicy;
  priceCny: string;
  allowedDomainsText: string;
  supportsMask: boolean;
  maskRequired: boolean;
  enabled: boolean;
}

function defaultDraft(defaultModel: string, providerPreset?: string): ProfileDraft {
  const cleanModel =
    defaultModel && defaultModel !== '*' ? defaultModel : 'flux-pro-1.1';
  const isSub2 = providerPreset === 'sub2api-relay';
  return {
    id: '',
    entryModel: cleanModel,
    upstreamModel: cleanModel,
    operation: 'image_generate',
    adapterId: isSub2 ? 'sub2api-images-async' : 'relay-images-sync',
    submitMode: 'sync',
    sizesText: '1024x1024, 1024x1792, 1792x1024',
    qualitiesText: 'standard, hd',
    maxBatchN: '4',
    responseFormat: 'b64_json',
    priceCny: '0.25',
    allowedDomainsText: '',
    supportsMask: false,
    maskRequired: false,
    enabled: true,
  };
}

function profileToDraft(p: ChannelMediaProfileView): ProfileDraft {
  const firstRate = p.pricing.specRates[0]?.unitAmount ?? 200_000;
  const cny = firstRate / 1_000_000;
  return {
    id: p.id,
    entryModel: p.entryModel,
    upstreamModel: p.upstreamModel,
    operation: p.operation,
    adapterId: p.adapterId,
    submitMode: p.submitModes.includes('native_async') ? 'native_async' : 'sync',
    sizesText: p.allowedSizes.join(', '),
    qualitiesText: p.allowedQualities.join(', '),
    maxBatchN: String(p.maxBatchN),
    responseFormat: p.defaultResponseFormat,
    priceCny: String(Number(cny.toFixed(4))),
    allowedDomainsText: p.allowedDownloadDomains.join(', '),
    supportsMask: Boolean(p.editSpec?.supportsMask),
    maskRequired: Boolean(p.editSpec?.maskRequired),
    enabled: p.enabled,
  };
}

function formatMicroCredits(micro: number): string {
  const val = micro / 10_000;
  if (Math.abs(val) < 0.0001) return '0';
  return Number(val.toFixed(4)).toString();
}

export function ChannelMediaSection(props: {
  channelId: string;
  providerPreset?: string;
  defaultModel?: string;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { channelId, providerPreset, defaultModel, onToast } = props;
  const [profiles, setProfiles] = useState<ChannelMediaProfileView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Create / Edit profile drawer-inline form
  const [editingDraft, setEditingDraft] = useState<ProfileDraft | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);

  // Pure quote preview state (zero outbound calls)
  const [quoteTarget, setQuoteTarget] = useState<ChannelMediaProfileView | null>(
    null,
  );
  const [quoteN, setQuoteN] = useState(1);
  const [quoteSize, setQuoteSize] = useState('1024x1024');
  const [quoteQuality, setQuoteQuality] = useState('standard');
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteResult, setQuoteResult] =
    useState<ProfileQuotePreviewResult | null>(null);

  // Budget-capped trial verification state
  const [trialTarget, setTrialTarget] = useState<ChannelMediaProfileView | null>(
    null,
  );
  const [trialMaxCostCny, setTrialMaxCostCny] = useState('0.50');
  const [trialRunning, setTrialRunning] = useState(false);
  const [pausingChannel, setPausingChannel] = useState(false);

  // Load purely from local DB — NEVER sends upstream inference on mount!
  const loadProfiles = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await api.listChannelMediaProfiles(channelId);
      setProfiles(res.profiles);
    } catch (err) {
      setLoadError(formatApiError(err, '加载媒体能力配置失败'));
    } finally {
      setLoading(false);
    }
  }, [channelId]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const anyEnabled = profiles.some((p) => p.enabled);

  const handleToggleChannelSales = async () => {
    setPausingChannel(true);
    try {
      await api.pauseMediaChannelSales(channelId, anyEnabled);
      onToast(
        anyEnabled ? '已暂停该渠道全部媒体能力售卖' : '已恢复该渠道媒体能力售卖',
        'success',
      );
      await loadProfiles();
    } catch (err) {
      onToast(formatApiError(err, '更新渠道售卖状态失败'), 'error');
    } finally {
      setPausingChannel(false);
    }
  };

  const handleToggleSingleProfile = async (
    p: ChannelMediaProfileView,
    nextEnabled: boolean,
  ) => {
    try {
      await api.saveChannelMediaProfile(channelId, {
        ...p,
        enabled: nextEnabled,
      });
      setProfiles((prev) =>
        prev.map((item) =>
          item.id === p.id ? { ...item, enabled: nextEnabled } : item,
        ),
      );
      onToast(nextEnabled ? '已启用该媒体能力' : '已停售该媒体能力', 'info');
    } catch (err) {
      onToast(formatApiError(err, '切换状态失败'), 'error');
    }
  };

  const handleSaveDraft = async () => {
    if (!editingDraft) return;
    const entryModel = editingDraft.entryModel.trim();
    const upstreamModel = editingDraft.upstreamModel.trim() || entryModel;
    const sizes = editingDraft.sizesText
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const qualities = editingDraft.qualitiesText
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const domains = editingDraft.allowedDomainsText
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const unitCny = Number(editingDraft.priceCny);
    const maxBatchN = Math.max(
      1,
      Math.min(10, Math.trunc(Number(editingDraft.maxBatchN) || 1)),
    );

    if (!entryModel) {
      onToast('请填写对外模型名', 'error');
      return;
    }
    if (sizes.length === 0 || qualities.length === 0) {
      onToast('请至少填写一种尺寸和一种画质', 'error');
      return;
    }
    if (!Number.isFinite(unitCny) || unitCny < 0) {
      onToast('请输入有效的单张价格（元）', 'error');
      return;
    }

    const unitMicroCny = Math.round(unitCny * 1_000_000);
    const specRates = sizes.flatMap((sz) =>
      qualities.map((q) => ({
        size: sz,
        quality: q,
        unitAmount: unitMicroCny,
      })),
    );

    setSavingProfile(true);
    try {
      await api.saveChannelMediaProfile(channelId, {
        ...(editingDraft.id ? { id: editingDraft.id } : {}),
        enabled: editingDraft.enabled,
        entryModel,
        upstreamModel,
        operation: editingDraft.operation,
        adapterId: editingDraft.adapterId,
        credentialGroup: 'default',
        submitModes:
          editingDraft.submitMode === 'native_async'
            ? ['native_async', 'sync']
            : ['sync'],
        supportsCancel: false,
        allowedSizes: sizes,
        allowedQualities: qualities,
        defaultSize: sizes[0],
        defaultQuality: qualities[0],
        autoSpecPolicy: 'pin_default',
        maxBatchN,
        partialDeliveryPolicy: 'by_delivered_units',
        supportedResponseFormats: [editingDraft.responseFormat],
        defaultResponseFormat: editingDraft.responseFormat,
        ...(editingDraft.operation === 'image_edit'
          ? {
              editSpec: {
                maxInputImages: 4,
                maxImageBytes: 8 * 1024 * 1024,
                maxTotalUploadBytes: 20 * 1024 * 1024,
                allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
                supportsMask: editingDraft.supportsMask,
                maskRequired: editingDraft.maskRequired,
                maskRequiresAlpha: true,
              },
            }
          : {}),
        allowedDownloadDomains: domains,
        pricing: {
          pricingVersion: 1,
          priceSource: 'cost_plus_multiplier',
          meteringMode: 'per_image',
          purchaseCurrency: 'CNY',
          purchaseFxMicroCnyPerUnit: 1_000_000,
          saleMultiplierMicro: 1_000_000,
          specRates,
        },
      });
      onToast('媒体能力配置已保存', 'success');
      setEditingDraft(null);
      await loadProfiles();
    } catch (err) {
      onToast(formatApiError(err, '保存媒体能力失败'), 'error');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleDeleteProfile = async (profileId: string) => {
    try {
      await api.deleteChannelMediaProfile(channelId, profileId);
      onToast('已移除该媒体能力', 'info');
      setProfiles((prev) => prev.filter((p) => p.id !== profileId));
      if (quoteTarget?.id === profileId) {
        setQuoteTarget(null);
        setQuoteResult(null);
      }
      if (trialTarget?.id === profileId) {
        setTrialTarget(null);
      }
    } catch (err) {
      onToast(formatApiError(err, '删除失败'), 'error');
    }
  };

  const handleRunQuote = async (
    p: ChannelMediaProfileView,
    n = quoteN,
    size = quoteSize,
    quality = quoteQuality,
  ) => {
    setQuoteLoading(true);
    try {
      const res = await api.quoteChannelMediaProfile(channelId, p.id, {
        n,
        size,
        quality,
        delivery: 'async',
      });
      setQuoteResult(res);
    } catch (err) {
      onToast(formatApiError(err, '试算失败'), 'error');
      setQuoteResult(null);
    } finally {
      setQuoteLoading(false);
    }
  };

  const handleRunTrial = async () => {
    if (!trialTarget) return;
    const maxCost = Number(trialMaxCostCny);
    if (!Number.isFinite(maxCost) || maxCost < 0 || maxCost > 20) {
      onToast('预算上限需在 ¥0 ~ ¥20 之间', 'error');
      return;
    }
    setTrialRunning(true);
    try {
      const res = await api.verifyChannelMediaProfileTrial(
        channelId,
        trialTarget.id,
        { maxCostCny: maxCost },
      );
      onToast(
        res.ok
          ? `试单通过：${res.reason}`
          : `试单未通过：${res.reason}`,
        res.ok ? 'success' : 'error',
      );
      await loadProfiles();
      setTrialTarget(null);
    } catch (err) {
      onToast(formatApiError(err, '试单失败'), 'error');
    } finally {
      setTrialRunning(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        <div>
          <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--fg)' }}>
            媒体能力与定价
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
            按模型与操作声明规格和单价，仅手动试单才发请求
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {profiles.length > 0 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleToggleChannelSales()}
              disabled={pausingChannel}
            >
              {anyEnabled ? (
                <PauseCircle size={13} strokeWidth={1.7} />
              ) : (
                <PlayCircle size={13} strokeWidth={1.7} />
              )}
              {anyEnabled ? '整渠停售' : '恢复售卖'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() =>
              setEditingDraft(defaultDraft(defaultModel ?? '', providerPreset))
            }
          >
            <Plus size={13} strokeWidth={1.8} />
            新增能力
          </button>
        </div>
      </div>

      {loading ? (
        <div className="skeleton" style={{ height: 84, borderRadius: 10 }} />
      ) : loadError ? (
        <div className="field-error" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span>{loadError}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void loadProfiles()}
          >
            <RefreshCw size={12} strokeWidth={1.7} />
            重试
          </button>
        </div>
      ) : profiles.length === 0 && !editingDraft ? (
        <div
          className="empty-state"
          style={{
            padding: '24px 12px',
            borderRadius: 'var(--radius-md)',
            border: '1px dashed var(--border-soft)',
          }}
        >
          <ImageIcon size={24} strokeWidth={1.5} color="var(--meta)" />
          <span>尚未配置媒体能力，点击「新增能力」添加文生图或图像编辑规格</span>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {profiles.map((p) => {
            const baseRate = p.pricing.specRates[0]?.unitAmount ?? 0;
            const unitYuan = (baseRate / 1_000_000).toFixed(4).replace(/\.?0+$/, '');
            return (
              <div
                key={p.id}
                style={{
                  padding: '12px 14px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-soft)',
                  background: 'var(--surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                    <span className="mono" style={{ fontWeight: 600, fontSize: 13 }}>
                      {p.entryModel}
                    </span>
                    <span className="pill">
                      {p.operation === 'image_edit' ? '图像编辑' : '文生图'}
                    </span>
                    <span className="pill">
                      {p.submitModes.includes('native_async')
                        ? 'Sub2API 原生异步'
                        : '同步直连/代等'}
                    </span>
                    <span
                      className={`pill ${
                        p.verifiedAt
                          ? 'pill-success'
                          : p.lastVerifiedStatus === 'failed'
                            ? 'pill-danger'
                            : ''
                      }`}
                    >
                      {p.verifiedAt ? (
                        <CheckCircle2 size={11} strokeWidth={1.8} />
                      ) : p.lastVerifiedStatus === 'failed' ? (
                        <XCircle size={11} strokeWidth={1.8} />
                      ) : null}
                      {p.verifiedAt
                        ? `已验证 · ${formatTimeShort(p.verifiedAt)}`
                        : '待验证'}
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="tabular" style={{ fontSize: 12.5, fontWeight: 600 }}>
                      ¥{unitYuan}/张
                    </span>
                    <ToggleSwitch
                      checked={p.enabled}
                      onChange={(v) => void handleToggleSingleProfile(p, v)}
                      ariaLabel={`启停 ${p.entryModel}`}
                    />
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 12,
                    fontSize: 12,
                    color: 'var(--muted)',
                  }}
                >
                  <span>规格：{p.allowedSizes.join(' / ')}</span>
                  <span>画质：{p.allowedQualities.join(' / ')}</span>
                  <span className="tabular">上限：{p.maxBatchN} 张</span>
                  <span>输出：{p.defaultResponseFormat}</span>
                  {p.lastVerifiedReason && (
                    <span style={{ color: p.lastVerifiedStatus === 'failed' ? 'var(--danger-text)' : 'var(--fg-2)' }}>
                      验证记录：{p.lastVerifiedReason}
                    </span>
                  )}
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      const sz = p.defaultSize ?? p.allowedSizes[0] ?? '1024x1024';
                      const q = p.defaultQuality ?? p.allowedQualities[0] ?? 'standard';
                      setQuoteTarget(p);
                      setQuoteN(1);
                      setQuoteSize(sz);
                      setQuoteQuality(q);
                      setTrialTarget(null);
                      void handleRunQuote(p, 1, sz, q);
                    }}
                  >
                    <Calculator size={12} strokeWidth={1.7} />
                    试算
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setTrialTarget(p);
                      setQuoteTarget(null);
                    }}
                  >
                    <FlaskConical size={12} strokeWidth={1.7} />
                    预算试单
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setEditingDraft(profileToDraft(p))}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ color: 'var(--danger-text)' }}
                    onClick={() => void handleDeleteProfile(p.id)}
                  >
                    <Trash2 size={12} strokeWidth={1.7} />
                    删除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {quoteTarget && (
        <div
          style={{
            padding: 14,
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--accent-border)',
            background: 'var(--bg)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 13 }}>
              价格试算 · <span className="mono">{quoteTarget.entryModel}</span>
            </strong>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setQuoteTarget(null);
                setQuoteResult(null);
              }}
            >
              关闭
            </button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <select
              className="select mono"
              style={{ width: 130, height: 34 }}
              value={quoteSize}
              onChange={(e) => {
                setQuoteSize(e.target.value);
                void handleRunQuote(quoteTarget, quoteN, e.target.value, quoteQuality);
              }}
            >
              {quoteTarget.allowedSizes.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <select
              className="select"
              style={{ width: 120, height: 34 }}
              value={quoteQuality}
              onChange={(e) => {
                setQuoteQuality(e.target.value);
                void handleRunQuote(quoteTarget, quoteN, quoteSize, e.target.value);
              }}
            >
              {quoteTarget.allowedQualities.map((q) => (
                <option key={q} value={q}>
                  {q}
                </option>
              ))}
            </select>
            <input
              type="number"
              className="input tabular"
              style={{ width: 78, height: 34 }}
              min={1}
              max={quoteTarget.maxBatchN}
              value={quoteN}
              onChange={(e) => {
                const nextN = Math.max(1, Math.min(quoteTarget.maxBatchN, Number(e.target.value) || 1));
                setQuoteN(nextN);
                void handleRunQuote(quoteTarget, nextN, quoteSize, quoteQuality);
              }}
            />
          </div>
          {quoteLoading ? (
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>试算中…</span>
          ) : quoteResult ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, fontSize: 12.5 }} className="tabular">
              <span>
                预冻结：
                <strong>
                  {formatMicroCredits(quoteResult.quote.reservedCreditsMicro)}{' '}
                  {quoteResult.unitName}
                </strong>
              </span>
              <span>
                预估实扣：
                <strong>
                  {formatMicroCredits(quoteResult.quote.estimatedSettledCreditsMicro)}{' '}
                  {quoteResult.unitName}
                </strong>
              </span>
              {quoteResult.quote.purchaseCostMicroCny !== null && (
                <span style={{ color: 'var(--muted)' }}>
                  参考成本：¥{(quoteResult.quote.purchaseCostMicroCny / 1_000_000).toFixed(4)}
                </span>
              )}
              <span style={{ color: 'var(--muted)' }}>
                路径：{quoteResult.executionStrategy}
              </span>
            </div>
          ) : null}
        </div>
      )}

      {trialTarget && (
        <div
          style={{
            padding: 14,
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--warn-border)',
            background: 'var(--bg)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 13 }}>
              受预算保护试单 · <span className="mono">{trialTarget.entryModel}</span>
            </strong>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setTrialTarget(null)}
            >
              取消
            </button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <label style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
              单次预算上限（元）
            </label>
            <input
              type="number"
              step="0.05"
              min="0"
              max="20"
              className="input tabular"
              style={{ width: 110, height: 34 }}
              value={trialMaxCostCny}
              onChange={(e) => setTrialMaxCostCny(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={trialRunning}
              onClick={() => void handleRunTrial()}
            >
              {trialRunning ? <span className="spinner" /> : <FlaskConical size={13} strokeWidth={1.7} />}
              执行单张试单
            </button>
          </div>
        </div>
      )}

      {editingDraft && (
        <div
          style={{
            padding: 14,
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--border)',
            background: 'var(--bg)',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 13 }}>
              {editingDraft.id ? '编辑媒体能力' : '新增媒体能力'}
            </strong>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setEditingDraft(null)}
            >
              取消
            </button>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
              gap: 10,
            }}
          >
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">对外模型 ID</label>
              <input
                className="input mono"
                value={editingDraft.entryModel}
                onChange={(e) =>
                  setEditingDraft({ ...editingDraft, entryModel: e.target.value })
                }
                placeholder="flux-pro-1.1"
              />
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">上游模型 ID</label>
              <input
                className="input mono"
                value={editingDraft.upstreamModel}
                onChange={(e) =>
                  setEditingDraft({ ...editingDraft, upstreamModel: e.target.value })
                }
                placeholder="同对外模型名"
              />
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">操作类型</label>
              <select
                className="select"
                value={editingDraft.operation}
                onChange={(e) =>
                  setEditingDraft({
                    ...editingDraft,
                    operation: e.target.value as MediaOperation,
                  })
                }
              >
                <option value="image_generate">文生图 (image_generate)</option>
                <option value="image_edit">图像编辑 (image_edit)</option>
              </select>
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">执行适配方式</label>
              <select
                className="select"
                value={editingDraft.submitMode}
                onChange={(e) => {
                  const mode = e.target.value as 'sync' | 'native_async';
                  setEditingDraft({
                    ...editingDraft,
                    submitMode: mode,
                    adapterId:
                      mode === 'native_async'
                        ? 'sub2api-images-async'
                        : 'relay-images-sync',
                  });
                }}
              >
                <option value="sync">同步直连 / 后台代等</option>
                <option value="native_async">Sub2API 原生异步</option>
              </select>
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">单张售价（元）</label>
              <input
                type="number"
                step="0.01"
                min="0"
                className="input tabular"
                value={editingDraft.priceCny}
                onChange={(e) =>
                  setEditingDraft({ ...editingDraft, priceCny: e.target.value })
                }
              />
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">单次最大张数</label>
              <input
                type="number"
                min="1"
                max="10"
                className="input tabular"
                value={editingDraft.maxBatchN}
                onChange={(e) =>
                  setEditingDraft({ ...editingDraft, maxBatchN: e.target.value })
                }
              />
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">支持尺寸（逗号分隔）</label>
              <input
                className="input mono"
                value={editingDraft.sizesText}
                onChange={(e) =>
                  setEditingDraft({ ...editingDraft, sizesText: e.target.value })
                }
              />
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">支持画质（逗号分隔）</label>
              <input
                className="input mono"
                value={editingDraft.qualitiesText}
                onChange={(e) =>
                  setEditingDraft({
                    ...editingDraft,
                    qualitiesText: e.target.value,
                  })
                }
              />
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">上游 response_format</label>
              <select
                className="select"
                value={editingDraft.responseFormat}
                onChange={(e) =>
                  setEditingDraft({
                    ...editingDraft,
                    responseFormat: e.target.value as MediaResponseFormatPolicy,
                  })
                }
              >
                <option value="b64_json">b64_json（推荐）</option>
                <option value="url">url（需配置下载白名单）</option>
                <option value="omit">omit（不发此字段，如 gpt-image-1）</option>
              </select>
            </div>
            <div className="form-field" style={{ margin: 0 }}>
              <label className="form-label">允许下载域名（可选）</label>
              <input
                className="input mono"
                value={editingDraft.allowedDomainsText}
                onChange={(e) =>
                  setEditingDraft({
                    ...editingDraft,
                    allowedDomainsText: e.target.value,
                  })
                }
                placeholder="cdn.example.com"
              />
            </div>
          </div>

          {editingDraft.operation === 'image_edit' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                <ToggleSwitch
                  checked={editingDraft.supportsMask}
                  onChange={(v) =>
                    setEditingDraft({
                      ...editingDraft,
                      supportsMask: v,
                      maskRequired: v ? editingDraft.maskRequired : false,
                    })
                  }
                  ariaLabel="支持遮罩"
                />
                支持透明遮罩（Mask）
              </label>
              {editingDraft.supportsMask && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                  <ToggleSwitch
                    checked={editingDraft.maskRequired}
                    onChange={(v) =>
                      setEditingDraft({ ...editingDraft, maskRequired: v })
                    }
                    ariaLabel="强制要求遮罩"
                  />
                  强制要求遮罩
                </label>
              )}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setEditingDraft(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={savingProfile}
              onClick={() => void handleSaveDraft()}
            >
              {savingProfile ? <span className="spinner" /> : null}
              保存能力
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
