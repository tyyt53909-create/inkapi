import { Coins, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, type ModelPricingRule, type SystemSettings } from '../../api';

interface PricingDraftRow {
  pattern: string;
  label: string;
  inputPerM: string;
  cacheReadPerM: string;
  cacheWritePerM: string;
  outputPerM: string;
  perRequestCny: string;
  offPeakDiscount: boolean;
}

const DEFAULT_PRICING_DRAFTS: PricingDraftRow[] = [
  {
    pattern: '*flash*',
    label: 'DeepSeek Flash',
    inputPerM: '1',
    cacheReadPerM: '0.02',
    cacheWritePerM: '',
    outputPerM: '4',
    perRequestCny: '',
    offPeakDiscount: true,
  },
  {
    pattern: '*reasoner*',
    label: 'DeepSeek Reasoner / R1',
    inputPerM: '4',
    cacheReadPerM: '1',
    cacheWritePerM: '',
    outputPerM: '16',
    perRequestCny: '',
    offPeakDiscount: true,
  },
  {
    pattern: '*pro*',
    label: 'Pro / 高阶模型',
    inputPerM: '4',
    cacheReadPerM: '0.4',
    cacheWritePerM: '',
    outputPerM: '16',
    perRequestCny: '',
    offPeakDiscount: true,
  },
  {
    pattern: '*',
    label: '默认参考价',
    inputPerM: '1',
    cacheReadPerM: '0.02',
    cacheWritePerM: '',
    outputPerM: '4',
    perRequestCny: '',
    offPeakDiscount: true,
  },
];

const MAX_PRICING_RULES = 40;

function ruleToDraft(r: ModelPricingRule): PricingDraftRow {
  return {
    pattern: r.pattern,
    label: r.label,
    inputPerM: String(r.inputPerM),
    cacheReadPerM: String(r.cacheReadPerM),
    cacheWritePerM:
      r.cacheWritePerM !== undefined && r.cacheWritePerM !== null
        ? String(r.cacheWritePerM)
        : '',
    outputPerM: String(r.outputPerM),
    perRequestCny:
      r.perRequestCny !== undefined && r.perRequestCny !== null && r.perRequestCny > 0
        ? String(r.perRequestCny)
        : '',
    offPeakDiscount: r.offPeakDiscount,
  };
}

function rulesToDrafts(rules?: ModelPricingRule[]): PricingDraftRow[] {
  if (!rules || rules.length === 0) {
    return DEFAULT_PRICING_DRAFTS.map((r) => ({ ...r }));
  }
  return rules.map(ruleToDraft);
}

