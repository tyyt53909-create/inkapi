import { GitBranch, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  api,
  type RoutingGroupRule,
  type RoutingGroupStrategy,
  type SystemSettings,
} from '../../api';
import { ToggleSwitch } from '../UiPrimitives';

interface DraftGroup {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  strategy: RoutingGroupStrategy;
  modelsText: string;
  shortPromptMaxChars: string;
  shortModel: string;
}

const STRATEGY_OPTIONS: Array<{ value: RoutingGroupStrategy; label: string }> = [
  { value: 'ordered_fallback', label: '顺序降级兜底' },
  { value: 'cost_first', label: '低价优先' },
  { value: 'length_split', label: '长短分流' },
];

function toDraft(g: RoutingGroupRule): DraftGroup {
  return {
    id: g.id,
    name: g.name,
    description: g.description ?? '',
    enabled: g.enabled,
    strategy: g.strategy,
    modelsText: g.models.join(', '),
    shortPromptMaxChars: String(g.shortPromptMaxChars || 1200),
    shortModel: g.shortModel ?? '',
  };
}

function parseModels(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ).slice(0, 8);
}

export function RoutingGroupsSection(props: {
  settings: SystemSettings;
  onSettingsUpdated: (next: SystemSettings) => void;
  onUpdated: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [drafts, setDrafts] = useState<DraftGroup[]>(() =>
    (props.settings.routingGroups ?? []).map(toDraft),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setDrafts((props.settings.routingGroups ?? []).map(toDraft));
  }, [props.settings.routingGroups]);

  const updateDraft = (idx: number, patch: Partial<DraftGroup>) => {
    setDrafts((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    );
  };

  const addPresetCoding = () => {
    const fallbackModel = props.settings.publicModelId || 'deepseek-v4.1-flash';
    setDrafts((prev) => [
      ...prev,
      {
        id: `rg_${Date.now()}`,
        name: prev.some((d) => d.name === 'auto/coding')
          ? `auto/coding-${prev.length + 1}`
          : 'auto/coding',
        description: '主力模型限流或超长时自动无缝降级',
        enabled: true,
        strategy: 'ordered_fallback',
        modelsText:
          fallbackModel === 'claude-sonnet-4.6'
            ? 'claude-sonnet-4.6, deepseek-v4.1-flash'
            : `claude-sonnet-4.6, ${fallbackModel}`,
        shortPromptMaxChars: '1200',
        shortModel: fallbackModel,
      },
    ]);
  };

  const addBlankGroup = () => {
    setDrafts((prev) => [
      ...prev,
      {
        id: `rg_${Date.now()}`,
        name: `auto/group-${prev.length + 1}`,
        description: '',
        enabled: true,
        strategy: 'ordered_fallback',
        modelsText: props.settings.publicModelId || 'deepseek-v4.1-flash',
        shortPromptMaxChars: '1200',
        shortModel: '',
      },
    ]);
  };

  const removeDraft = (idx: number) => {
    setDrafts((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSave = async () => {
    setError('');
    const seen = new Set<string>();
    const normalized: RoutingGroupRule[] = [];
    for (const d of drafts) {
      const name = d.name.trim();
      if (!name) {
        setError('存在未填写虚拟模型名的路由组');
        return;
      }
      const lower = name.toLowerCase();
      if (seen.has(lower)) {
        setError(`路由组名称重复：${name}`);
        return;
      }
      const models = parseModels(d.modelsText);
      if (models.length === 0) {
        setError(`路由组「${name}」至少需要填写 1 个目标模型`);
        return;
      }
      seen.add(lower);
      const maxChars = Math.max(
        100,
        Math.min(200_000, Math.round(Number(d.shortPromptMaxChars) || 1200)),
      );
      normalized.push({
        id: d.id,
        name,
        description: d.description.trim(),
        enabled: d.enabled,
        strategy: d.strategy,
        models,
        shortPromptMaxChars: maxChars,
        shortModel: d.shortModel.trim(),
      });
    }

    setSaving(true);
    try {
      const res = await api.updateSettings({ routingGroups: normalized });
      props.onSettingsUpdated(res.settings);
      props.onUpdated();
      props.onToast('虚拟路由组已保存', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存虚拟路由组失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="section-divider">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: 10,
        }}
      >
        <span
          className="form-label"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          <GitBranch size={14} strokeWidth={1.8} color="var(--accent)" />
          虚拟路由组（跨模型自动降级 / 成本分流）
        </span>

        <div className="flex-inline-wrap" style={{ gap: 6 }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={addPresetCoding}
          >
            <Plus size={13} strokeWidth={2} />
            添加 auto/coding 预设
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={addBlankGroup}
          >
            新建路由组
          </button>
        </div>
      </div>

      {drafts.length === 0 ? (
        <div className="rg-empty-bar">
          <span>
            尚未配置虚拟路由组。客户端也可随时用{' '}
            <code className="mono">@渠道名/模型名</code> 显式点名指定某条渠道。
          </span>
        </div>
      ) : (
        <div className="rg-list">
          {drafts.map((d, idx) => (
            <div key={d.id} className="rg-card">
              <div className="rg-card-top">
                <input
                  className="input mono"
                  style={{ height: 34, maxWidth: 200, fontWeight: 600 }}
                  value={d.name}
                  onChange={(e) => updateDraft(idx, { name: e.target.value })}
                  placeholder="auto/coding"
                  aria-label="虚拟模型名称"
                />
                <select
                  className="select"
                  style={{ height: 34, width: 'auto', minWidth: 132 }}
                  value={d.strategy}
                  onChange={(e) =>
                    updateDraft(idx, {
                      strategy: e.target.value as RoutingGroupStrategy,
                    })
                  }
                  aria-label="调度策略"
                >
                  {STRATEGY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <div style={{ flex: 1 }} />
                <ToggleSwitch
                  checked={d.enabled}
                  onChange={(next) => updateDraft(idx, { enabled: next })}
                  ariaLabel={`启用路由组 ${d.name}`}
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  onClick={() => removeDraft(idx)}
                  title="删除路由组"
                  aria-label="删除路由组"
                >
                  <Trash2 size={14} strokeWidth={1.7} />
                </button>
              </div>

              <div className="form-field" style={{ marginTop: 8 }}>
                <label className="form-label" style={{ fontSize: 11.5 }}>
                  降级模型链（按顺位用逗号分隔，限流 / 余额耗尽 / 上下文超限时自动切换下一顺位）
                </label>
                <input
                  className="input mono"
                  style={{ height: 34, fontSize: 12.5 }}
                  value={d.modelsText}
                  onChange={(e) =>
                    updateDraft(idx, { modelsText: e.target.value })
                  }
                  placeholder="claude-sonnet-4.6, deepseek-v4.1-flash"
                />
              </div>

              {d.strategy === 'length_split' && (
                <div className="form-grid" style={{ marginTop: 8 }}>
                  <div className="form-field">
                    <label className="form-label" style={{ fontSize: 11.5 }}>
                      短请求阈值（约字符数）
                    </label>
                    <input
                      className="input tabular"
                      type="number"
                      min={100}
                      max={200000}
                      style={{ height: 34 }}
                      value={d.shortPromptMaxChars}
                      onChange={(e) =>
                        updateDraft(idx, {
                          shortPromptMaxChars: e.target.value,
                        })
                      }
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label" style={{ fontSize: 11.5 }}>
                      短请求优先模型（留空取链路末位）
                    </label>
                    <input
                      className="input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      value={d.shortModel}
                      onChange={(e) =>
                        updateDraft(idx, { shortModel: e.target.value })
                      }
                      placeholder="deepseek-v4.1-flash"
                    />
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {error && (
        <div style={{ marginTop: 8, fontSize: 12.5, color: 'var(--danger)' }}>
          {error}
        </div>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          marginTop: 12,
        }}
      >
        <span className="stat-meta" style={{ margin: 0 }}>
          点名直连单渠道语法：<code className="mono">@渠道名/模型名</code>
        </span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void handleSave()}
          disabled={saving}
        >
          {saving ? '保存中…' : '保存虚拟路由组'}
        </button>
      </div>
    </div>
  );
}
