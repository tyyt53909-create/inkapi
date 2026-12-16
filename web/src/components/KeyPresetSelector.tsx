import { ShieldCheck } from 'lucide-react';
import {
  KEY_GUARDRAIL_PRESETS,
  type KeyGuardrailPreset,
} from '../content/phase1-ux-presets';

export function KeyPresetSelector(props: {
  selectedPresetId: string | null;
  unitName?: string;
  useCnyLabel?: boolean;
  onSelectPreset: (preset: KeyGuardrailPreset) => void;
}) {
  const {
    selectedPresetId,
    unitName = '积分',
    useCnyLabel = false,
    onSelectPreset,
  } = props;

  const activePreset = KEY_GUARDRAIL_PRESETS.find(
    (p) => p.id === selectedPresetId,
  );

  return (
    <div className="p1-preset-section" aria-label="防跑飞快捷预设模板">
      <div
        className="flex-inline-wrap"
        style={{ justifyContent: 'space-between', gap: 8 }}
      >
        <span
          className="flex-inline-wrap"
          style={{ gap: 6, fontSize: 12.5, fontWeight: 600 }}
        >
          <ShieldCheck size={14} strokeWidth={1.9} color="var(--accent)" />
          <span>一键套用防跑飞预设（选中后仍可自由微调）</span>
        </span>
      </div>

      <div className="p1-preset-grid">
        {KEY_GUARDRAIL_PRESETS.map((preset) => {
          const isSelected = selectedPresetId === preset.id;
          const lim = preset.recommendedLimits;
          const dailyText = useCnyLabel
            ? lim.dailyCostSoftLimitCny !== null
              ? `日限 ¥${lim.dailyCostSoftLimitCny}`
              : '日不限'
            : lim.dailyCostCredits !== null
              ? `日限 ${lim.dailyCostCredits} ${unitName}`
              : '日不限';
          const rpmText = lim.rpmLimit ? `${lim.rpmLimit} RPM` : '';
          const tpmText = lim.tpmLimit
            ? `${Math.round(lim.tpmLimit / 1000)}K TPM`
            : '';

          return (
            <button
              key={preset.id}
              type="button"
              className={`p1-preset-card ${isSelected ? 'selected' : ''}`}
              onClick={() => onSelectPreset(preset)}
            >
              <div
                className="flex-inline-wrap"
                style={{ justifyContent: 'space-between', gap: 4, width: '100%' }}
              >
                <span className="p1-preset-name">{preset.name}</span>
                <span
                  className={`pill pill-xs ${
                    isSelected ? 'pill-accent' : 'pill-neutral'
                  }`}
                >
                  {preset.badge}
                </span>
              </div>
              <div className="p1-preset-meta">
                {[dailyText, rpmText, tpmText].filter(Boolean).join(' · ')}
              </div>
            </button>
          );
        })}
      </div>

      {activePreset && (
        <div className="p1-preset-microcopy">
          <strong>{activePreset.name}：</strong>
          {activePreset.microcopy}
        </div>
      )}
    </div>
  );
}
