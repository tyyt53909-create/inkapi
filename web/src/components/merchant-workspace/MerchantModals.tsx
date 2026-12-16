import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  formatApiError,
  type ChannelPreset,
  type ChannelVisibility,
  type CreditsSettings,
  type FeatureFlagsSettings,
  type MerchantChannelView,
  type ResaleCatalogItemView,
} from '../../api';
import {
  formatCommissionPercent,
  formatCreditsParts,
} from '../../utils/format';
import { ChannelAccessModal } from '../ChannelAccessModal';
import { ChannelModal } from '../ChannelModal';
import {
  ConfirmDialog,
  Modal,
  SegmentedControl,
  ToggleSwitch,
} from '../UiPrimitives';
import {
  MARKUP_PRESETS,
  parseModelList,
  RESALE_VISIBILITY_OPTIONS,
} from './merchant-workspace-constants';

export function MerchantModals(props: {
  depositModalMode: 'lock' | 'unlock' | null;
  depositBalanceCny: number;
  requiredDepositCny: number;
  onCloseDepositModal: () => void;
  packagingItem: ResaleCatalogItemView | null;
  onClosePackagingModal: () => void;
  onCreatedResaleChannel: () => void;
  channelModalOpen: boolean;
  editingChannel: MerchantChannelView | null;
  presets: ChannelPreset[];
  onCloseChannelModal: () => void;
  accessTarget: {
    channel: MerchantChannelView;
    initialTab: 'team' | 'invite';
  } | null;
  onCloseAccessTarget: () => void;
  deletingChannel: MerchantChannelView | null;
  onCloseDeletingChannel: () => void;
  merchantQueryId?: string;
  effectiveCredits: CreditsSettings;
  effectiveCommissionRate: number;
  featureFlags?: FeatureFlagsSettings;
  onReloadChannels: (silent?: boolean) => Promise<void>;
  onReloadOverview: (silent?: boolean) => Promise<void>;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const {
    depositModalMode,
    depositBalanceCny,
    requiredDepositCny,
    packagingItem,
    channelModalOpen,
    editingChannel,
    presets,
    accessTarget,
    deletingChannel,
    merchantQueryId,
    effectiveCredits,
    effectiveCommissionRate,
  } = props;

  const perCny = effectiveCredits.perCny > 0 ? effectiveCredits.perCny : 100;
  const unitName = effectiveCredits.unitName || '积分';

  // Deposit state
  const [depositAction, setDepositAction] = useState<'lock' | 'unlock'>('lock');
  const [depositCnyStr, setDepositCnyStr] = useState('50');
  const [depositNote, setDepositNote] = useState('');
  const [depositBusy, setDepositBusy] = useState(false);

  useEffect(() => {
    if (!depositModalMode) return;
    setDepositAction(depositModalMode);
    if (depositModalMode === 'lock') {
      const gap = Math.max(0, requiredDepositCny - depositBalanceCny);
      setDepositCnyStr(String(gap > 0 ? Math.ceil(gap * 100) / 100 : 50));
    } else {
      setDepositCnyStr(depositBalanceCny > 0 ? String(depositBalanceCny) : '10');
    }
    setDepositNote('');
  }, [depositModalMode, depositBalanceCny, requiredDepositCny]);

  // Resale packaging state
  const [pkgName, setPkgName] = useState('');
  const [pkgMultiplierStr, setPkgMultiplierStr] = useState('1.15');
  const [pkgVisibility, setPkgVisibility] =
    useState<ChannelVisibility>('public');
  const [pkgAllowResale, setPkgAllowResale] = useState(true);
  const [pkgModelsText, setPkgModelsText] = useState('');
  const [pkgSaving, setPkgSaving] = useState(false);
  const [pkgError, setPkgError] = useState('');

  useEffect(() => {
    if (!packagingItem) return;
    const baseName = packagingItem.channelName || '上游渠道';
    setPkgName(`${baseName} · 优选`);
    setPkgMultiplierStr('1.15');
    setPkgVisibility('public');
    setPkgAllowResale((packagingItem.currentHopDepth ?? 1) < 2);
    setPkgModelsText('');
    setPkgError('');
  }, [packagingItem]);

  // Delete channel busy
  const [deletingChannelBusy, setDeletingChannelBusy] = useState(false);

  const handleDepositSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const amountCny = Number(depositCnyStr.trim());
    if (!Number.isFinite(amountCny) || amountCny <= 0) {
      props.onToast('请输入大于 0 的金额（元）', 'error');
      return;
    }
    setDepositBusy(true);
    try {
      const payload = {
        amountCny,
        ...(depositNote.trim() ? { note: depositNote.trim() } : {}),
      };
      if (depositAction === 'lock') {
        await api.lockMyMerchantDeposit(payload, merchantQueryId);
        props.onToast(
          `已质押保证金 ${formatCreditsParts(amountCny, effectiveCredits).primary}`,
          'success',
        );
      } else {
        await api.unlockMyMerchantDeposit(payload, merchantQueryId);
        props.onToast(
          `已退回保证金 ${formatCreditsParts(amountCny, effectiveCredits).primary}`,
          'success',
        );
      }
      props.onCloseDepositModal();
      await props.onReloadOverview(true);
    } catch (err) {
      props.onToast(formatApiError(err, '保证金操作失败'), 'error');
    } finally {
      setDepositBusy(false);
    }
  };

  const handleCreateResalePackage = async (e: FormEvent) => {
    e.preventDefault();
    if (!packagingItem) return;
    setPkgError('');

    const trimmedName = pkgName.trim();
    if (!trimmedName) {
      setPkgError('请填写转卖渠道名称');
      return;
    }
    const myMult = Number(pkgMultiplierStr.trim());
    if (!Number.isFinite(myMult) || myMult < 1 || myMult > 100) {
      setPkgError('本层加价倍率需不小于 1.00（范围 1.00–100）');
      return;
    }

    const upstreamId = packagingItem.channelId || '';
    if (!upstreamId) {
      setPkgError('上游渠道标识缺失');
      return;
    }

    const canDownstreamResale = (packagingItem.currentHopDepth ?? 1) < 2;
    const narrowedModels = parseModelList(pkgModelsText);

    setPkgSaving(true);
    try {
      await api.createMyMerchantChannel(
        {
          name: trimmedName,
          upstreamChannelId: upstreamId,
          isResale: true,
          merchantMultiplier: Math.round(myMult * 10000) / 10000,
          visibility: pkgVisibility,
          allowResale: canDownstreamResale ? pkgAllowResale : false,
          ...(narrowedModels.length > 0
            ? { modelPatterns: narrowedModels }
            : {}),
        },
        merchantQueryId,
      );
      props.onToast(`已上架转卖渠道「${trimmedName}」`, 'success');
      props.onClosePackagingModal();
      await props.onReloadChannels(true);
      void props.onReloadOverview(true);
      props.onCreatedResaleChannel();
    } catch (err) {
      setPkgError(formatApiError(err, '包装上架失败'));
    } finally {
      setPkgSaving(false);
    }
  };

  const handleConfirmDeleteChannel = async () => {
    if (!deletingChannel) return;
    setDeletingChannelBusy(true);
    try {
      await api.deleteMyMerchantChannel(deletingChannel.id, merchantQueryId);
      props.onToast(`已删除 ${deletingChannel.name}`, 'info');
      props.onCloseDeletingChannel();
      await props.onReloadChannels(true);
      void props.onReloadOverview(true);
    } catch (err) {
      props.onToast(formatApiError(err, '删除渠道失败'), 'error');
    } finally {
      setDeletingChannelBusy(false);
    }
  };

  return (
    <>
      {/* Deposit Lock / Unlock Modal */}
      <Modal
        open={Boolean(depositModalMode)}
        title="保证金管理"
        onClose={props.onCloseDepositModal}
        size="sm"
      >
        <form onSubmit={handleDepositSubmit}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <SegmentedControl<'lock' | 'unlock'>
              fullWidth
              value={depositAction}
              onChange={setDepositAction}
              options={[
                { value: 'lock', label: '质押保证金' },
                { value: 'unlock', label: '退回保证金' },
              ]}
            />

            <div className="preview-box tabular" style={{ marginTop: 0 }}>
              当前已质押{' '}
              <strong>
                {
                  formatCreditsParts(depositBalanceCny, effectiveCredits)
                    .primary
                }
              </strong>{' '}
              · 公开渠道门槛{' '}
              <strong>
                {
                  formatCreditsParts(requiredDepositCny, effectiveCredits)
                    .primary
                }
              </strong>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="mch-self-deposit">
                金额（元，1 元 = {perCny} {unitName}）
              </label>
              <input
                id="mch-self-deposit"
                className="input tabular"
                type="number"
                step="0.01"
                min="0.01"
                value={depositCnyStr}
                onChange={(e) => setDepositCnyStr(e.target.value)}
                required
              />
              <div className="chip-row" style={{ marginTop: 4 }}>
                {[10, 50, 100, 200].map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`chip tabular ${depositCnyStr === String(v) ? 'selected' : ''}`}
                    style={{ height: 25, fontSize: 11.5 }}
                    onClick={() => setDepositCnyStr(String(v))}
                  >
                    ¥{v}（{(v * perCny).toLocaleString()} {unitName}）
                  </button>
                ))}
              </div>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="mch-self-deposit-note">
                备注（可选）
              </label>
              <input
                id="mch-self-deposit-note"
                className="input"
                value={depositNote}
                onChange={(e) => setDepositNote(e.target.value)}
                placeholder="例如：补足公开渠道押金"
                maxLength={120}
              />
            </div>
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseDepositModal}
              disabled={depositBusy}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={depositBusy}
            >
              {depositBusy && <span className="spinner" />}
              {depositAction === 'lock' ? '确认质押' : '确认退保'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Resale Packaging Modal */}
      <Modal
        open={Boolean(packagingItem)}
        title={`包装转卖 · ${packagingItem?.channelName || ''}`}
        onClose={props.onClosePackagingModal}
      >
        {packagingItem &&
          (() => {
            const upstreamMult = packagingItem.compoundUpstreamMultiplier ?? 1;
            const rawMyMult = Number(pkgMultiplierStr.trim());
            const validMyMult =
              Number.isFinite(rawMyMult) && rawMyMult >= 1 ? rawMyMult : 1;
            const terminalMult =
              Math.round(upstreamMult * validMyMult * 10000) / 10000;
            const grossMarkupPct = Math.max(0, (validMyMult - 1) * 100);
            const netMarginSharePct =
              validMyMult > 1
                ? (((validMyMult - 1) * (1 - effectiveCommissionRate)) /
                    validMyMult) *
                  100
                : 0;
            const canResaleFurther = (packagingItem.currentHopDepth ?? 1) < 2;
            const availableModels = packagingItem.modelPatterns ?? [];

            return (
              <form onSubmit={handleCreateResalePackage}>
                <div className="form-grid">
                  <div className="form-field full">
                    <label className="form-label" htmlFor="pkg-name">
                      新渠道名称
                    </label>
                    <input
                      id="pkg-name"
                      className="input"
                      value={pkgName}
                      onChange={(e) => setPkgName(e.target.value)}
                      placeholder="例如：DeepSeek 极速专线"
                      maxLength={80}
                      autoFocus
                      required
                    />
                  </div>

                  <div className="form-field full">
                    <label className="form-label" htmlFor="pkg-mult">
                      本层加价倍率（≥ 1.00）
                    </label>
                    <input
                      id="pkg-mult"
                      className="input tabular"
                      type="number"
                      step="0.01"
                      min={1}
                      max={100}
                      value={pkgMultiplierStr}
                      onChange={(e) => setPkgMultiplierStr(e.target.value)}
                      required
                    />
                    <div className="chip-row" style={{ marginTop: 4 }}>
                      {MARKUP_PRESETS.map((val) => (
                        <button
                          key={val}
                          type="button"
                          className={`chip tabular ${pkgMultiplierStr === val ? 'selected' : ''}`}
                          style={{ height: 26, fontSize: 12 }}
                          onClick={() => setPkgMultiplierStr(val)}
                        >
                          {val}×
                        </button>
                      ))}
                    </div>

                    <div className="preview-box tabular">
                      <div style={{ fontWeight: 600, color: 'var(--fg)' }}>
                        上游 {upstreamMult.toFixed(2)}× × 本层{' '}
                        {validMyMult.toFixed(2)}× = 终端标价{' '}
                        {terminalMult.toFixed(2)}×
                      </div>
                      <div
                        style={{
                          marginTop: 4,
                          fontSize: 12,
                          color: 'var(--muted)',
                        }}
                      >
                        {validMyMult <= 1
                          ? '平价透传（0.0% 差价），本层不产生差价收益'
                          : `本层加价 +${grossMarkupPct.toFixed(1)}% · 扣除 ${formatCommissionPercent(effectiveCommissionRate)} 平台抽成后预计净毛利占终端价 ${netMarginSharePct.toFixed(1)}%`}
                      </div>
                    </div>
                  </div>

                  <div className="form-field full">
                    <label className="form-label">可见范围</label>
                    <SegmentedControl<ChannelVisibility>
                      fullWidth
                      value={pkgVisibility}
                      onChange={setPkgVisibility}
                      options={RESALE_VISIBILITY_OPTIONS}
                    />
                  </div>

                  <div className="form-field full">
                    <div className="form-toggle-row">
                      <span className="form-label" style={{ margin: 0 }}>
                        {canResaleFurther
                          ? '允许下游商家继续转卖'
                          : '允许下游继续转卖（当前已达第 3 跳上限）'}
                      </span>
                      <ToggleSwitch
                        checked={canResaleFurther ? pkgAllowResale : false}
                        disabled={!canResaleFurther}
                        onChange={setPkgAllowResale}
                        ariaLabel="允许下游商家继续转卖"
                      />
                    </div>
                  </div>

                  <div className="form-field full">
                    <label className="form-label" htmlFor="pkg-models">
                      收敛开放模型（可选，留空继承上游全部模型）
                    </label>
                    <input
                      id="pkg-models"
                      className="input mono"
                      value={pkgModelsText}
                      onChange={(e) => setPkgModelsText(e.target.value)}
                      placeholder="例如：deepseek-v4.1-flash"
                    />
                    {availableModels.length > 0 && (
                      <div className="chip-row" style={{ marginTop: 6 }}>
                        {availableModels.slice(0, 10).map((m) => {
                          const list = parseModelList(pkgModelsText);
                          const selected = list.includes(m);
                          return (
                            <button
                              key={m}
                              type="button"
                              className={`chip mono ${selected ? 'selected' : ''}`}
                              style={{ height: 25, fontSize: 11.5 }}
                              onClick={() => {
                                const next = selected
                                  ? list.filter((x) => x !== m)
                                  : [...list, m];
                                setPkgModelsText(next.join(', '));
                              }}
                            >
                              {m}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {pkgError && (
                  <div className="field-error" style={{ marginTop: 10 }}>
                    {pkgError}
                  </div>
                )}

                <div className="modal-footer">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={props.onClosePackagingModal}
                    disabled={pkgSaving}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={pkgSaving}
                  >
                    {pkgSaving && <span className="spinner" />}
                    确认上架转卖
                  </button>
                </div>
              </form>
            );
          })()}
      </Modal>

      {/* Channel Create / Edit Modal in Merchant Mode */}
      {channelModalOpen && (
        <ChannelModal
          open={channelModalOpen}
          presets={presets}
          editing={editingChannel}
          portalMode="merchant"
          merchantId={merchantQueryId}
          featureFlags={props.featureFlags}
          onClose={props.onCloseChannelModal}
          onSaved={(msg, tone) => {
            props.onToast(msg, tone ?? 'success');
            void props.onReloadChannels(true);
            void props.onReloadOverview(true);
          }}
          onToast={props.onToast}
        />
      )}

      {/* Channel Access Modal (Team Whitelist & Channel Invites) */}
      <ChannelAccessModal
        open={Boolean(accessTarget)}
        channel={accessTarget?.channel ?? null}
        portalMode="merchant"
        merchantId={merchantQueryId}
        initialTab={accessTarget?.initialTab}
        onClose={props.onCloseAccessTarget}
        onToast={props.onToast}
      />

      <ConfirmDialog
        open={Boolean(deletingChannel)}
        title="删除渠道"
        message={`确认删除「${deletingChannel?.name ?? ''}」吗？若该渠道存在下游转卖链，下游转卖也将一并停止调度。`}
        confirmLabel="确认删除"
        danger
        busy={deletingChannelBusy}
        onConfirm={() => void handleConfirmDeleteChannel()}
        onClose={props.onCloseDeletingChannel}
      />
    </>
  );
}
