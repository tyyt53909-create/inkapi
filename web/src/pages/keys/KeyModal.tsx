import { useEffect, useState, type FormEvent } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  api,
  formatModelAliasesText,
  parseModelAliasesText,
  type ApiKeyView,
  type ChannelProtocol,
  type MemberView,
} from '../../api';

export const KEY_SCOPE_OPTIONS: Array<{ value: ChannelProtocol; label: string }> = [
  { value: 'openai-chat', label: '对话 / Responses' },
  { value: 'openai-responses', label: 'Responses' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'openai-embeddings', label: 'Embeddings' },
  { value: 'openai-rerank', label: 'Rerank' },
  { value: 'openai-images', label: '生图' },
  { value: 'openai-audio-speech', label: 'TTS' },
  { value: 'openai-audio-transcriptions', label: 'ASR' },
];

export function toggleScopeValue(list: string[], value: string): string[] {
  return list.includes(value)
    ? list.filter((s) => s !== value)
    : [...list, value];
}
import { Modal, ToggleSwitch } from '../../components/UiPrimitives';
import { KeyPresetSelector } from '../../components/KeyPresetSelector';
import type { KeyGuardrailPreset } from '../../content/phase1-ux-presets';
import { formatTokens } from '../../utils/format';
import {
  DAILY_LIMIT_PRESETS,
  EXPIRY_PRESETS,
  fromDatetimeLocalValue,
  parseCommaList,
  toDatetimeLocalValue,
  toggleChipInText,
  toPresetFromSources,
  toSourcesFromPreset,
  type SourcePreset,
} from './keys-helpers';

