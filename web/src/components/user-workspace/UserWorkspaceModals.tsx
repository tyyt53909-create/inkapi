import { Check, ShieldCheck } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  formatApiError,
  formatModelAliasesText,
  parseModelAliasesText,
  type ApiKeyView,
  type ChannelSourceType,
  type ComplaintReasonCode,
  type ComplaintView,
  type CreditsSettings,
  type DesensitizedUserLogView,
  type MerchantApplicationView,
  type MerchantOnboardingMode,
} from '../../api';
import '../../styles/user-workspace-polish.css';
import { formatCreditsParts, formatExpiryLabel } from '../../utils/format';
import type { KeyGuardrailPreset } from '../../content/phase1-ux-presets';
import { KeyPresetSelector } from '../KeyPresetSelector';
import { ConfirmDialog, Modal } from '../UiPrimitives';
import {
  CREDIT_LIMIT_PRESETS,
  EXPIRY_PRESETS,
  formatCreditInputValue,
  fromKeySourcePreset,
  KEY_SCOPE_OPTIONS,
  parseCommaModels,
  toKeySourcePreset,
  toggleScopeValue,
  type KeyExpiryChoice,
  type KeySourcePreset,
} from './user-workspace-helpers';

export interface UserWorkspaceModalsProps {
  effectiveCredits: CreditsSettings;
  unitName: string;
  perCny: number;
  exposedModels: string[];
  redeemOpen: boolean;
  onCloseRedeem: () => void;
  onRedeemed: (wasCredits: boolean) => void;
  keyModalOpen: boolean;
  editingKey: ApiKeyView | null;
  onCloseKeyModal: () => void;
  onKeyMinted: (minted: { id?: string; name: string; plaintext: string }) => void;
  rotatingKey: ApiKeyView | null;
  onCloseRotateKey: () => void;
  deletingKey: ApiKeyView | null;
  onCloseDeleteKey: () => void;
  reportingLog: DesensitizedUserLogView | null;
  onCloseReportingLog: () => void;
  onComplaintCreated: (complaint: ComplaintView) => void;
  channelInviteOpen: boolean;
  onCloseChannelInvite: () => void;
  applyModalOpen: boolean;
  onCloseApplyModal: () => void;
  merchantOnboardingMode: MerchantOnboardingMode;
  effectiveMerchantApp: MerchantApplicationView | null;
  onApplicationSubmitted: (app: MerchantApplicationView) => void;
  onMerchantAutoApproved: (merchantId: string) => void;
  onReloadBase: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function UserWorkspaceModals(props: UserWorkspaceModalsProps) {
  const {
    effectiveCredits,
    unitName,
    perCny,
    exposedModels,
    redeemOpen,
    keyModalOpen,
    editingKey,
    rotatingKey,
    deletingKey,
    reportingLog,
    channelInviteOpen,
    applyModalOpen,
    merchantOnboardingMode,
    effectiveMerchantApp,
  } = props;

  // Redeem modal state
  const [redeemCodeInput, setRedeemCodeInput] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState('');

  useEffect(() => {
    if (redeemOpen) {
      setRedeemCodeInput('');
      setRedeemError('');
    }
  }, [redeemOpen]);

  // Key modal state
  const [keyName, setKeyName] = useState('');
  const [keySourcePreset, setKeySourcePreset] =
    useState<KeySourcePreset>('inherit');
  const [keyTotalCreditsStr, setKeyTotalCreditsStr] = useState('');
  const [keyDailyCreditsStr, setKeyDailyCreditsStr] = useState('');
  const [keyRpmStr, setKeyRpmStr] = useState('');
  const [keyTpmStr, setKeyTpmStr] = useState('');
  const [keyMaxConcStr, setKeyMaxConcStr] = useState('');
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [keyExpiryChoice, setKeyExpiryChoice] =
    useState<KeyExpiryChoice>('never');
  const [keyAllowedModels, setKeyAllowedModels] = useState('');
  const [keyScopes, setKeyScopes] = useState<string[]>([]);
  const [keyAllowedIps, setKeyAllowedIps] = useState('');
  const [keyModelAliases, setKeyModelAliases] = useState('');
  const [savingKey, setSavingKey] = useState(false);

  useEffect(() => {
    if (!keyModalOpen) return;
    if (editingKey) {
      setKeyName(editingKey.name);
      setKeySourcePreset(toKeySourcePreset(editingKey.allowedSourceTypes));
      setKeyTotalCreditsStr(
        formatCreditInputValue(editingKey.totalCostLimitCny, perCny),
      );
      setKeyDailyCreditsStr(
        formatCreditInputValue(editingKey.dailyCostSoftLimitCny, perCny),
      );
      setKeyRpmStr(editingKey.rpmLimit ? String(editingKey.rpmLimit) : '');
      setKeyTpmStr(editingKey.tpmLimit ? String(editingKey.tpmLimit) : '');
      setKeyMaxConcStr(
        editingKey.maxConcurrency ? String(editingKey.maxConcurrency) : '',
      );
      setSelectedPresetId(null);
      setKeyExpiryChoice(editingKey.expiresAt !== null ? 'keep' : 'never');
      setKeyAllowedModels((editingKey.allowedModels ?? []).join(', '));
      setKeyScopes(editingKey.scopes ?? []);
      setKeyAllowedIps((editingKey.allowedIps ?? []).join('\n'));
      setKeyModelAliases(formatModelAliasesText(editingKey.modelAliases));
    } else {
      setKeyName('');
      setKeySourcePreset('inherit');
      setKeyTotalCreditsStr('');
      setKeyDailyCreditsStr('');
      setKeyRpmStr('');
      setKeyTpmStr('');
      setKeyMaxConcStr('');
      setSelectedPresetId(null);
      setKeyExpiryChoice('never');
      setKeyAllowedModels('');
      setKeyScopes([]);
      setKeyAllowedIps('');
      setKeyModelAliases('');
    }
  }, [keyModalOpen, editingKey, perCny]);

  const applyKeyGuardrailPreset = (preset: KeyGuardrailPreset) => {
    const lim = preset.recommendedLimits;
    setSelectedPresetId(preset.id);
    if (!editingKey && !keyName.trim()) {
      setKeyName(preset.suggestedKeyNamePrefix);
    }
    setKeyDailyCreditsStr(
      lim.dailyCostSoftLimitCny !== null
        ? formatCreditInputValue(lim.dailyCostSoftLimitCny, perCny)
        : '',
    );
    setKeyTotalCreditsStr(
      lim.totalCostLimitCny !== null
        ? formatCreditInputValue(lim.totalCostLimitCny, perCny)
        : '',
    );
    setKeyRpmStr(lim.rpmLimit !== null ? String(lim.rpmLimit) : '');
    setKeyTpmStr(lim.tpmLimit !== null ? String(lim.tpmLimit) : '');
    setKeyMaxConcStr(
      lim.maxConcurrency !== null ? String(lim.maxConcurrency) : '',
    );
    setKeySourcePreset(toKeySourcePreset(lim.allowedSourceTypes));
    if (lim.expiryDays === 7 || lim.expiryDays === 30 || lim.expiryDays === 90) {
      setKeyExpiryChoice(lim.expiryDays);
    } else {
      setKeyExpiryChoice('never');
    }
  };

  // Delete & rotate key confirm state
  const [deletingKeyBusy, setDeletingKeyBusy] = useState(false);
  const [rotatingKeyBusy, setRotatingKeyBusy] = useState(false);

  // Complaint modal state
  const [reportReason, setReportReason] = useState<ComplaintReasonCode>(
    'suspected_fake_model',
  );
  const [reportEvidence, setReportEvidence] = useState('');
  const [submittingReport, setSubmittingReport] = useState(false);

  useEffect(() => {
    if (reportingLog) {
      setReportReason('suspected_fake_model');
      setReportEvidence('');
    }
  }, [reportingLog]);

  // Channel invite modal state
  const [channelInviteInput, setChannelInviteInput] = useState('');
  const [redeemingChannelInvite, setRedeemingChannelInvite] = useState(false);
  const [channelInviteError, setChannelInviteError] = useState('');

  useEffect(() => {
    if (channelInviteOpen) {
      setChannelInviteInput('');
      setChannelInviteError('');
    }
  }, [channelInviteOpen]);

  // Merchant application modal state
  const [applyName, setApplyName] = useState('');
  const [applyIntro, setApplyIntro] = useState('');
  const [applySources, setApplySources] = useState<ChannelSourceType[]>([
    'official_payg',
  ]);
  const [applyRiskAck, setApplyRiskAck] = useState(false);
  const [submittingApply, setSubmittingApply] = useState(false);
  const [applyError, setApplyError] = useState('');

  useEffect(() => {
    if (applyModalOpen) {
      setApplyName(effectiveMerchantApp?.proposedName ?? '');
      setApplyIntro(effectiveMerchantApp?.intro ?? '');
      setApplySources(
        effectiveMerchantApp?.plannedSourceTypes?.length
          ? [...effectiveMerchantApp.plannedSourceTypes]
          : ['official_payg'],
      );
      setApplyRiskAck(false);
      setApplyError('');
    }
  }, [applyModalOpen, effectiveMerchantApp]);

  const handleRedeemSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setRedeemError('');
    const trimmed = redeemCodeInput.trim();
    if (!trimmed) {
      setRedeemError('请输入积分兑换码');
      return;
    }
    setRedeeming(true);
    try {
      if (/^CH-/i.test(trimmed)) {
        const res = await api.redeemChannelInvite(trimmed);
        props.onToast(
          `已解锁专属渠道「${res.grant.channelName}」`,
          'success',
        );
        setRedeemCodeInput('');
        props.onCloseRedeem();
        props.onRedeemed(false);
        return;
      }
      const res = await api.redeemCredits(trimmed);
      const added = formatCreditsParts(res.creditCny, effectiveCredits).primary;
      props.onToast(`兑换成功，已到账 +${added}`, 'success');
      setRedeemCodeInput('');
      props.onCloseRedeem();
      props.onRedeemed(true);
    } catch (err) {
      setRedeemError(err instanceof Error ? err.message : '兑换失败');
    } finally {
      setRedeeming(false);
    }
  };