export function PricingSettingsSection(props: {
  settings: SystemSettings;
  pricingPresets: ModelPricingRule[];
  onSettingsUpdated: (next: SystemSettings) => void;
  onUpdated: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { settings, pricingPresets } = props;
  const [pricingRows, setPricingRows] = useState<PricingDraftRow[]>(() =>
    rulesToDrafts(settings.modelPricing),
  );
  const [savingPricing, setSavingPricing] = useState(false);
  const [pricingError, setPricingError] = useState('');

  useEffect(() => {
    setPricingRows(rulesToDrafts(settings.modelPricing));
  }, [settings.modelPricing]);

  const handleFillMainstreamPricing = () => {
    setPricingError('');
    if (pricingPresets.length === 0) {
      props.onToast('主流参考价预设尚未加载，请稍后重试', 'info');
      return;
    }
    const existingKeys = new Set(
      pricingRows.map((r) => r.pattern.trim().toLowerCase()).filter(Boolean),
    );
    const missing = pricingPresets.filter(
      (preset) => !existingKeys.has(preset.pattern.trim().toLowerCase()),
    );
    if (missing.length === 0) {
      props.onToast('已包含全部主流参考价', 'info');
      return;
    }
    const remainingSlots = Math.max(0, MAX_PRICING_RULES - pricingRows.length);
    if (remainingSlots === 0) {
      props.onToast(
        `已达到 ${MAX_PRICING_RULES} 条规则上限，请先删除部分规则后再补齐`,
        'info',
      );
      return;
    }
    const truncated = missing.length > remainingSlots;
    const draftsToInsert = missing.slice(0, remainingSlots).map(ruleToDraft);
    setPricingRows((prev) => [...draftsToInsert, ...prev]);
    if (truncated) {
      props.onToast(
        `已补齐 ${draftsToInsert.length} 条（达到 ${MAX_PRICING_RULES} 条规则上限，其余未插入，请点击保存生效）`,
        'info',
      );
    } else {
      props.onToast(
        `已补齐 ${draftsToInsert.length} 条主流模型参考价（请点击下方保存生效）`,
        'success',
      );
    }
  };

  const handleSavePricing = async () => {
    setPricingError('');
    const parsed: ModelPricingRule[] = [];
    for (let i = 0; i < pricingRows.length; i++) {
      const row = pricingRows[i]!;
      const pattern = row.pattern.trim();
      if (!pattern) {
        setPricingError(`第 ${i + 1} 行模型匹配规则不能为空`);
        return;
      }
      const inputPerM = Number(row.inputPerM.trim());
      const cacheReadPerM = Number(row.cacheReadPerM.trim());
      const outputPerM = Number(row.outputPerM.trim());
      if (
        !Number.isFinite(inputPerM) ||
        inputPerM < 0 ||
        inputPerM > 10_000 ||
        !Number.isFinite(cacheReadPerM) ||
        cacheReadPerM < 0 ||
        cacheReadPerM > 10_000 ||
        !Number.isFinite(outputPerM) ||
        outputPerM < 0 ||
        outputPerM > 10_000
      ) {
        setPricingError(`第 ${i + 1} 行单价需为 0–10000 之间的数字`);
        return;
      }
      const rule: ModelPricingRule = {
        pattern,
        label: row.label.trim() || pattern,
        inputPerM,
        cacheReadPerM,
        outputPerM,
        offPeakDiscount: row.offPeakDiscount,
      };
      const cacheWriteRaw = row.cacheWritePerM.trim();
      if (cacheWriteRaw !== '') {
        const cacheWritePerM = Number(cacheWriteRaw);
        if (
          !Number.isFinite(cacheWritePerM) ||
          cacheWritePerM < 0 ||
          cacheWritePerM > 10_000
        ) {
          setPricingError(`第 ${i + 1} 行缓存写单价需为 0–10000 之间的数字`);
          return;
        }
        rule.cacheWritePerM = cacheWritePerM;
      }
      const perReqRaw = row.perRequestCny.trim();
      if (perReqRaw !== '') {
        const perRequestCny = Number(perReqRaw);
        if (
          !Number.isFinite(perRequestCny) ||
          perRequestCny < 0 ||
          perRequestCny > 1_000
        ) {
          setPricingError(`第 ${i + 1} 行按次/张单价需为 0–1000 之间的数字`);
          return;
        }
        if (perRequestCny > 0) {
          rule.perRequestCny = perRequestCny;
        }
      }
      parsed.push(rule);
    }
    if (parsed.length === 0) {
      setPricingError('请至少保留 1 条参考定价规则');
      return;
    }

    setSavingPricing(true);
    try {
      const res = await api.updateSettings({ modelPricing: parsed });
      props.onSettingsUpdated(res.settings);
      setPricingRows(rulesToDrafts(res.settings.modelPricing));
      props.onToast('多模型参考定价已保存', 'success');
      props.onUpdated();
    } catch (err) {
      setPricingError(err instanceof Error ? err.message : '保存定价失败');
    } finally {
      setSavingPricing(false);
    }
  };

  return (
    <div className="section-divider">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
          marginBottom: 10,
        }}
      >
        <span
          className="form-label"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          <Coins size={13} strokeWidth={1.8} />
          多模型参考单价（¥ / 1M Token）
        </span>
        <div className="flex-inline-wrap" style={{ gap: 6 }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleFillMainstreamPricing}
            disabled={pricingPresets.length === 0}
          >
            补齐主流 Claude / GPT / Gemini 参考价
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() =>
              setPricingRows(DEFAULT_PRICING_DRAFTS.map((r) => ({ ...r })))
            }
          >
            恢复默认
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() =>
              setPricingRows((prev) => [
                ...prev,
                {
                  pattern: '',
                  label: '',
                  inputPerM: '1',
                  cacheReadPerM: '0.1',
                  cacheWritePerM: '',
                  outputPerM: '4',
                  perRequestCny: '',
                  offPeakDiscount: true,
                },
              ])
            }
          >
            <Plus size={12} strokeWidth={2} />
            新增规则
          </button>
        </div>
      </div>

      <div className="pricing-rule-list">
        <div className="pricing-rule-head" aria-hidden="true">
          <span>匹配规则</span>
          <span>显示名</span>
          <span>输入</span>
          <span>缓存读</span>
          <span>缓存写</span>
          <span>输出</span>
          <span>按次/张</span>
          <span>谷时</span>
          <span />
        </div>
        {pricingRows.map((row, idx) => (
          <div key={idx} className="pricing-rule-row">
            <input
              className="input mono pricing-col-pattern"
              value={row.pattern}
              onChange={(e) =>
                setPricingRows((prev) =>
                  prev.map((item, i) =>
                    i === idx ? { ...item, pattern: e.target.value } : item,
                  ),
                )
              }
              placeholder="模型规则如 *pro*"
              aria-label="模型匹配规则"
            />
            <input
              className="input pricing-col-label"
              value={row.label}
              onChange={(e) =>
                setPricingRows((prev) =>
                  prev.map((item, i) =>
                    i === idx ? { ...item, label: e.target.value } : item,
                  ),
                )
              }
              placeholder="显示名"
              aria-label="规则名称"
            />
            <input
              className="input tabular pricing-col-num"
              type="number"
              step="any"
              min={0}
              max={10000}
              value={row.inputPerM}
              onChange={(e) =>
                setPricingRows((prev) =>
                  prev.map((item, i) =>
                    i === idx ? { ...item, inputPerM: e.target.value } : item,
                  ),
                )
              }
              title="未命中输入单价 (¥/1M)"
              placeholder="输入"
              aria-label="输入单价"
            />
            <input
              className="input tabular pricing-col-num"
              type="number"
              step="any"
              min={0}
              max={10000}
              value={row.cacheReadPerM}
              onChange={(e) =>
                setPricingRows((prev) =>
                  prev.map((item, i) =>
                    i === idx
                      ? { ...item, cacheReadPerM: e.target.value }
                      : item,
                  ),
                )
              }
              title="缓存读单价 (¥/1M)"
              placeholder="缓存读"
              aria-label="缓存读单价"
            />
            <input
              className="input tabular pricing-col-num"
              type="number"
              step="any"
              min={0}
              max={10000}
              value={row.cacheWritePerM}
              onChange={(e) =>
                setPricingRows((prev) =>
                  prev.map((item, i) =>
                    i === idx
                      ? { ...item, cacheWritePerM: e.target.value }
                      : item,
                  ),
                )
              }
              title="缓存写单价 (¥/1M，留空同输入)"
              placeholder="同输入"
              aria-label="缓存写单价"
            />
            <input
              className="input tabular pricing-col-num"
              type="number"
              step="any"
              min={0}
              max={10000}
              value={row.outputPerM}
              onChange={(e) =>
                setPricingRows((prev) =>
                  prev.map((item, i) =>
                    i === idx ? { ...item, outputPerM: e.target.value } : item,
                  ),
                )
              }
              title="输出单价 (¥/1M)"
              placeholder="输出"
              aria-label="输出单价"
            />
            <input
              className="input tabular pricing-col-num"
              type="number"
              step="any"
              min={0}
              max={1000}
              value={row.perRequestCny}
              onChange={(e) =>
                setPricingRows((prev) =>
                  prev.map((item, i) =>
                    i === idx
                      ? { ...item, perRequestCny: e.target.value }
                      : item,
                  ),
                )
              }
              title="按次或按张固定单价 (¥/次，留空表示仅按 Token 计价)"
              placeholder="¥/次"
              aria-label="按次或按张单价"
            />
            <button
              type="button"
              className={`chip ${row.offPeakDiscount ? 'selected' : ''}`}
              style={{
                height: 32,
                padding: '0 8px',
                fontSize: 11.5,
                justifyContent: 'center',
              }}
              title="是否享受北京时间 00:30–08:30 谷时 5 折"
              onClick={() =>
                setPricingRows((prev) =>
                  prev.map((item, i) =>
                    i === idx
                      ? { ...item, offPeakDiscount: !item.offPeakDiscount }
                      : item,
                  ),
                )
              }
            >
              谷5折
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              style={{ width: 30, height: 30 }}
              disabled={pricingRows.length <= 1}
              onClick={() =>
                setPricingRows((prev) => prev.filter((_, i) => i !== idx))
              }
              title="删除规则"
              aria-label="删除定价规则"
            >
              <Trash2 size={13} strokeWidth={1.7} />
            </button>
          </div>
        ))}
      </div>

      {pricingError && (
        <div className="field-error" style={{ marginTop: 8 }}>
          {pricingError}
        </div>
      )}

      <div
        className="flex-inline-wrap"
        style={{ justifyContent: 'flex-end', marginTop: 10 }}
      >
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void handleSavePricing()}
          disabled={savingPricing}
        >
          {savingPricing && <span className="spinner" />}
          保存定价规则
        </button>
      </div>
    </div>
  );
}