export function KeyModal(props: {
  open: boolean;
  editingKey: ApiKeyView | null;
  members: MemberView[];
  availableGroups: string[];
  exposedModels: string[];
  globalKeyDailyCostCny: number | null;
  exposeUpstreamPoolByDefault: boolean;
  onClose: () => void;
  onReload: () => void;
  onCreatedPlaintextKey: (plaintextKey: string) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { open, editingKey, exposeUpstreamPoolByDefault } = props;

  const [formName, setFormName] = useState('');
  const [formMemberId, setFormMemberId] = useState('');
  const [formAllowedGroups, setFormAllowedGroups] = useState('');
  const [formTotalCostLimit, setFormTotalCostLimit] = useState('');
  const [formEnforceTotalCost, setFormEnforceTotalCost] = useState(false);
  const [formMonthlyCostLimit, setFormMonthlyCostLimit] = useState('');
  const [formEnforceMonthlyCost, setFormEnforceMonthlyCost] = useState(false);
  const [formDailyLimit, setFormDailyLimit] = useState('');
  const [formDailyCostLimit, setFormDailyCostLimit] = useState('');
  const [formEnforceDaily, setFormEnforceDaily] = useState(false);
  const [formEnforceCost, setFormEnforceCost] = useState(false);
  const [formMaxConc, setFormMaxConc] = useState('');
  const [formRpm, setFormRpm] = useState('');
  const [formTpm, setFormTpm] = useState('');
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [formMultiplier, setFormMultiplier] = useState('1');
  const [formExpiresLocal, setFormExpiresLocal] = useState('');
  const [formAllowedModels, setFormAllowedModels] = useState('');
  const [formAllowedIps, setFormAllowedIps] = useState('');
  const [formModelAliases, setFormModelAliases] = useState('');
  const [formSourcePreset, setFormSourcePreset] = useState<SourcePreset>('all');
  const [formScopes, setFormScopes] = useState<string[]>([]);
  const [formExposeUpstream, setFormExposeUpstream] = useState(true);
  const [modelCatalog, setModelCatalog] = useState<string[]>(
    props.exposedModels,
  );
  const [modelSearch, setModelSearch] = useState('');
  const [loadingModels, setLoadingModels] = useState(false);
  const [savingKey, setSavingKey] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (editingKey) {
      setFormName(editingKey.name);
      setFormMemberId(editingKey.memberId ?? '');
      setFormAllowedGroups((editingKey.allowedGroups ?? []).join(', '));
      setFormTotalCostLimit(
        editingKey.totalCostLimitCny !== null &&
          editingKey.totalCostLimitCny !== undefined
          ? String(editingKey.totalCostLimitCny)
          : '',
      );
      setFormEnforceTotalCost(Boolean(editingKey.enforceTotalCostLimit));
      setFormMonthlyCostLimit(
        editingKey.monthlyCostLimitCny !== null &&
          editingKey.monthlyCostLimitCny !== undefined
          ? String(editingKey.monthlyCostLimitCny)
          : '',
      );
      setFormEnforceMonthlyCost(Boolean(editingKey.enforceMonthlyCostLimit));
      setFormDailyLimit(
        editingKey.dailyTokenSoftLimit
          ? String(editingKey.dailyTokenSoftLimit)
          : '',
      );
      setFormDailyCostLimit(
        editingKey.dailyCostSoftLimitCny
          ? String(editingKey.dailyCostSoftLimitCny)
          : '',
      );
      setFormEnforceDaily(editingKey.enforceDailyTokenLimit);
      setFormEnforceCost(Boolean(editingKey.enforceDailyCostLimit));
      setFormMaxConc(
        editingKey.maxConcurrency ? String(editingKey.maxConcurrency) : '',
      );
      setFormRpm(editingKey.rpmLimit ? String(editingKey.rpmLimit) : '');
      setFormTpm(editingKey.tpmLimit ? String(editingKey.tpmLimit) : '');
      setSelectedPresetId(null);
      setFormMultiplier(String(editingKey.priceMultiplier ?? 1));
      setFormExpiresLocal(toDatetimeLocalValue(editingKey.expiresAt));
      setFormAllowedModels((editingKey.allowedModels ?? []).join(', '));
      setFormAllowedIps((editingKey.allowedIps ?? []).join('\n'));
      setFormModelAliases(formatModelAliasesText(editingKey.modelAliases));
      setFormSourcePreset(toPresetFromSources(editingKey.allowedSourceTypes));
      setFormScopes(editingKey.scopes ?? []);
      setFormExposeUpstream(editingKey.exposeUpstreamQuota !== false);
    } else {
      setFormName('');
      setFormMemberId('');
      setFormAllowedGroups('');
      setFormTotalCostLimit('');
      setFormEnforceTotalCost(false);
      setFormMonthlyCostLimit('');
      setFormEnforceMonthlyCost(false);
      setFormDailyLimit('');
      setFormDailyCostLimit('');
      setFormEnforceDaily(false);
      setFormEnforceCost(false);
      setFormMaxConc('2');
      setFormRpm('20');
      setFormTpm('');
      setSelectedPresetId(null);
      setFormMultiplier('1');
      setFormExpiresLocal('');
      setFormAllowedModels('');
      setFormAllowedIps('');
      setFormModelAliases('');
      setFormSourcePreset('all');
      setFormScopes([]);
      setFormExposeUpstream(exposeUpstreamPoolByDefault);
    }
  }, [open, editingKey, exposeUpstreamPoolByDefault]);

  useEffect(() => {
    if (!open) return;
    setModelCatalog(props.exposedModels);
    setModelSearch('');
  }, [open, props.exposedModels]);

  const refreshModelCatalog = async () => {
    if (loadingModels) return;
    setLoadingModels(true);
    try {
      const res = await api.getPlaygroundModels();
      setModelCatalog(
        Array.from(new Set([...props.exposedModels, ...res.models])).sort(),
      );
      props.onToast(`已获取 ${res.models.length} 个可用模型`, 'success');
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '获取可用模型失败',
        'error',
      );
    } finally {
      setLoadingModels(false);
    }
  };

  const parsedDailyVal = formDailyLimit.trim()
    ? Number(formDailyLimit.trim())
    : null;
  const hasValidDailyLimit = Boolean(
    parsedDailyVal !== null &&
      Number.isFinite(parsedDailyVal) &&
      parsedDailyVal >= 1000,
  );
  const parsedCostVal = formDailyCostLimit.trim()
    ? Number(formDailyCostLimit.trim())
    : null;
  const hasValidCostLimit = Boolean(
    parsedCostVal !== null &&
      Number.isFinite(parsedCostVal) &&
      parsedCostVal > 0,
  );
  const effectiveFormCostLimit = hasValidCostLimit
    ? parsedCostVal
    : props.globalKeyDailyCostCny && props.globalKeyDailyCostCny > 0
      ? props.globalKeyDailyCostCny
      : null;
  const canEnforceCost = Boolean(
    effectiveFormCostLimit && effectiveFormCostLimit > 0,
  );
  const parsedTotalCostVal = formTotalCostLimit.trim()
    ? Number(formTotalCostLimit.trim())
    : null;
  const hasValidTotalCostLimit = Boolean(
    parsedTotalCostVal !== null &&
      Number.isFinite(parsedTotalCostVal) &&
      parsedTotalCostVal >= 0 &&
      parsedTotalCostVal <= 10_000_000,
  );
  const parsedMonthlyCostVal = formMonthlyCostLimit.trim()
    ? Number(formMonthlyCostLimit.trim())
    : null;
  const hasValidMonthlyCostLimit = Boolean(
    parsedMonthlyCostVal !== null &&
      Number.isFinite(parsedMonthlyCostVal) &&
      parsedMonthlyCostVal >= 0 &&
      parsedMonthlyCostVal <= 10_000_000,
  );

  const handleSaveKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) {
      props.onToast('请输入子 Key 名称', 'error');
      return;
    }

    let totalCostLimitCny: number | null = null;
    if (formTotalCostLimit.trim()) {
      const val = Number(formTotalCostLimit.trim());
      if (!Number.isFinite(val) || val < 0 || val > 10_000_000) {
        props.onToast('总费用上限需在 0–10,000,000 之间', 'error');
        return;
      }
      const rounded = Math.round(val * 100) / 100;
      if (val > 0 && rounded === 0) {
        props.onToast(
          '总费用上限金额过小（最小精度 ¥0.01，若需归零请直接填 0）',
          'error',
        );
        return;
      }
      totalCostLimitCny = rounded;
    }

    let monthlyCostLimitCny: number | null = null;
    if (formMonthlyCostLimit.trim()) {
      const val = Number(formMonthlyCostLimit.trim());
      if (!Number.isFinite(val) || val < 0 || val > 10_000_000) {
        props.onToast('月费用上限需在 0–10,000,000 之间', 'error');
        return;
      }
      const rounded = Math.round(val * 100) / 100;
      if (val > 0 && rounded === 0) {
        props.onToast(
          '月费用上限金额过小（最小精度 ¥0.01，若需归零请直接填 0）',
          'error',
        );
        return;
      }
      monthlyCostLimitCny = rounded;
    }

    let dailyCostSoftLimitCny: number | null = null;
    if (formDailyCostLimit.trim()) {
      const val = Number(formDailyCostLimit.trim());
      if (!Number.isFinite(val) || val <= 0 || val > 100_000) {
        props.onToast('每日预算上限需在 0.01–100,000 之间', 'error');
        return;
      }
      const rounded = Math.round(val * 100) / 100;
      if (rounded <= 0) {
        props.onToast('每日预算上限金额过小（最小精度 ¥0.01）', 'error');
        return;
      }
      dailyCostSoftLimitCny = rounded;
    }

    let dailyTokenSoftLimit: number | null = null;
    if (formDailyLimit.trim()) {
      const val = Number(formDailyLimit.trim());
      if (
        !Number.isFinite(val) ||
        !Number.isInteger(val) ||
        val < 1000 ||
        val > 1_000_000_000
      ) {
        props.onToast(
          '每日 Token 上限需为 1000–1,000,000,000 之间的整数',
          'error',
        );
        return;
      }
      dailyTokenSoftLimit = val;
    }

    let maxConcurrency: number | null = null;
    if (formMaxConc.trim()) {
      const val = Number(formMaxConc.trim());
      if (!Number.isInteger(val) || val < 1 || val > 200) {
        props.onToast('单人并发上限需为 1–200 之间的整数', 'error');
        return;
      }
      maxConcurrency = val;
    }

    let rpmLimit: number | null = null;
    if (formRpm.trim()) {
      const val = Number(formRpm.trim());
      if (!Number.isInteger(val) || val < 1 || val > 10_000) {
        props.onToast('每分钟请求 RPM 需为 1–10,000 之间的整数', 'error');
        return;
      }
      rpmLimit = val;
    }

    let tpmLimit: number | null = null;
    if (formTpm.trim()) {
      const val = Number(formTpm.trim());
      if (!Number.isInteger(val) || val < 1000 || val > 100_000_000) {
        props.onToast('每分钟 Token (TPM) 需为 1,000–100,000,000 之间的整数', 'error');
        return;
      }
      tpmLimit = val;
    }

    const multiplierVal = formMultiplier.trim()
      ? Number(formMultiplier.trim())
      : 1;
    if (
      !Number.isFinite(multiplierVal) ||
      multiplierVal < 0.01 ||
      multiplierVal > 100
    ) {
      props.onToast('计费倍率需在 0.01–100 之间', 'error');
      return;
    }

    const expiresAt = fromDatetimeLocalValue(formExpiresLocal);
    if (formExpiresLocal.trim() && expiresAt === null) {
      props.onToast('过期时间格式无效', 'error');
      return;
    }

    const parsedAliases = parseModelAliasesText(formModelAliases);
    if (!parsedAliases.ok) {
      props.onToast(parsedAliases.error, 'error');
      return;
    }

    setSavingKey(true);
    try {
      const payload = {
        name: formName.trim(),
        memberId: formMemberId.trim() || null,
        totalCostLimitCny,
        enforceTotalCostLimit: Boolean(
          totalCostLimitCny !== null && formEnforceTotalCost,
        ),
        monthlyCostLimitCny,
        enforceMonthlyCostLimit: Boolean(
          monthlyCostLimitCny !== null && formEnforceMonthlyCost,
        ),
        dailyTokenSoftLimit,
        dailyCostSoftLimitCny,
        enforceDailyTokenLimit: Boolean(
          dailyTokenSoftLimit !== null && formEnforceDaily,
        ),
        enforceDailyCostLimit: Boolean(canEnforceCost && formEnforceCost),
        priceMultiplier: Math.round(multiplierVal * 1000) / 1000,
        expiresAt,
        maxConcurrency,
        rpmLimit,
        tpmLimit,
        allowedModels: parseCommaList(formAllowedModels),
        allowedGroups: parseCommaList(formAllowedGroups),
        allowedSourceTypes: toSourcesFromPreset(
          formSourcePreset,
          editingKey?.allowedSourceTypes,
        ),
        scopes: [...formScopes],
        allowedIps: Array.from(
          new Set(
            formAllowedIps
              .split(/[\r\n,]+/)
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ),
        modelAliases: parsedAliases.aliases,
        exposeUpstreamQuota: formExposeUpstream,
      };

      if (editingKey) {
        await api.updateKey(editingKey.id, payload);
        props.onClose();
        props.onReload();
        props.onToast('子 Key 配置已更新', 'success');
      } else {
        const res = await api.createKey(payload);
        props.onCreatedPlaintextKey(res.plaintextKey);
        props.onClose();
        props.onReload();
        props.onToast('子 Key 已生成', 'success');
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setSavingKey(false);
    }
  };

  const selectedModels = parseCommaList(formAllowedModels);
  const visibleModels = modelCatalog.filter(
    (model) =>
      !modelSearch.trim() ||
      model.toLowerCase().includes(modelSearch.trim().toLowerCase()),
  );

  const selectAllModels = () => {
    setFormAllowedModels(
      Array.from(new Set([...selectedModels, ...modelCatalog])).join(', '),
    );
  };

  const applyOperatorPreset = (preset: KeyGuardrailPreset) => {
    const lim = preset.recommendedLimits;
    setSelectedPresetId(preset.id);
    if (!editingKey && !formName.trim()) {
      setFormName(preset.suggestedKeyNamePrefix);
    }
    setFormDailyCostLimit(
      lim.dailyCostSoftLimitCny !== null
        ? String(lim.dailyCostSoftLimitCny)
        : '',
    );
    setFormEnforceCost(lim.dailyCostSoftLimitCny !== null);
    setFormTotalCostLimit(
      lim.totalCostLimitCny !== null ? String(lim.totalCostLimitCny) : '',
    );
    setFormEnforceTotalCost(lim.totalCostLimitCny !== null);
    setFormRpm(lim.rpmLimit !== null ? String(lim.rpmLimit) : '');
    setFormTpm(lim.tpmLimit !== null ? String(lim.tpmLimit) : '');
    setFormMaxConc(
      lim.maxConcurrency !== null ? String(lim.maxConcurrency) : '',
    );
    setFormSourcePreset(toPresetFromSources(lim.allowedSourceTypes));
    if (lim.expiryDays) {
      setFormExpiresLocal(
        toDatetimeLocalValue(Date.now() + lim.expiryDays * 86_400_000),
      );
    } else {
      setFormExpiresLocal('');
    }
  };

  return (
    <Modal
      open={open}
      title={editingKey ? '编辑子 Key 配额与权限' : '签发子 Key'}
      onClose={props.onClose}
    >
      <form onSubmit={handleSaveKey}>
        {!editingKey && (
          <KeyPresetSelector
            selectedPresetId={selectedPresetId}
            useCnyLabel={true}
            onSelectPreset={applyOperatorPreset}
          />
        )}
        <div className="form-grid">
          <div className="form-field">
            <label className="form-label">名称 / 归属标识</label>
            <input
              className="input"
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder="例如：macbook-claude-code"
              required
              autoFocus
            />
          </div>

          <div className="form-field">
            <label className="form-label">归属成员 / 团队钱包（可选）</label>
            <select
              className="select"
              value={formMemberId}
              onChange={(e) => setFormMemberId(e.target.value)}
            >
              <option value="">无（独立子 Key）</option>
              {props.members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                  {!m.enabled ? '（已停用）' : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field full">
            <label className="form-label">
              允许渠道分组（逗号分隔；留空继承成员或不限）
            </label>
            <input
              className="input mono"
              value={formAllowedGroups}
              onChange={(e) => setFormAllowedGroups(e.target.value)}
              placeholder="例如：default, relay"
            />
            {props.availableGroups.length > 0 && (
              <div className="chip-row" style={{ marginTop: 2 }}>
                {props.availableGroups.map((g) => {
                  const selected = parseCommaList(formAllowedGroups).includes(g);
                  return (
                    <button
                      key={g}
                      type="button"
                      className={`chip mono ${selected ? 'selected' : ''}`}
                      style={{ height: 25, fontSize: 11.5 }}
                      onClick={() =>
                        toggleChipInText(
                          formAllowedGroups,
                          g,
                          setFormAllowedGroups,
                        )
                      }
                    >
                      {g}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="form-field">
            <label className="form-label">总费用上限（¥ CNY，可选）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={0}
              max={10000000}
              value={formTotalCostLimit}
              onChange={(e) => {
                setFormTotalCostLimit(e.target.value);
                if (!e.target.value.trim()) setFormEnforceTotalCost(false);
              }}
              placeholder="例如：100"
            />
          </div>

          <div className="form-field">
            <label className="form-label">每日预算上限（¥ CNY，可选）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={0.01}
              max={100000}
              value={formDailyCostLimit}
              onChange={(e) => {
                const val = e.target.value;
                setFormDailyCostLimit(val);
                if (
                  !val.trim() &&
                  !(
                    props.globalKeyDailyCostCny &&
                    props.globalKeyDailyCostCny > 0
                  )
                ) {
                  setFormEnforceCost(false);
                }
              }}
              placeholder={
                props.globalKeyDailyCostCny && props.globalKeyDailyCostCny > 0
                  ? `留空沿用全局 ¥${props.globalKeyDailyCostCny}`
                  : '例如：10'
              }
            />
          </div>

          <div
            className="form-field"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingTop: 2,
            }}
          >
            <span
              className="form-label"
              style={{
                margin: 0,
                color: hasValidTotalCostLimit ? 'var(--fg)' : 'var(--meta)',
              }}
            >
              超总限 429 熔断
            </span>
            <ToggleSwitch
              checked={hasValidTotalCostLimit && formEnforceTotalCost}
              onChange={setFormEnforceTotalCost}
              disabled={!hasValidTotalCostLimit}
              ariaLabel="超总限 429 熔断"
            />
          </div>

          <div
            className="form-field"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingTop: 2,
            }}
          >
            <span
              className="form-label"
              style={{
                margin: 0,
                color: canEnforceCost ? 'var(--fg)' : 'var(--meta)',
              }}
            >
              超日预算 429 熔断
            </span>
            <ToggleSwitch
              checked={canEnforceCost && formEnforceCost}
              onChange={setFormEnforceCost}
              disabled={!canEnforceCost}
              ariaLabel="超日预算 429 熔断"
            />
          </div>

          <div className="form-field">
            <label className="form-label">月费用上限（¥ CNY，可选）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={0}
              max={10000000}
              value={formMonthlyCostLimit}
              onChange={(e) => {
                setFormMonthlyCostLimit(e.target.value);
                if (!e.target.value.trim()) setFormEnforceMonthlyCost(false);
              }}
              placeholder="例如：300"
            />
          </div>

          <div
            className="form-field"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingTop: 2,
            }}
          >
            <span
              className="form-label"
              style={{
                margin: 0,
                color: hasValidMonthlyCostLimit ? 'var(--fg)' : 'var(--meta)',
              }}
            >
              超月限 403 熔断
            </span>
            <ToggleSwitch
              checked={hasValidMonthlyCostLimit && formEnforceMonthlyCost}
              onChange={setFormEnforceMonthlyCost}
              disabled={!hasValidMonthlyCostLimit}
              ariaLabel="超月限 403 熔断"
            />
          </div>

          <div className="form-field full">
            <label className="form-label">
              每日 Token 上限（可选
              {hasValidDailyLimit
                ? ` · 约 ${formatTokens(parsedDailyVal!)}`
                : ''}
              ）
            </label>
            <div className="input-row" style={{ flexWrap: 'wrap' }}>
              <input
                className="input tabular"
                style={{ flex: '1 1 160px' }}
                type="number"
                min={1000}
                value={formDailyLimit}
                onChange={(e) => setFormDailyLimit(e.target.value)}
                placeholder="例如：2000000"
              />
              <div className="chip-row">
                {DAILY_LIMIT_PRESETS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    className={`chip tabular ${formDailyLimit === p.value ? 'selected' : ''}`}
                    style={{ height: 30, fontSize: 11.5 }}
                    onClick={() => setFormDailyLimit(p.value)}
                  >
                    {p.label}
                  </button>
                ))}
                {formDailyLimit && (
                  <button
                    type="button"
                    className="chip"
                    style={{ height: 30, fontSize: 11.5 }}
                    onClick={() => {
                      setFormDailyLimit('');
                      setFormEnforceDaily(false);
                    }}
                  >
                    不限
                  </button>
                )}
              </div>
            </div>
          </div>

          <div
            className="form-field full"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <span
              className="form-label"
              style={{
                margin: 0,
                color: hasValidDailyLimit ? 'var(--fg)' : 'var(--meta)',
              }}
            >
              超每日 Token 直接拦截（返回 429）
            </span>
            <ToggleSwitch
              checked={hasValidDailyLimit && formEnforceDaily}
              onChange={setFormEnforceDaily}
              disabled={!hasValidDailyLimit}
              ariaLabel="超每日 Token 拦截"
            />
          </div>

          <div className="form-field">
            <label className="form-label">单人并发上限</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={200}
              value={formMaxConc}
              onChange={(e) => setFormMaxConc(e.target.value)}
              placeholder="留空不限"
            />
          </div>

          <div className="form-field">
            <label className="form-label">每分钟请求 RPM</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={10000}
              value={formRpm}
              onChange={(e) => setFormRpm(e.target.value)}
              placeholder="留空不限"
            />
          </div>

          <div className="form-field">
            <label className="form-label">每分钟 Token 上限 (TPM)</label>
            <input
              className="input tabular"
              type="number"
              min={1000}
              max={100000000}
              value={formTpm}
              onChange={(e) => setFormTpm(e.target.value)}
              placeholder="例如：120000（留空不限）"
            />
          </div>

          <div className="form-field">
            <label className="form-label">计费倍率（0.01–100）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={0.01}
              max={100}
              value={formMultiplier}
              onChange={(e) => setFormMultiplier(e.target.value)}
              placeholder="1.0"
            />
          </div>

          <div className="form-field">
            <label className="form-label">过期时间（可选）</label>
            <input
              className="input tabular"
              type="datetime-local"
              value={formExpiresLocal}
              onChange={(e) => setFormExpiresLocal(e.target.value)}
            />
          </div>

          <div className="form-field full" style={{ marginTop: -6 }}>
            <div className="chip-row">
              {EXPIRY_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className={`chip ${
                    p.days === null && !formExpiresLocal ? 'selected' : ''
                  }`}
                  style={{ height: 26, fontSize: 11.5 }}
                  onClick={() => {
                    if (p.days === null) {
                      setFormExpiresLocal('');
                    } else {
                      setFormExpiresLocal(
                        toDatetimeLocalValue(Date.now() + p.days * 86_400_000),
                      );
                    }
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="form-field full">
            <label className="form-label">
              允许调用的模型（留空允许全部）
            </label>
            <div className="model-picker">
              <div className="model-picker-toolbar">
                <input
                  className="input model-picker-search"
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  placeholder="搜索模型 ID…"
                  aria-label="搜索可用模型"
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={selectAllModels}
                  disabled={modelCatalog.length === 0}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setFormAllowedModels('')}
                  disabled={selectedModels.length === 0}
                >
                  清空
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void refreshModelCatalog()}
                  disabled={loadingModels}
                  title="从当前渠道池获取可用模型"
                >
                  <RefreshCw
                    size={12}
                    strokeWidth={1.7}
                    className={loadingModels ? 'icon-spin' : ''}
                  />
                  刷新列表
                </button>
                <span className="model-picker-count tabular">
                  {selectedModels.length} / {modelCatalog.length} 已选
                </span>
              </div>

              {visibleModels.length === 0 ? (
                <div className="model-picker-empty">
                  {modelCatalog.length === 0
                    ? '暂无可用模型，可先刷新列表或手动填写'
                    : '没有匹配的模型'}
                </div>
              ) : (
                <div className="model-picker-grid">
                  {visibleModels.map((model) => {
                    const selected = selectedModels.includes(model);
                    return (
                      <label
                        key={model}
                        className={`model-option ${selected ? 'selected' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() =>
                            toggleChipInText(
                              formAllowedModels,
                              model,
                              setFormAllowedModels,
                            )
                          }
                        />
                        <span className="mono">{model}</span>
                      </label>
                    );
                  })}
                </div>
              )}

              <input
                className="input mono"
                value={formAllowedModels}
                onChange={(e) => setFormAllowedModels(e.target.value)}
                placeholder="留空 = 全部可用；也可手动输入逗号分隔的模型 ID"
                aria-label="自定义允许模型"
              />
            </div>
          </div>

          <div className="form-field full">
            <label className="form-label">
              协议 Scope（留空不限；勾选后仅允许所选协议）
            </label>
            <div className="chip-row">
              {KEY_SCOPE_OPTIONS.map((opt) => {
                const selected = formScopes.includes(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`chip mono ${selected ? 'selected' : ''}`}
                    style={{ height: 26, fontSize: 11.5 }}
                    onClick={() =>
                      setFormScopes(toggleScopeValue(formScopes, opt.value))
                    }
                  >
                    {opt.label}
                  </button>
                );
              })}
              {formScopes.length > 0 && (
                <button
                  type="button"
                  className="chip"
                  style={{ height: 26, fontSize: 11.5 }}
                  onClick={() => setFormScopes([])}
                >
                  不限
                </button>
              )}
            </div>
          </div>

          <div className="form-field full">
            <label className="form-label">资源来源范围</label>
            <select
              className="select"
              value={formSourcePreset}
              onChange={(e) =>
                setFormSourcePreset(e.target.value as SourcePreset)
              }
            >
              {editingKey &&
                toPresetFromSources(editingKey.allowedSourceTypes) ===
                  'custom' && (
                  <option value="custom">保持当前自定义来源范围</option>
                )}
              <option value="all">全部来源（跟随钱包 / 不限制）</option>
              <option value="no_sub">拒用订阅转发（仅官方按量 + 自部署）</option>
              <option value="official_only">仅官方按量</option>
            </select>
          </div>

          <div className="form-field full">
            <label className="form-label" htmlFor="op-key-model-aliases">
              模型别名映射（可选，每行一条 源模型=目标模型）
            </label>
            <textarea
              id="op-key-model-aliases"
              className="textarea mono"
              rows={2}
              value={formModelAliases}
              onChange={(e) => setFormModelAliases(e.target.value)}
              placeholder="例如：claude-*=deepseek-v4.1-flash"
            />
          </div>

          <div className="form-field full">
            <label className="form-label" htmlFor="op-key-allowed-ips">
              IP / CIDR 访问白名单（可选，留空允许全部 IP）
            </label>
            <textarea
              id="op-key-allowed-ips"
              className="textarea mono"
              rows={2}
              value={formAllowedIps}
              onChange={(e) => setFormAllowedIps(e.target.value)}
              placeholder="每行或逗号分隔一条，例如：203.0.113.5 或 10.0.0.0/8"
            />
          </div>

          <div
            className="form-field full"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingTop: 4,
            }}
          >
            <span className="form-label" style={{ margin: 0, color: 'var(--fg)' }}>
              允许此 Key 查看脱敏上游池汇总额度
            </span>
            <ToggleSwitch
              checked={formExposeUpstream}
              onChange={setFormExposeUpstream}
              ariaLabel="允许查看脱敏上游池汇总额度"
            />
          </div>
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={props.onClose}
          >
            取消
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={savingKey}
          >
            {savingKey && <span className="spinner" />}
            {editingKey ? '保存修改' : '生成 Key'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
