import type { ConcurrencyMode, SelfHostedEngineType } from '../../api';
import { SegmentedControl, ToggleSwitch } from '../UiPrimitives';
import {
  CONCURRENCY_MODE_OPTIONS,
  CONTEXT_WINDOW_CHIPS,
  ENGINE_TYPE_OPTIONS,
} from './channel-modal-constants';

export interface ChannelSelfHostedSectionProps {
  isMerchantPortal: boolean;
  ownerMerchantId: string;
  engineType: Exclude<SelfHostedEngineType, 'cloud'>;
  onEngineTypeChange: (val: Exclude<SelfHostedEngineType, 'cloud'>) => void;
  concurrencyMode: ConcurrencyMode;
  onConcurrencyModeChange: (val: ConcurrencyMode) => void;
  minConcStr: string;
  onMinConcStrChange: (val: string) => void;
  maxConcStr: string;
  onMaxConcStrChange: (val: string) => void;
  maxContextTokensStr: string;
  onMaxContextTokensStrChange: (val: string) => void;
  keepWarm: boolean;
  onKeepWarmChange: (val: boolean) => void;
  allowPrivateTarget: boolean;
  onAllowPrivateTargetChange: (val: boolean) => void;
}

export function ChannelSelfHostedSection(
  props: ChannelSelfHostedSectionProps,
) {
  const minVal = Number(props.minConcStr.trim());
  const maxVal = Number(props.maxConcStr.trim());
  const showMinMaxError =
    props.concurrencyMode === 'auto' &&
    Boolean(props.minConcStr.trim()) &&
    Boolean(props.maxConcStr.trim()) &&
    Number.isInteger(minVal) &&
    Number.isInteger(maxVal) &&
    minVal > maxVal;

  return (
    <div className="form-field full form-section-block">
      <div className="form-grid">
        <div className="form-field">
          <label className="form-label">推理引擎类型</label>
          <select
            className="select"
            value={props.engineType}
            onChange={(e) =>
              props.onEngineTypeChange(
                e.target.value as Exclude<SelfHostedEngineType, 'cloud'>,
              )
            }
          >
            {ENGINE_TYPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="form-field">
          <label className="form-label">并发调度模式</label>
          <SegmentedControl
            options={CONCURRENCY_MODE_OPTIONS}
            value={props.concurrencyMode}
            onChange={props.onConcurrencyModeChange}
            ariaLabel="并发调度模式"
            fullWidth
          />
        </div>

        {props.concurrencyMode === 'auto' ? (
          <>
            <div className="form-field">
              <label className="form-label">保底并发</label>
              <input
                className="input tabular"
                type="number"
                min={1}
                max={500}
                value={props.minConcStr}
                onChange={(e) => props.onMinConcStrChange(e.target.value)}
                placeholder="默认 1"
              />
            </div>
            <div className="form-field">
              <label className="form-label">最高并发上限</label>
              <input
                className="input tabular"
                type="number"
                min={1}
                max={500}
                value={props.maxConcStr}
                onChange={(e) => props.onMaxConcStrChange(e.target.value)}
                placeholder="默认 16"
              />
            </div>
            {showMinMaxError && (
              <div className="form-field full">
                <span className="field-error">
                  保底并发（{minVal}）不能大于最高并发上限（{maxVal}）
                </span>
              </div>
            )}
          </>
        ) : (
          <div className="form-field full">
            <label className="form-label">最大并发数</label>
            <input
              className="input tabular"
              type="number"
              min={1}
              max={500}
              value={props.maxConcStr}
              onChange={(e) => props.onMaxConcStrChange(e.target.value)}
              placeholder="默认 8"
            />
          </div>
        )}

        <div className="form-field full">
          <label className="form-label">最大上下文窗口（Token，可选）</label>
          <div className="input-row" style={{ flexWrap: 'wrap' }}>
            <input
              className="input tabular"
              style={{ flex: '1 1 160px' }}
              type="number"
              min={512}
              max={10000000}
              value={props.maxContextTokensStr}
              onChange={(e) => props.onMaxContextTokensStrChange(e.target.value)}
              placeholder="留空不限，如 32768"
            />
            <div className="chip-row">
              {CONTEXT_WINDOW_CHIPS.map((ctxVal) => {
                const strVal = String(ctxVal);
                const selected = props.maxContextTokensStr.trim() === strVal;
                return (
                  <button
                    key={ctxVal}
                    type="button"
                    className={`chip mono tabular ${selected ? 'selected' : ''}`}
                    style={{ height: 32, fontSize: 12 }}
                    onClick={() =>
                      props.onMaxContextTokensStrChange(selected ? '' : strVal)
                    }
                  >
                    {ctxVal}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {(props.engineType === 'ollama' ||
          props.engineType === 'auto' ||
          props.keepWarm) && (
          <div className="form-field full">
            <div className="form-toggle-row">
              <span className="form-label" style={{ margin: 0 }}>
                显存常驻保活（keep_alive 30m）
              </span>
              <ToggleSwitch
                checked={props.keepWarm}
                onChange={props.onKeepWarmChange}
                ariaLabel="显存常驻保活"
              />
            </div>
          </div>
        )}

        {!props.isMerchantPortal &&
          (props.ownerMerchantId || 'mch_platform') === 'mch_platform' && (
            <div className="form-field full">
              <div className="form-toggle-row">
                <span className="form-label" style={{ margin: 0 }}>
                  允许访问本机/内网引擎地址（仅平台自营，记入安全审计）
                </span>
                <ToggleSwitch
                  checked={props.allowPrivateTarget}
                  onChange={props.onAllowPrivateTargetChange}
                  ariaLabel="允许访问本机或内网引擎地址"
                />
              </div>
            </div>
          )}
      </div>
    </div>
  );
}
