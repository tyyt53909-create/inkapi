import { useEffect, useState, type FormEvent } from 'react';
import { api, type MemberView } from '../../api';
import { Modal, ToggleSwitch } from '../../components/UiPrimitives';
import {
  parseCommaList,
  toggleChipInText,
  toPresetFromSources,
  toSourcesFromPreset,
  type SourcePreset,
} from './keys-helpers';

export function MemberModal(props: {
  open: boolean;
  editingMember: MemberView | null;
  availableGroups: string[];
  exposedModels: string[];
  onClose: () => void;
  onReload: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { open, editingMember } = props;

  const [memName, setMemName] = useState('');
  const [memTotalLimit, setMemTotalLimit] = useState('');
  const [memEnforceTotal, setMemEnforceTotal] = useState(true);
  const [memDailyLimit, setMemDailyLimit] = useState('');
  const [memEnforceDaily, setMemEnforceDaily] = useState(false);
  const [memMonthlyLimit, setMemMonthlyLimit] = useState('');
  const [memEnforceMonthly, setMemEnforceMonthly] = useState(false);
  const [memAllowedGroups, setMemAllowedGroups] = useState('');
  const [memAllowedModels, setMemAllowedModels] = useState('');
  const [memSourcePreset, setMemSourcePreset] = useState<SourcePreset>('all');
  const [memNotes, setMemNotes] = useState('');
  const [savingMember, setSavingMember] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (editingMember) {
      setMemName(editingMember.name);
      setMemTotalLimit(
        editingMember.totalCostLimitCny !== null &&
          editingMember.totalCostLimitCny !== undefined
          ? String(editingMember.totalCostLimitCny)
          : '',
      );
      setMemEnforceTotal(editingMember.enforceTotalCostLimit);
      setMemDailyLimit(
        editingMember.dailyCostLimitCny !== null &&
          editingMember.dailyCostLimitCny !== undefined
          ? String(editingMember.dailyCostLimitCny)
          : '',
      );
      setMemEnforceDaily(editingMember.enforceDailyCostLimit);
      setMemMonthlyLimit(
        editingMember.monthlyCostLimitCny !== null &&
          editingMember.monthlyCostLimitCny !== undefined
          ? String(editingMember.monthlyCostLimitCny)
          : '',
      );
      setMemEnforceMonthly(Boolean(editingMember.enforceMonthlyCostLimit));
      setMemAllowedGroups((editingMember.allowedGroups ?? []).join(', '));
      setMemAllowedModels((editingMember.allowedModels ?? []).join(', '));
      setMemSourcePreset(toPresetFromSources(editingMember.allowedSourceTypes));
      setMemNotes(editingMember.notes ?? '');
    } else {
      setMemName('');
      setMemTotalLimit('');
      setMemEnforceTotal(true);
      setMemDailyLimit('');
      setMemEnforceDaily(false);
      setMemMonthlyLimit('');
      setMemEnforceMonthly(false);
      setMemAllowedGroups('');
      setMemAllowedModels('');
      setMemSourcePreset('all');
      setMemNotes('');
    }
  }, [open, editingMember]);

  const memTotalVal = memTotalLimit.trim()
    ? Number(memTotalLimit.trim())
    : null;
  const hasValidMemTotal = Boolean(
    memTotalVal !== null &&
      Number.isFinite(memTotalVal) &&
      memTotalVal >= 0 &&
      memTotalVal <= 10_000_000,
  );
  const memDailyVal = memDailyLimit.trim()
    ? Number(memDailyLimit.trim())
    : null;
  const hasValidMemDaily = Boolean(
    memDailyVal !== null &&
      Number.isFinite(memDailyVal) &&
      memDailyVal > 0 &&
      memDailyVal <= 1_000_000,
  );
  const memMonthlyVal = memMonthlyLimit.trim()
    ? Number(memMonthlyLimit.trim())
    : null;
  const hasValidMemMonthly = Boolean(
    memMonthlyVal !== null &&
      Number.isFinite(memMonthlyVal) &&
      memMonthlyVal >= 0 &&
      memMonthlyVal <= 10_000_000,
  );

  const handleSaveMember = async (e: FormEvent) => {
    e.preventDefault();
    if (!memName.trim()) {
      props.onToast('请输入成员或团队名称', 'error');
      return;
    }

    let totalCostLimitCny: number | null = null;
    if (memTotalLimit.trim()) {
      const val = Number(memTotalLimit.trim());
      if (!Number.isFinite(val) || val < 0 || val > 10_000_000) {
        props.onToast('共享总费用上限需在 0–10,000,000 之间', 'error');
        return;
      }
      const rounded = Math.round(val * 100) / 100;
      if (val > 0 && rounded === 0) {
        props.onToast(
          '共享总费用上限金额过小（最小精度 ¥0.01，若需归零请直接填 0）',
          'error',
        );
        return;
      }
      totalCostLimitCny = rounded;
    }

    let dailyCostLimitCny: number | null = null;
    if (memDailyLimit.trim()) {
      const val = Number(memDailyLimit.trim());
      if (!Number.isFinite(val) || val <= 0 || val > 1_000_000) {
        props.onToast('共享每日费用上限需在 0.01–1,000,000 之间', 'error');
        return;
      }
      const rounded = Math.round(val * 100) / 100;
      if (rounded <= 0) {
        props.onToast('共享每日费用上限金额过小（最小精度 ¥0.01）', 'error');
        return;
      }
      dailyCostLimitCny = rounded;
    }

    let monthlyCostLimitCny: number | null = null;
    if (memMonthlyLimit.trim()) {
      const val = Number(memMonthlyLimit.trim());
      if (!Number.isFinite(val) || val < 0 || val > 10_000_000) {
        props.onToast('共享月费用上限需在 0–10,000,000 之间', 'error');
        return;
      }
      const rounded = Math.round(val * 100) / 100;
      if (val > 0 && rounded === 0) {
        props.onToast(
          '共享月费用上限金额过小（最小精度 ¥0.01，若需归零请直接填 0）',
          'error',
        );
        return;
      }
      monthlyCostLimitCny = rounded;
    }

    setSavingMember(true);
    try {
      const payload = {
        name: memName.trim(),
        totalCostLimitCny,
        enforceTotalCostLimit: Boolean(
          totalCostLimitCny !== null && memEnforceTotal,
        ),
        dailyCostLimitCny,
        enforceDailyCostLimit: Boolean(
          dailyCostLimitCny !== null && memEnforceDaily,
        ),
        monthlyCostLimitCny,
        enforceMonthlyCostLimit: Boolean(
          monthlyCostLimitCny !== null && memEnforceMonthly,
        ),
        allowedGroups: parseCommaList(memAllowedGroups),
        allowedModels: parseCommaList(memAllowedModels),
        allowedSourceTypes: toSourcesFromPreset(
          memSourcePreset,
          editingMember?.allowedSourceTypes,
        ),
        notes: memNotes.trim(),
      };
      if (editingMember) {
        await api.updateMember(editingMember.id, payload);
        props.onToast('成员钱包已更新', 'success');
      } else {
        await api.createMember(payload);
        props.onToast('已新建成员钱包', 'success');
      }
      props.onClose();
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setSavingMember(false);
    }
  };

  return (
    <Modal
      open={open}
      title={editingMember ? '编辑成员 / 团队钱包' : '新建成员 / 团队钱包'}
      onClose={props.onClose}
    >
      <form onSubmit={handleSaveMember}>
        <div className="form-grid">
          <div className="form-field full">
            <label className="form-label">成员 / 团队名称</label>
            <input
              className="input"
              value={memName}
              onChange={(e) => setMemName(e.target.value)}
              placeholder="例如：前端研发组 / 张三"
              required
              autoFocus
            />
          </div>

          <div className="form-field">
            <label className="form-label">共享总费用上限（¥ CNY，可选）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={0}
              max={10000000}
              value={memTotalLimit}
              onChange={(e) => {
                setMemTotalLimit(e.target.value);
                if (!e.target.value.trim()) setMemEnforceTotal(false);
              }}
              placeholder="例如：500"
            />
          </div>

          <div className="form-field">
            <label className="form-label">共享每日费用上限（¥ CNY，可选）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={0.01}
              max={1000000}
              value={memDailyLimit}
              onChange={(e) => {
                setMemDailyLimit(e.target.value);
                if (!e.target.value.trim()) setMemEnforceDaily(false);
              }}
              placeholder="例如：30"
            />
          </div>

          <div className="form-field">
            <label className="form-label">共享月费用上限（¥ CNY，可选）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={0}
              max={10000000}
              value={memMonthlyLimit}
              onChange={(e) => {
                setMemMonthlyLimit(e.target.value);
                if (!e.target.value.trim()) setMemEnforceMonthly(false);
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
            }}
          >
            <span
              className="form-label"
              style={{
                margin: 0,
                color: hasValidMemTotal ? 'var(--fg)' : 'var(--meta)',
              }}
            >
              超总限 429 熔断
            </span>
            <ToggleSwitch
              checked={hasValidMemTotal && memEnforceTotal}
              onChange={setMemEnforceTotal}
              disabled={!hasValidMemTotal}
              ariaLabel="成员超总限 429 熔断"
            />
          </div>

          <div
            className="form-field"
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
                color: hasValidMemDaily ? 'var(--fg)' : 'var(--meta)',
              }}
            >
              超日限 429 熔断
            </span>
            <ToggleSwitch
              checked={hasValidMemDaily && memEnforceDaily}
              onChange={setMemEnforceDaily}
              disabled={!hasValidMemDaily}
              ariaLabel="成员超日限 429 熔断"
            />
          </div>

          <div
            className="form-field"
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
                color: hasValidMemMonthly ? 'var(--fg)' : 'var(--meta)',
              }}
            >
              超月限 403 熔断
            </span>
            <ToggleSwitch
              checked={hasValidMemMonthly && memEnforceMonthly}
              onChange={setMemEnforceMonthly}
              disabled={!hasValidMemMonthly}
              ariaLabel="成员超月限 403 熔断"
            />
          </div>

          <div className="form-field full">
            <label className="form-label">
              允许渠道分组（逗号分隔；留空不限分组）
            </label>
            <input
              className="input mono"
              value={memAllowedGroups}
              onChange={(e) => setMemAllowedGroups(e.target.value)}
              placeholder="例如：default, relay"
            />
            {props.availableGroups.length > 0 && (
              <div className="chip-row" style={{ marginTop: 2 }}>
                {props.availableGroups.map((g) => {
                  const selected = parseCommaList(memAllowedGroups).includes(g);
                  return (
                    <button
                      key={g}
                      type="button"
                      className={`chip mono ${selected ? 'selected' : ''}`}
                      style={{ height: 25, fontSize: 11.5 }}
                      onClick={() =>
                        toggleChipInText(
                          memAllowedGroups,
                          g,
                          setMemAllowedGroups,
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

          <div className="form-field full">
            <label className="form-label">
              允许调用的模型（可选，逗号分隔；留空允许全部）
            </label>
            <input
              className="input mono"
              value={memAllowedModels}
              onChange={(e) => setMemAllowedModels(e.target.value)}
              placeholder="例如：deepseek-v4.1-flash"
            />
            {props.exposedModels.length > 0 && (
              <div className="chip-row" style={{ marginTop: 2 }}>
                {props.exposedModels.slice(0, 8).map((m) => {
                  const selected = parseCommaList(memAllowedModels).includes(m);
                  return (
                    <button
                      key={m}
                      type="button"
                      className={`chip mono ${selected ? 'selected' : ''}`}
                      style={{ height: 25, fontSize: 11 }}
                      onClick={() =>
                        toggleChipInText(
                          memAllowedModels,
                          m,
                          setMemAllowedModels,
                        )
                      }
                    >
                      {m}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="form-field full">
            <label className="form-label">钱包允许的资源来源范围</label>
            <select
              className="select"
              value={memSourcePreset}
              onChange={(e) =>
                setMemSourcePreset(e.target.value as SourcePreset)
              }
            >
              {editingMember &&
                toPresetFromSources(editingMember.allowedSourceTypes) ===
                  'custom' && (
                  <option value="custom">保持当前自定义来源范围</option>
                )}
              <option value="all">全部来源（不限制）</option>
              <option value="no_sub">拒用订阅转发（仅官方按量 + 自部署）</option>
              <option value="official_only">仅官方按量</option>
            </select>
          </div>

          <div className="form-field full">
            <label className="form-label">备注（可选）</label>
            <input
              className="input"
              value={memNotes}
              onChange={(e) => setMemNotes(e.target.value)}
              placeholder="例如：按月充值结算"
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
            disabled={savingMember}
          >
            {savingMember && <span className="spinner" />}
            {editingMember ? '保存修改' : '创建成员'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