  const handleSaveKey = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = keyName.trim();
    if (!trimmedName) {
      props.onToast('请输入子 Key 名称', 'error');
      return;
    }

    let totalCostLimitCny: number | null = null;
    if (keyTotalCreditsStr.trim()) {
      const creditsVal = Number(keyTotalCreditsStr.trim());
      if (!Number.isFinite(creditsVal) || creditsVal < 0) {
        props.onToast(`总额度上限需为不小于 0 的${unitName}数`, 'error');
        return;
      }
      totalCostLimitCny =
        Math.round((creditsVal / perCny) * 1_000_000) / 1_000_000;
    }

    let dailyCostSoftLimitCny: number | null = null;
    if (keyDailyCreditsStr.trim()) {
      const creditsVal = Number(keyDailyCreditsStr.trim());
      if (!Number.isFinite(creditsVal) || creditsVal <= 0) {
        props.onToast(`每日预算上限需大于 0`, 'error');
        return;
      }
      dailyCostSoftLimitCny =
        Math.round((creditsVal / perCny) * 1_000_000) / 1_000_000;
    }

    let rpmLimit: number | null = null;
    if (keyRpmStr.trim()) {
      const val = Number(keyRpmStr.trim());
      if (!Number.isInteger(val) || val < 1 || val > 10_000) {
        props.onToast('每分钟请求 RPM 需为 1–10,000 之间的整数', 'error');
        return;
      }
      rpmLimit = val;
    }

