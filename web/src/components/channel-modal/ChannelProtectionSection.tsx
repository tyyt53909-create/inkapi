import { ChevronDown, ChevronRight } from 'lucide-react';
import type { ProtectionPreset } from '../../api';
import { SegmentedControl, ToggleSwitch } from '../UiPrimitives';
import { PROTECTION_PRESET_OPTIONS } from './channel-modal-constants';

export interface ChannelProtectionSectionProps {
  protectionPreset: ProtectionPreset;
  onApplyPresetTemplate: (next: ProtectionPreset) => void;
  protectionSummaryLine: string;
  protectionDetailsOpen: boolean;
  onToggleDetailsOpen: () => void;
  maxActiveSessionsStr: string;
  onMaxActiveSessionsChange: (val: string) => void;
  subGuardPercentStr: string;
  onSubGuardPercentChange: (val: string) => void;
  minIntervalMsStr: string;
  onMinIntervalMsChange: (val: string) => void;
  jitterMsStr: string;
  onJitterMsChange: (val: string) => void;
  win5hMaxReqStr: string;
  onWin5hMaxReqChange: (val: string) => void;
  winDailyMaxReqStr: string;
  onWinDailyMaxReqChange: (val: string) => void;
  winWeeklyMaxCostStr: string;
  onWinWeeklyMaxCostChange: (val: string) => void;
  quietHoursText: string;
  onQuietHoursChange: (val: string) => void;
  stripGatewayUserAgent: boolean;
  onStripGatewayUserAgentChange: (val: boolean) => void;
}

export function ChannelProtectionSection(
  props: ChannelProtectionSectionProps,
) {
  return (
    <div className="form-field full form-section-block">
      <div className="form-field">
        <label className="form-label">养号保护档位</label>
        <SegmentedControl
          options={PROTECTION_PRESET_OPTIONS}
          value={props.protectionPreset}
          onChange={props.onApplyPresetTemplate}
          ariaLabel="养号保护档位"
          fullWidth
        />
        <div className="protection-summary-line tabular">
          {props.protectionSummaryLine}
        </div>
      </div>

      <div>
        <button
          type="button"
          className="collapse-trigger"
          onClick={props.onToggleDetailsOpen}
        >
          {props.protectionDetailsOpen ? (
            <ChevronDown size={15} strokeWidth={1.8} />
          ) : (
            <ChevronRight size={15} strokeWidth={1.8} />
          )}
          滑窗限额与拟人作息细则
        </button>

        {props.protectionDetailsOpen && (
          <div className="form-grid" style={{ marginTop: 10 }}>
            <div className="form-field">
              <label className="form-label">最大活跃会话</label>
              <input
                className="input tabular"
                type="number"
                min={1}
                max={500}
                value={props.maxActiveSessionsStr}
                onChange={(e) => props.onMaxActiveSessionsChange(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label className="form-label">水位避让 (%)</label>
              <input
                className="input tabular"
                type="number"
                min={10}
                max={100}
                value={props.subGuardPercentStr}
                onChange={(e) => props.onSubGuardPercentChange(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label className="form-label">最小间隔 (ms)</label>
              <input
                className="input tabular"
                type="number"
                min={0}
                max={60000}
                value={props.minIntervalMsStr}
                onChange={(e) => props.onMinIntervalMsChange(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label className="form-label">随机抖动 (ms)</label>
              <input
                className="input tabular"
                type="number"
                min={0}
                max={60000}
                value={props.jitterMsStr}
                onChange={(e) => props.onJitterMsChange(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label className="form-label">5h 请求上限（可选）</label>
              <input
                className="input tabular"
                type="number"
                min={1}
                value={props.win5hMaxReqStr}
                onChange={(e) => props.onWin5hMaxReqChange(e.target.value)}
                placeholder="留空不限"
              />
            </div>

            <div className="form-field">
              <label className="form-label">24h 请求上限（可选）</label>
              <input
                className="input tabular"
                type="number"
                min={1}
                value={props.winDailyMaxReqStr}
                onChange={(e) => props.onWinDailyMaxReqChange(e.target.value)}
                placeholder="留空不限"
              />
            </div>

            <div className="form-field">
              <label className="form-label">7d 等效额度（¥，可选）</label>
              <input
                className="input tabular"
                type="number"
                step="any"
                min={0}
                value={props.winWeeklyMaxCostStr}
                onChange={(e) => props.onWinWeeklyMaxCostChange(e.target.value)}
                placeholder="留空不限"
              />
            </div>

            <div className="form-field">
              <label className="form-label">夜间静默时段（北京时间）</label>
              <input
                className="input mono tabular"
                value={props.quietHoursText}
                onChange={(e) => props.onQuietHoursChange(e.target.value)}
                placeholder="02:30-06:30，留空关闭"
              />
            </div>

            <div className="form-field full">
              <div className="form-toggle-row">
                <span className="form-label" style={{ margin: 0 }}>
                  隐藏网关 User-Agent
                </span>
                <ToggleSwitch
                  checked={props.stripGatewayUserAgent}
                  onChange={props.onStripGatewayUserAgentChange}
                  ariaLabel="隐藏网关 User-Agent"
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function ChannelSubRiskConfirm(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="risk-confirm-row">
      <input
        type="checkbox"
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <span>
        我已了解个人订阅号转发存在上游风控风险，相关责任由商家自担，并启用养号护盾自动控频与异常隔离
      </span>
    </label>
  );
}
