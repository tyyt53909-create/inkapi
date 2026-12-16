import { useSingleMerchant } from '../../single-merchant';
import { Check, ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import type { Dispatch, SetStateAction } from 'react';
import type {
  AuthType,
  ChannelProtocol,
  ChannelSourceType,
  ChannelVisibility,
  FeatureFlagsSettings,
  QuotaProbeType,
} from '../../api';
import { ToggleSwitch } from '../UiPrimitives';
import { ChannelCostBillingSection } from './ChannelCostBillingSection';
import {
  GROUP_PRESETS,
  PROTOCOL_OPTIONS,
  QUOTA_PROBE_OPTIONS,
  VISIBILITY_OPTIONS,
  type HeaderRow,
} from './channel-modal-constants';

export interface ChannelRoutingAndMarketSectionProps {
  sourceType: ChannelSourceType;
  isMerchantPortal: boolean;
  featureFlags?: FeatureFlagsSettings;
  merchantOptions: Array<{ id: string; label: string }>;
  channelGroup: string;
  onChannelGroupChange: (val: string) => void;
  protocols: ChannelProtocol[];
  onToggleProtocol: (proto: ChannelProtocol) => void;
  tier: number;
  onTierChange: (val: number) => void;
  rpmLimit: string;
  onRpmLimitChange: (val: string) => void;
  maxConcStr: string;
  onMaxConcStrChange: (val: string) => void;
  weightStr: string;
  onWeightStrChange: (val: string) => void;
  showCloudQuotaControls: boolean;
  showOfficialWaterlineGuard: boolean;
  quotaProbeType: QuotaProbeType;
  onQuotaProbeTypeChange: (val: QuotaProbeType) => void;
  lowBalanceGuardCny: string;
  onLowBalanceGuardCnyChange: (val: string) => void;
  quotaGuardPercent: string;
  onQuotaGuardPercentChange: (val: string) => void;
  ownerMerchantId: string;
  onOwnerMerchantIdChange: (val: string) => void;
  visibility: ChannelVisibility;
  onVisibilityChange: (val: ChannelVisibility) => void;
  merchantMultiplierStr: string;
  onMerchantMultiplierChange: (val: string) => void;
  allowResale: boolean;
  onAllowResaleChange: (val: boolean) => void;
}

export function ChannelRoutingAndMarketSection(
  props: ChannelRoutingAndMarketSectionProps,
) {
  const single = useSingleMerchant();
  return (
    <>
      <div className="form-field full">
        <label className="form-label">
          渠道分组（用于隔离成员/子 Key 访问范围）
        </label>
        <div className="input-row" style={{ flexWrap: 'wrap' }}>
          <input
            className="input mono"
            style={{ flex: '1 1 180px' }}
            value={props.channelGroup}
            onChange={(e) => props.onChannelGroupChange(e.target.value)}
            placeholder="default"
          />
          <div className="chip-row">
            {GROUP_PRESETS.map((g) => (
              <button
                key={g}
                type="button"
                className={`chip mono ${props.channelGroup.trim() === g ? 'selected' : ''}`}
                style={{ height: 32, fontSize: 12 }}
                onClick={() => props.onChannelGroupChange(g)}
              >
                {g}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="form-field full">
        <label className="form-label">上游支持协议</label>
        <div className="chip-row">
          {PROTOCOL_OPTIONS.map((opt) => {
            const active = props.protocols.includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                className={`chip ${active ? 'selected' : ''}`}
                onClick={() => props.onToggleProtocol(opt.id)}
              >
                {active && <Check size={13} strokeWidth={2} />}
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="form-field">
        <label className="form-label">优先级分层</label>
        <select
          className="select"
          value={props.tier}
          onChange={(e) => props.onTierChange(Number(e.target.value))}
        >
          <option value={1}>Tier 1 · 优先消耗</option>
          <option value={2}>Tier 2 · 按量兜底</option>
          <option value={3}>Tier 3 · 备用兜底</option>
        </select>
      </div>

      <div className="form-field">
        <label className="form-label">渠道 RPM 上限（可选）</label>
        <input
          className="input tabular"
          type="number"
          min={1}
          max={10000}
          value={props.rpmLimit}
          onChange={(e) => props.onRpmLimitChange(e.target.value)}
          placeholder="留空不限，如 20"
        />
      </div>

      {props.sourceType !== 'self_hosted' && (
        <div className="form-field">
          <label className="form-label">最大并发数</label>
          <input
            className="input tabular"
            type="number"
            min={1}
            max={500}
            value={props.maxConcStr}
            onChange={(e) => props.onMaxConcStrChange(e.target.value)}
            placeholder="默认 6"
          />
        </div>
      )}

      <div
        className={`form-field ${
          props.sourceType === 'self_hosted' ? 'full' : ''
        }`}
      >
        <label className="form-label">同层权重</label>
        <input
          className="input tabular"
          type="number"
          min={1}
          max={1000}
          value={props.weightStr}
          onChange={(e) => props.onWeightStrChange(e.target.value)}
          placeholder="默认 100"
        />
      </div>

      {props.showCloudQuotaControls && (
        <>
          <div className="form-field">
            <label className="form-label">余额 / 水位探针</label>
            <select
              className="select"
              value={props.quotaProbeType}
              onChange={(e) =>
                props.onQuotaProbeTypeChange(e.target.value as QuotaProbeType)
              }
            >
              {QUOTA_PROBE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field">
            <label className="form-label">低余额避让阈值（¥，可选）</label>
            <input
              className="input tabular"
              type="number"
              step="any"
              min={0}
              max={1000000}
              value={props.lowBalanceGuardCny}
              onChange={(e) => props.onLowBalanceGuardCnyChange(e.target.value)}
              placeholder="留空关闭，如 5"
              disabled={props.quotaProbeType === 'none'}
            />
          </div>
        </>
      )}

      {props.showOfficialWaterlineGuard && (
        <div className="form-field full">
          <label className="form-label">官方水位保护阈值 %（可选）</label>
          <input
            className="input tabular"
            type="number"
            min={10}
            max={100}
            value={props.quotaGuardPercent}
            onChange={(e) => props.onQuotaGuardPercentChange(e.target.value)}
            placeholder="建议 85，留空关闭主动避峰"
          />
        </div>
      )}

      {!single && !props.isMerchantPortal && (
        <div className="form-field">
          <label className="form-label" htmlFor="ch-owner-merchant">
            所属商家
          </label>
          <select
            id="ch-owner-merchant"
            className="select"
            value={props.ownerMerchantId}
            onChange={(e) => props.onOwnerMerchantIdChange(e.target.value)}
          >
            {props.merchantOptions.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="form-field">
        <label className="form-label" htmlFor="ch-visibility">
          可见范围
        </label>
        <select
          id="ch-visibility"
          className="select"
          value={props.visibility}
          onChange={(e) =>
            props.onVisibilityChange(e.target.value as ChannelVisibility)
          }
        >
          {VISIBILITY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      <div
        className={`form-field ${props.isMerchantPortal ? '' : 'full'}`.trim()}
      >
        <label className="form-label" htmlFor="ch-merchant-multiplier">
          商家倍率（0.01–100）
        </label>
        <input
          id="ch-merchant-multiplier"
          className="input tabular"
          type="number"
          step="any"
          min={0.01}
          max={100}
          value={props.merchantMultiplierStr}
          onChange={(e) => props.onMerchantMultiplierChange(e.target.value)}
          placeholder="默认 1"
          required
        />
      </div>

      {props.featureFlags?.multiHopResale && (
        <div className="form-field full">
          <div className="form-toggle-row">
            <span className="form-label" style={{ margin: 0 }}>
              允许其他商家包装转卖
            </span>
            <ToggleSwitch
              checked={props.allowResale}
              onChange={props.onAllowResaleChange}
              ariaLabel="允许其他商家包装转卖"
            />
          </div>
        </div>
      )}
    </>
  );
}

const PROTOCOL_ENDPOINT_FIELDS: Array<{
  proto: ChannelProtocol;
  label: string;
  placeholder: string;
}> = [
  {
    proto: 'openai-chat',
    label: 'Chat 路径覆盖（可选）',
    placeholder: '/v1/chat/completions',
  },
  {
    proto: 'anthropic',
    label: 'Anthropic 路径覆盖（可选）',
    placeholder: '/v1/messages',
  },
  {
    proto: 'openai-responses',
    label: 'Responses 路径覆盖（可选）',
    placeholder: '/v1/responses',
  },
  {
    proto: 'gemini',
    label: 'Gemini 路径覆盖（可选）',
    placeholder: '/v1beta/models',
  },
  {
    proto: 'openai-embeddings',
    label: 'Embeddings 路径覆盖（可选）',
    placeholder: '/v1/embeddings',
  },
  {
    proto: 'openai-rerank',
    label: 'Rerank 路径覆盖（可选）',
    placeholder: '/v1/rerank',
  },
  {
    proto: 'openai-images',
    label: 'Images 路径覆盖（可选）',
    placeholder: '/v1/images/generations',
  },
  {
    proto: 'openai-audio-speech',
    label: 'TTS 语音合成路径覆盖（可选）',
    placeholder: '/v1/audio/speech',
  },
  {
    proto: 'openai-audio-transcriptions',
    label: 'ASR 语音转写路径覆盖（可选）',
    placeholder: '/v1/audio/transcriptions',
  },
];

export interface ChannelAdvancedSectionProps {
  advancedOpen: boolean;
  onToggleAdvancedOpen: () => void;
  authType: AuthType;
  onAuthTypeChange: (val: AuthType) => void;
  authHeaderName: string;
  onAuthHeaderNameChange: (val: string) => void;
  showCloudQuotaControls: boolean;
  sourceType: ChannelSourceType;
  quotaProbeType: QuotaProbeType;
  onQuotaProbeTypeChange: (val: QuotaProbeType) => void;
  protocols: ChannelProtocol[];
  overridesMap: Partial<Record<ChannelProtocol | 'models', string>>;
  onOverrideChange: (key: ChannelProtocol | 'models', val: string) => void;
  healthProbePath: string;
  onHealthProbePathChange: (val: string) => void;
  healthProbeExpectedStatus: string;
  onHealthProbeExpectedStatusChange: (val: string) => void;
  extraHeaders: HeaderRow[];
  setExtraHeaders: Dispatch<SetStateAction<HeaderRow[]>>;
  notes: string;
  onNotesChange: (val: string) => void;
  channelId?: string | null;
  baseUrl?: string;
  apiKey?: string;
  providerPreset?: string;
}

export function ChannelAdvancedSection(props: ChannelAdvancedSectionProps) {
  return (
    <div style={{ marginTop: 16 }}>
      <button
        type="button"
        className="collapse-trigger"
        onClick={props.onToggleAdvancedOpen}
      >
        {props.advancedOpen ? (
          <ChevronDown size={15} strokeWidth={1.8} />
        ) : (
          <ChevronRight size={15} strokeWidth={1.8} />
        )}
        高级配置（鉴权头、全协议路径覆盖、健康探针）
      </button>

      {props.advancedOpen && (
        <div className="collapse-body">
          <div className="form-grid">
            <div className="form-field">
              <label className="form-label">鉴权方式</label>
              <select
                className="select"
                value={props.authType}
                onChange={(e) =>
                  props.onAuthTypeChange(e.target.value as AuthType)
                }
              >
                <option value="bearer">Authorization: Bearer</option>
                <option value="x-api-key">x-api-key</option>
                <option value="custom-header">自定义 Header</option>
                <option value="none">无需鉴权（本地推理）</option>
              </select>
            </div>

            {props.authType === 'custom-header' && (
              <div className="form-field">
                <label className="form-label">自定义鉴权头名称</label>
                <input
                  className="input mono"
                  value={props.authHeaderName}
                  onChange={(e) => props.onAuthHeaderNameChange(e.target.value)}
                  placeholder="例如：api-key"
                />
              </div>
            )}

            {!props.showCloudQuotaControls &&
              props.sourceType !== 'self_hosted' && (
                <div className="form-field">
                  <label className="form-label">余额 / 水位探针</label>
                  <select
                    className="select"
                    value={props.quotaProbeType}
                    onChange={(e) =>
                      props.onQuotaProbeTypeChange(
                        e.target.value as QuotaProbeType,
                      )
                    }
                  >
                    {QUOTA_PROBE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}

            {PROTOCOL_ENDPOINT_FIELDS.filter((f) =>
              props.protocols.includes(f.proto),
            ).map((field) => (
              <div key={field.proto} className="form-field">
                <label className="form-label">{field.label}</label>
                <input
                  className="input mono"
                  value={props.overridesMap[field.proto] ?? ''}
                  onChange={(e) =>
                    props.onOverrideChange(field.proto, e.target.value)
                  }
                  placeholder={field.placeholder}
                />
              </div>
            ))}

            <div className="form-field">
              <label className="form-label">Models 路径覆盖（可选）</label>
              <input
                className="input mono"
                value={props.overridesMap.models ?? ''}
                onChange={(e) =>
                  props.onOverrideChange('models', e.target.value)
                }
                placeholder="/v1/models"
              />
            </div>

            <div className="form-field">
              <label className="form-label">自定义健康探针路径（可选）</label>
              <input
                className="input mono"
                value={props.healthProbePath}
                onChange={(e) => props.onHealthProbePathChange(e.target.value)}
                placeholder="留空走默认模型探活，如 /health"
              />
            </div>

            <div className="form-field">
              <label className="form-label">探针期望状态码（可选）</label>
              <input
                className="input mono"
                value={props.healthProbeExpectedStatus}
                onChange={(e) =>
                  props.onHealthProbeExpectedStatusChange(e.target.value)
                }
                placeholder="默认 2xx，支持 200 或 200,204"
              />
            </div>
          </div>

          <div className="form-field">
            <div className="form-label-row">
              <label className="form-label">额外请求头</label>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  props.setExtraHeaders((prev) => [
                    ...prev,
                    { key: '', value: '' },
                  ])
                }
              >
                <Plus size={13} strokeWidth={1.8} />
                添加
              </button>
            </div>
            {props.extraHeaders.map((row, idx) => (
              <div key={idx} className="input-row stack-mobile">
                <input
                  className="input mono"
                  value={row.key}
                  onChange={(e) =>
                    props.setExtraHeaders((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, key: e.target.value } : item,
                      ),
                    )
                  }
                  placeholder="Header 名称"
                />
                <input
                  className="input mono"
                  value={row.value}
                  onChange={(e) =>
                    props.setExtraHeaders((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, value: e.target.value } : item,
                      ),
                    )
                  }
                  placeholder="Header 值"
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  onClick={() =>
                    props.setExtraHeaders((prev) =>
                      prev.filter((_, i) => i !== idx),
                    )
                  }
                  aria-label="删除请求头"
                >
                  <Trash2 size={15} strokeWidth={1.65} />
                </button>
              </div>
            ))}
          </div>

          <div className="form-field">
            <label className="form-label">备注</label>
            <input
              className="input"
              value={props.notes}
              onChange={(e) => props.onNotesChange(e.target.value)}
              placeholder="例如：每月 15 日续费"
            />
          </div>

          <ChannelCostBillingSection
            channelId={props.channelId ?? null}
            baseUrl={props.baseUrl ?? ''}
            apiKey={props.apiKey ?? ''}
            providerPreset={props.providerPreset ?? ''}
          />
        </div>
      )}
    </div>
  );
}