    let tpmLimit: number | null = null;
    if (keyTpmStr.trim()) {
      const val = Number(keyTpmStr.trim());
      if (!Number.isInteger(val) || val < 1000 || val > 100_000_000) {
        props.onToast('每分钟 Token (TPM) 需为 1,000–100,000,000 之间的整数', 'error');
        return;
      }
      tpmLimit = val;
    }

    let maxConcurrency: number | null = null;
    if (keyMaxConcStr.trim()) {
      const val = Number(keyMaxConcStr.trim());
      if (!Number.isInteger(val) || val < 1 || val > 200) {
        props.onToast('并发上限需为 1–200 之间的整数', 'error');
        return;
      }
      maxConcurrency = val;
    }

    const expiresAt =
      keyExpiryChoice === 'keep'
        ? editingKey
          ? editingKey.expiresAt
          : null
        : keyExpiryChoice === 'never'
          ? null
          : Date.now() + keyExpiryChoice * 24 * 60 * 60 * 1000;

    const parsedAliases = parseModelAliasesText(keyModelAliases);
    if (!parsedAliases.ok) {
      props.onToast(parsedAliases.error, 'error');
      return;
    }

    setSavingKey(true);
    try {
      const payload = {
        name: trimmedName,
        totalCostLimitCny,
        dailyCostSoftLimitCny,
        enforceTotalCostLimit: totalCostLimitCny !== null,
        enforceDailyCostLimit: dailyCostSoftLimitCny !== null,
        rpmLimit,
        tpmLimit,
        maxConcurrency,
        expiresAt,
        allowedModels: parseCommaModels(keyAllowedModels),
        scopes: [...keyScopes],
        allowedSourceTypes: fromKeySourcePreset(
          keySourcePreset,
          editingKey?.allowedSourceTypes,
        ),
        allowedIps: Array.from(
          new Set(
            keyAllowedIps
              .split(/[\r\n,]+/)
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ),
        modelAliases: parsedAliases.aliases,
      };

      if (editingKey) {
        await api.updateMyKey(editingKey.id, payload);
        props.onToast('子 Key 已更新', 'success');
      } else {
        const res = await api.createMyKey(payload);
        props.onKeyMinted({
          id: res.key.id,
          name: res.key.name,
          plaintext: res.plaintextKey,
        });
        props.onToast('子 Key 已签发，可直接复制一键接入命令', 'success');
      }
      props.onCloseKeyModal();
      props.onReloadBase();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setSavingKey(false);
    }
  };

  const handleConfirmDeleteKey = async () => {
    if (!deletingKey) return;
    setDeletingKeyBusy(true);
    try {
      await api.deleteMyKey(deletingKey.id);
      props.onToast(`已吊销 ${deletingKey.name}`, 'info');
      props.onCloseDeleteKey();
      props.onReloadBase();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '吊销失败', 'error');
    } finally {
      setDeletingKeyBusy(false);
    }
  };

  const handleConfirmRotateKey = async () => {
    if (!rotatingKey) return;
    setRotatingKeyBusy(true);
    try {
      const res = await api.rotateMyKey(rotatingKey.id);
      props.onKeyMinted({
        id: res.key.id,
        name: res.key.name,
        plaintext: res.plaintextKey,
      });
      props.onToast(`已重置「${res.key.name}」密钥，请立即复制保存`, 'success');
      props.onCloseRotateKey();
      props.onReloadBase();
    } catch (err) {
      props.onToast(formatApiError(err, '重置密钥失败'), 'error');
    } finally {
      setRotatingKeyBusy(false);
    }
  };

  const handleSubmitComplaint = async (e: FormEvent) => {
    e.preventDefault();
    if (!reportingLog) return;
    setSubmittingReport(true);
    try {
      const res = await api.submitComplaint({
        requestId: reportingLog.id,
        reasonCode: reportReason,
        userEvidence: reportEvidence.trim(),
      });
      props.onComplaintCreated(res.complaint);
      props.onCloseReportingLog();
      setReportEvidence('');
      props.onToast('举报已提交，该笔结算已冻结并触发后台抽检', 'success');
    } catch (err) {
      props.onToast(formatApiError(err, '提交举报失败'), 'error');
    } finally {
      setSubmittingReport(false);
    }
  };

  const handleRedeemChannelInvite = async (e: FormEvent) => {
    e.preventDefault();
    setChannelInviteError('');
    const trimmed = channelInviteInput.trim();
    if (!trimmed) {
      setChannelInviteError('请输入渠道邀请码');
      return;
    }
    setRedeemingChannelInvite(true);
    try {
      const res = await api.redeemChannelInvite(trimmed);
      props.onToast(`已解锁专属渠道「${res.grant.channelName}」`, 'success');
      setChannelInviteInput('');
      props.onCloseChannelInvite();
      props.onReloadBase();
    } catch (err) {
      setChannelInviteError(formatApiError(err, '兑换渠道邀请码失败'));
    } finally {
      setRedeemingChannelInvite(false);
    }
  };

  const toggleApplySource = (src: ChannelSourceType) => {
    setApplySources((prev) =>
      prev.includes(src)
        ? prev.length > 1
          ? prev.filter((x) => x !== src)
          : prev
        : [...prev, src],
    );
  };

  const handleSubmitMerchantApply = async (e: FormEvent) => {
    e.preventDefault();
    setApplyError('');
    const trimmedName = applyName.trim();
    if (!trimmedName) {
      setApplyError('请输入店铺名称');
      return;
    }
    const includesSub = applySources.includes('subscription_relay');
    if (includesSub && !applyRiskAck) {
      setApplyError('勾选订阅转发供给时，必须阅读并确认风险自担声明');
      return;
    }
    setSubmittingApply(true);
    try {
      const res = await api.submitMerchantApplication({
        proposedName: trimmedName,
        ...(applyIntro.trim() ? { intro: applyIntro.trim() } : {}),
        plannedSourceTypes: applySources,
        ...(includesSub ? { riskAcknowledged: true } : {}),
      });
      props.onApplicationSubmitted(res.application);
      props.onCloseApplyModal();
      props.onReloadBase();
      if (res.autoApproved && res.merchant) {
        props.onToast(`店铺「${res.merchant.name}」已即刻开通`, 'success');
        props.onMerchantAutoApproved(res.merchant.id);
      } else {
        props.onToast('入驻申请已提交，等待运营方审核', 'success');
      }
    } catch (err) {
      setApplyError(formatApiError(err, '提交入驻申请失败'));
    } finally {
      setSubmittingApply(false);
    }
  };

  return (
    <>
      <Modal
        open={redeemOpen}
        title={`兑换${unitName}`}
        onClose={props.onCloseRedeem}
        size="sm"
      >
        <form onSubmit={handleRedeemSubmit}>
          <div className="form-field">
            <label className="form-label" htmlFor="ws-redeem-input">
              卡密 / 兑换码
            </label>
            <input
              id="ws-redeem-input"
              className="input mono"
              value={redeemCodeInput}
              onChange={(e) => setRedeemCodeInput(e.target.value.toUpperCase())}
              placeholder="例如：FS-8K2M-9P4Q"
              maxLength={48}
              autoFocus
              required
            />
            {redeemError && <div className="field-error">{redeemError}</div>}
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseRedeem}
              disabled={redeeming}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={redeeming}
            >
              {redeeming && <span className="spinner" />}
              立即兑换
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={keyModalOpen}
        title={editingKey ? '编辑个人子 Key' : '签发个人子 Key'}
        onClose={props.onCloseKeyModal}
      >
        <form onSubmit={handleSaveKey}>
          {!editingKey && (
            <KeyPresetSelector
              selectedPresetId={selectedPresetId}
              unitName={unitName}
              onSelectPreset={applyKeyGuardrailPreset}
            />
          )}
          <div className="form-grid">
            <div className="form-field full">
              <label className="form-label" htmlFor="ws-key-name">
                Key 名称 / 设备标识
              </label>
              <input
                id="ws-key-name"
                className="input"
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                placeholder="例如：MacBook Claude Code"
                maxLength={80}
                autoFocus
                required
              />
            </div>

            <div className="form-field full">
              <label className="form-label" htmlFor="ws-key-source">
                该 Key 资源来源限制
              </label>
              <select
                id="ws-key-source"
                className="select"
                value={keySourcePreset}
                onChange={(e) =>
                  setKeySourcePreset(e.target.value as KeySourcePreset)
                }
              >
                {editingKey &&
                  toKeySourcePreset(editingKey.allowedSourceTypes) ===
                    'custom' && (
                    <option value="custom">保持当前自定义来源限制</option>
                  )}
                <option value="inherit">跟随账号默认偏好</option>
                <option value="no_sub">
                  拒用订阅转发（仅官方按量 + 自部署）
                </option>
                <option value="official_only">仅官方按量</option>
              </select>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="ws-key-total">
                单 Key 总额度上限（{unitName}，可选）
              </label>
              <input
                id="ws-key-total"
                className="input tabular"
                type="number"
                step="any"
                min={0}
                value={keyTotalCreditsStr}
                onChange={(e) => setKeyTotalCreditsStr(e.target.value)}
                placeholder="留空共享钱包余额"
              />
              <div className="chip-row" style={{ marginTop: 4 }}>
                {CREDIT_LIMIT_PRESETS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    className={`chip tabular ${keyTotalCreditsStr === String(amt) ? 'selected' : ''}`}
                    style={{ height: 25, fontSize: 11.5 }}
                    onClick={() => setKeyTotalCreditsStr(String(amt))}
                  >
                    {amt.toLocaleString()} {unitName}
                  </button>
                ))}
              </div>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="ws-key-daily">
                单日预算上限（{unitName}，可选）
              </label>
              <input
                id="ws-key-daily"
                className="input tabular"
                type="number"
                step="any"
                min={0.0001}
                value={keyDailyCreditsStr}
                onChange={(e) => setKeyDailyCreditsStr(e.target.value)}
                placeholder="留空不设日限"
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="ws-key-rpm">
                每分钟请求上限（RPM，可选）
              </label>
              <input
                id="ws-key-rpm"
                className="input tabular"
                type="number"
                min={1}
                max={10000}
                value={keyRpmStr}
                onChange={(e) => setKeyRpmStr(e.target.value)}
                placeholder="例如：30（留空不限）"
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="ws-key-tpm">
                每分钟 Token 上限（TPM，可选）
              </label>
              <input
                id="ws-key-tpm"
                className="input tabular"
                type="number"
                min={1000}
                max={100000000}
                value={keyTpmStr}
                onChange={(e) => setKeyTpmStr(e.target.value)}
                placeholder="例如：120000（留空不限）"
              />
            </div>

            <div className="form-field full">
              <label className="form-label">有效期</label>
              <div className="chip-row">
                {editingKey && editingKey.expiresAt !== null && (
                  <button
                    type="button"
                    className={`chip ${keyExpiryChoice === 'keep' ? 'selected' : ''}`}
                    style={{ height: 28, fontSize: 12 }}
                    onClick={() => setKeyExpiryChoice('keep')}
                  >
                    保持原期（{formatExpiryLabel(editingKey.expiresAt)}）
                  </button>
                )}
                {EXPIRY_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    className={`chip ${keyExpiryChoice === p.choice ? 'selected' : ''}`}
                    style={{ height: 28, fontSize: 12 }}
                    onClick={() => setKeyExpiryChoice(p.choice)}
                  >
                    {editingKey && typeof p.choice === 'number'
                      ? `续 ${p.label}`
                      : p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="form-field full">
              <label className="form-label" htmlFor="ws-key-models">
                限制可用模型（可选，留空允许全部）
              </label>
              <input
                id="ws-key-models"
                className="input mono"
                value={keyAllowedModels}
                onChange={(e) => setKeyAllowedModels(e.target.value)}
                placeholder="例如：deepseek-v4.1-flash"
              />
              {exposedModels.length > 0 && (
                <div className="chip-row" style={{ marginTop: 4 }}>
                  {exposedModels.slice(0, 8).map((m) => {
                    const list = parseCommaModels(keyAllowedModels);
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
                          setKeyAllowedModels(next.join(', '));
                        }}
                      >
                        {m}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="form-field full">
              <label className="form-label">
                协议 Scope（留空不限；勾选后仅允许所选协议）
              </label>
              <div className="chip-row">
                {KEY_SCOPE_OPTIONS.map((opt) => {
                  const selected = keyScopes.includes(opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={`chip mono ${selected ? 'selected' : ''}`}
                      style={{ height: 25, fontSize: 11.5 }}
                      onClick={() =>
                        setKeyScopes(toggleScopeValue(keyScopes, opt.value))
                      }
                    >
                      {opt.label}
                    </button>
                  );
                })}
                {keyScopes.length > 0 && (
                  <button
                    type="button"
                    className="chip"
                    style={{ height: 25, fontSize: 11.5 }}
                    onClick={() => setKeyScopes([])}
                  >
                    不限
                  </button>
                )}
              </div>
            </div>

            <div className="form-field full">
              <label className="form-label" htmlFor="ws-key-aliases">
                模型别名映射（可选，每行一条 源模型=目标模型）
              </label>
              <textarea
                id="ws-key-aliases"
                className="textarea mono"
                rows={2}
                value={keyModelAliases}
                onChange={(e) => setKeyModelAliases(e.target.value)}
                placeholder="例如：claude-*=deepseek-v4.1-flash"
              />
            </div>

            <div className="form-field full">
              <label className="form-label" htmlFor="ws-key-ips">
                IP / CIDR 访问白名单（可选，留空允许全部 IP）
              </label>
              <textarea
                id="ws-key-ips"
                className="textarea mono"
                rows={2}
                value={keyAllowedIps}
                onChange={(e) => setKeyAllowedIps(e.target.value)}
                placeholder="每行或逗号分隔一条，例如：203.0.113.5 或 10.0.0.0/8"
              />
            </div>
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseKeyModal}
              disabled={savingKey}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={savingKey}
            >
              {savingKey && <span className="spinner" />}
              {editingKey ? '保存修改' : '确认签发'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(reportingLog)}
        title="举报异常请求"
        onClose={props.onCloseReportingLog}
        size="md"
      >
        <form
          className="uwp-report-form"
          onSubmit={(e) => void handleSubmitComplaint(e)}
        >
          <div className="uwp-report-subject">
            <div className="uwp-report-subject-head">
              <span className="uwp-report-subject-label">举报请求</span>
              <span className="uwp-report-cost">
                扣费
                <strong>
                  {reportingLog
                    ? formatCreditsParts(reportingLog.costCny, effectiveCredits)
                        .primary
                    : '—'}
                </strong>
              </span>
            </div>
            <div className="uwp-report-model">
              {reportingLog?.requestModel || '—'}
            </div>
            <div className="uwp-report-id">请求 {reportingLog?.id}</div>
          </div>

          <div className="uwp-report-section">
            <span className="uwp-report-legend" id="uwp-report-reason-label">
              异常类型
            </span>
            <div
              className="uwp-report-reasons"
              role="group"
              aria-labelledby="uwp-report-reason-label"
            >
              {(
                [
                  ['suspected_fake_model', '疑似偷换/降智'],
                  ['garbled_or_truncated', '乱码/截断'],
                  ['tool_call_broken', '工具调用损坏'],
                  ['billing_dispute', '计费异常'],
                ] as Array<[ComplaintReasonCode, string]>
              ).map(([code, label]) => {
                const active = reportReason === code;
                return (
                  <button
                    key={code}
                    type="button"
                    className={`btn btn-sm uwp-report-reason ${
                      active ? 'is-active' : ''
                    }`}
                    aria-pressed={active}
                    onClick={() => setReportReason(code)}
                  >
                    <span>{label}</span>
                    {active && <Check size={14} strokeWidth={2.2} />}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="uwp-report-section">
            <div className="uwp-report-label-row">
              <label className="uwp-report-legend" htmlFor="complaint-evidence">
                补充片段
              </label>
              <span className="uwp-report-counter">
                {reportEvidence.length} / 2000
              </span>
            </div>
            <textarea
              id="complaint-evidence"
              className="textarea uwp-report-textarea"
              rows={4}
              maxLength={2000}
              value={reportEvidence}
              onChange={(e) => setReportEvidence(e.target.value)}
              placeholder="可粘贴模型异常回答的原文片段"
            />
            <p className="uwp-report-hint">
              <ShieldCheck size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>
                平台默认不留存对话原文；提交后将冻结该笔结算并触发后台暗访复查。
              </span>
            </p>
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseReportingLog}
              disabled={submittingReport}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submittingReport}
            >
              {submittingReport && <span className="spinner" />}
              提交举报
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={channelInviteOpen}
        title="兑换渠道邀请码"
        onClose={props.onCloseChannelInvite}
        size="sm"
      >
        <form onSubmit={handleRedeemChannelInvite}>
          <div className="form-field">
            <label className="form-label" htmlFor="ws-ch-invite-input">
              专属渠道邀请码
            </label>
            <input
              id="ws-ch-invite-input"
              className="input mono"
              value={channelInviteInput}
              onChange={(e) =>
                setChannelInviteInput(e.target.value.toUpperCase())
              }
              placeholder="例如：CH-8K2M-9P4Q"
              maxLength={48}
              autoFocus
              required
            />
            {channelInviteError && (
              <div className="field-error">{channelInviteError}</div>
            )}
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseChannelInvite}
              disabled={redeemingChannelInvite}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={redeemingChannelInvite}
            >
              {redeemingChannelInvite && <span className="spinner" />}
              立即解锁
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={applyModalOpen}
        title={
          merchantOnboardingMode === 'open'
            ? '开通算力供给店铺'
            : '申请入驻成为商家'
        }
        onClose={props.onCloseApplyModal}
      >
        <form onSubmit={handleSubmitMerchantApply}>
          <div className="form-grid">
            <div className="form-field full">
              <label className="form-label" htmlFor="ws-apply-name">
                店铺名称
              </label>
              <input
                id="ws-apply-name"
                className="input"
                value={applyName}
                onChange={(e) => setApplyName(e.target.value)}
                placeholder="例如：星海算力节点"
                maxLength={80}
                autoFocus
                required
              />
            </div>

            <div className="form-field full">
              <label className="form-label">计划供给类型（可多选）</label>
              <div className="chip-row">
                {(
                  [
                    ['official_payg', '官方按量'],
                    ['self_hosted', '自部署模型'],
                    ['subscription_relay', '订阅转发'],
                  ] as Array<[ChannelSourceType, string]>
                ).map(([code, label]) => {
                  const selected = applySources.includes(code);
                  return (
                    <button
                      key={code}
                      type="button"
                      className={`chip ${selected ? 'selected' : ''}`}
                      onClick={() => toggleApplySource(code)}
                    >
                      {selected && <Check size={13} strokeWidth={2} />}
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="form-field full">
              <label className="form-label" htmlFor="ws-apply-intro">
                算力简介（可选）
              </label>
              <textarea
                id="ws-apply-intro"
                className="textarea"
                rows={3}
                maxLength={500}
                value={applyIntro}
                onChange={(e) => setApplyIntro(e.target.value)}
                placeholder="简要说明机器规格、上游稳定性或供给计划"
              />
            </div>
          </div>

          {applySources.includes('subscription_relay') && (
            <label className="risk-confirm-row">
              <input
                type="checkbox"
                checked={applyRiskAck}
                onChange={(e) => {
                  setApplyRiskAck(e.target.checked);
                  if (e.target.checked && applyError) setApplyError('');
                }}
              />
              <span>
                我已知悉个人订阅号转发存在上游封号与服务条款风控风险，相关责任由商家自行承担
              </span>
            </label>
          )}

          {applyError && (
            <div className="field-error" style={{ marginTop: 10 }}>
              {applyError}
            </div>
          )}

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseApplyModal}
              disabled={submittingApply}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={
                submittingApply ||
                (applySources.includes('subscription_relay') && !applyRiskAck)
              }
            >
              {submittingApply && <span className="spinner" />}
              {merchantOnboardingMode === 'open' ? '确认即刻开通' : '提交申请'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(rotatingKey)}
        title="重置子 Key 密钥"
        message={`确认重新生成「${rotatingKey?.name ?? ''}」的密钥吗？原密钥将立即失效，该 Key 的额度上限、白名单、模型别名与历史统计均保持不变。`}
        confirmLabel="确认重置"
        danger
        busy={rotatingKeyBusy}
        onConfirm={() => void handleConfirmRotateKey()}
        onClose={props.onCloseRotateKey}
      />

      <ConfirmDialog
        open={Boolean(deletingKey)}
        title="吊销子 Key"
        message={`确认吊销「${deletingKey?.name ?? ''}」吗？吊销后接入该密钥的终端工具将立即停止调用。`}
        confirmLabel="确认吊销"
        danger
        busy={deletingKeyBusy}
        onConfirm={() => void handleConfirmDeleteKey()}
        onClose={props.onCloseDeleteKey}
      />
    </>
  );
}
