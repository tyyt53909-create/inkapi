import { Check, Cpu, Eye, EyeOff, ShieldAlert, Wallet } from 'lucide-react';
import type {
  AuthType,
  ChannelPreset,
  ChannelQuotaSnapshot,
  ChannelSourceType,
  ChannelView,
  ChannelVisibility,
  FeatureFlagsSettings,
  ProviderPresetId,
  QuotaProbeType,
} from '../../api';
import {
  formatBalancePair,
  formatExpiryLabel,
  formatUsd,
  formatCny,
} from '../../utils/format';
import { SegmentedControl, ToggleSwitch } from '../UiPrimitives';
import {
  SOURCE_CATEGORY_OPTIONS,
  VISIBILITY_OPTIONS,
} from './channel-modal-constants';

export interface ChannelResaleFieldsProps {
  editing: ChannelView;
  isMerchantPortal: boolean;
  resaleMaxHopReached: boolean;
  featureFlags?: FeatureFlagsSettings;
  merchantOptions: Array<{ id: string; label: string }>;
  name: string;
  onNameChange: (val: string) => void;
  merchantMultiplierStr: string;
  onMerchantMultiplierChange: (val: string) => void;
  visibility: ChannelVisibility;
  onVisibilityChange: (val: ChannelVisibility) => void;
  ownerMerchantId: string;
  onOwnerMerchantIdChange: (val: string) => void;
  modelPatternsText: string;
  onModelPatternsTextChange: (val: string) => void;
  tier: number;
  onTierChange: (val: number) => void;
  weightStr: string;
  onWeightStrChange: (val: string) => void;
  channelGroup: string;
  onChannelGroupChange: (val: string) => void;
  allowResale: boolean;
  onAllowResaleChange: (val: boolean) => void;
  notes: string;
  onNotesChange: (val: string) => void;
}

export function ChannelResaleFields(props: ChannelResaleFieldsProps) {
  return (
    <>
      <div
        className="preview-box"
        style={{ marginTop: 0, marginBottom: 14 }}
      >
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <span className="pill pill-accent pill-xs">
            转售 · {props.editing.hopDepth ?? 2} 跳
          </span>
          {props.editing.upstreamChannelName && (
            <span style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
              上游渠道：{props.editing.upstreamChannelName}
              {props.editing.upstreamMerchantName
                ? `（${props.editing.upstreamMerchantName}）`
                : ''}
            </span>
          )}
        </div>
      </div>

      <div className="form-grid">
        <div className="form-field full">
          <label className="form-label">渠道名称</label>
          <input
            className="input"
            value={props.name}
            onChange={(e) => props.onNameChange(e.target.value)}
            placeholder="例如：DeepSeek 高优专线"
            required
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="ch-resale-mult">
            本层加价倍率（≥ 1.00）
          </label>
          <input
            id="ch-resale-mult"
            className="input tabular"
            type="number"
            step="any"
            min={1}
            max={100}
            value={props.merchantMultiplierStr}
            onChange={(e) => props.onMerchantMultiplierChange(e.target.value)}
            placeholder="例如：1.15"
            required
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="ch-resale-vis">
            可见范围
          </label>
          <select
            id="ch-resale-vis"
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

        {!props.isMerchantPortal && (
          <div className="form-field full">
            <label className="form-label" htmlFor="ch-resale-owner">
              所属商家
            </label>
            <select
              id="ch-resale-owner"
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

        <div className="form-field full">
          <label className="form-label">
            收敛开放模型（可选，逗号分隔，留空继承上游全部模型）
          </label>
          <input
            className="input mono"
            value={props.modelPatternsText}
            onChange={(e) => props.onModelPatternsTextChange(e.target.value)}
            placeholder="例如：deepseek-v4.1-flash"
          />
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
          <label className="form-label">同层权重</label>
          <input
            className="input tabular"
            type="number"
            min={1}
            max={1000}
            value={props.weightStr}
            onChange={(e) => props.onWeightStrChange(e.target.value)}
          />
        </div>

        <div className="form-field full">
          <label className="form-label">渠道分组</label>
          <input
            className="input mono"
            value={props.channelGroup}
            onChange={(e) => props.onChannelGroupChange(e.target.value)}
            placeholder="default"
          />
        </div>

        {props.featureFlags?.multiHopResale && (
          <div className="form-field full">
            <div className="form-toggle-row">
              <span className="form-label" style={{ margin: 0 }}>
                {props.resaleMaxHopReached
                  ? '允许下游继续转卖（已达 3 跳上限）'
                  : '允许其他商家继续包装转卖'}
              </span>
              <ToggleSwitch
                checked={props.resaleMaxHopReached ? false : props.allowResale}
                disabled={props.resaleMaxHopReached}
                onChange={props.onAllowResaleChange}
                ariaLabel="允许其他商家继续转卖"
              />
            </div>
          </div>
        )}

        <div className="form-field full">
          <label className="form-label">备注（可选）</label>
          <input
            className="input"
            value={props.notes}
            onChange={(e) => props.onNotesChange(e.target.value)}
            placeholder="可选备注"
          />
        </div>
      </div>
    </>
  );
}

export interface ChannelBasicFieldsProps {
  editing: ChannelView | null;
  isMerchantPortal: boolean;
  sourceType: ChannelSourceType;
  onCategoryChange: (next: ChannelSourceType) => void;
  presetId: ProviderPresetId;
  categoryPresets: ChannelPreset[];
  onApplyPreset: (id: ProviderPresetId, forcedSource?: ChannelSourceType) => void;
  providerLabel: string;
  onProviderLabelChange: (val: string) => void;
  name: string;
  onNameChange: (val: string) => void;
  baseUrl: string;
  onBaseUrlChange: (val: string) => void;
  detectingEngine: boolean;
  detectedBannerText: string;
  onDetectEngine: () => void;
  authType: AuthType;
  onToggleAuthNone: () => void;
  apiKey: string;
  onApiKeyChange: (val: string) => void;
  showKey: boolean;
  onToggleShowKey: () => void;
}

export function ChannelBasicFields(props: ChannelBasicFieldsProps) {
  const { editing, sourceType, presetId } = props;

  return (
    <>
      <div style={{ marginBottom: !editing ? 12 : 16 }}>
        <SegmentedControl
          options={SOURCE_CATEGORY_OPTIONS}
          value={sourceType}
          onChange={props.onCategoryChange}
          ariaLabel="供给来源分类"
          fullWidth
        />
      </div>

      {!editing && (
        <div className="chip-row" style={{ marginBottom: 16 }}>
          {props.categoryPresets.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`chip ${presetId === p.id ? 'selected' : ''}`}
              onClick={() => props.onApplyPreset(p.id)}
            >
              {presetId === p.id && <Check size={13} strokeWidth={2} />}
              {p.name}
            </button>
          ))}
          <button
            type="button"
            className={`chip ${presetId === 'custom' ? 'selected' : ''}`}
            onClick={() => props.onApplyPreset('custom', sourceType)}
          >
            {presetId === 'custom' && <Check size={13} strokeWidth={2} />}
            自定义
          </button>
        </div>
      )}

      {editing?.healthStatus === 'quarantined' && (
        <div className="quarantine-modal-banner">
          <ShieldAlert size={15} strokeWidth={1.75} style={{ flexShrink: 0 }} />
          <span>
            当前已隔离
            {editing.quarantineReason ? `（${editing.quarantineReason}）` : ''}
            — 更换新 API Key 保存后将自动解除隔离。
          </span>
        </div>
      )}
    </>
  );
}

export function ChannelIdentityAndEndpointFields(props: {
  editing: ChannelView | null;
  isMerchantPortal: boolean;
  sourceType: ChannelSourceType;
  presetId: ProviderPresetId;
  providerLabel: string;
  onProviderLabelChange: (val: string) => void;
  name: string;
  onNameChange: (val: string) => void;
  baseUrl: string;
  onBaseUrlChange: (val: string) => void;
  detectingEngine: boolean;
  detectedBannerText: string;
  onDetectEngine: () => void;
  authType: AuthType;
  onToggleAuthNone: () => void;
  apiKey: string;
  onApiKeyChange: (val: string) => void;
  showKey: boolean;
  onToggleShowKey: () => void;
  keyPoolMode?: 'single' | 'pool';
  onKeyPoolModeChange?: (mode: 'single' | 'pool') => void;
  apiKeysText?: string;
  onApiKeysTextChange?: (val: string) => void;
  quotaProbeType?: QuotaProbeType;
  probingQuota?: boolean;
  probedQuota?: {
    ok: boolean;
    latencyMs: number;
    quota: ChannelQuotaSnapshot | null;
    error: string;
  } | null;
  onProbeQuota?: () => void;
}) {
  const { editing, sourceType, presetId } = props;
  const savedPoolCount =
    editing?.apiKeyCount ?? editing?.maskedApiKeys?.length ?? 0;
  const isPoolMode = props.keyPoolMode === 'pool';
  const canTestQuota =
    props.authType !== 'none' &&
    props.quotaProbeType !== 'none' &&
    sourceType !== 'self_hosted' &&
    Boolean(props.onProbeQuota);
  const previewPair = formatBalancePair(props.probedQuota?.quota?.balance);
  return (
    <>
      {(presetId === 'custom' || Boolean(editing)) && (
        <div className="form-field">
          <label className="form-label">提供商标签</label>
          <input
            className="input"
            value={props.providerLabel}
            onChange={(e) => props.onProviderLabelChange(e.target.value)}
            placeholder={
              sourceType === 'self_hosted'
                ? '例如：机房 4090 / vLLM'
                : '例如：OpenCode Go / 硅基流动'
            }
          />
        </div>
      )}

      <div
        className={`form-field ${
          presetId !== 'custom' && !editing ? 'full' : ''
        }`}
      >
        <label className="form-label">渠道名称</label>
        <input
          className="input"
          value={props.name}
          onChange={(e) => props.onNameChange(e.target.value)}
          placeholder={
            sourceType === 'self_hosted'
              ? '例如：vLLM Qwen2.5-32B 主节点'
              : sourceType === 'subscription_relay'
                ? presetId === 'sub2api-relay'
                  ? '例如：Sub2API 主用量池'
                  : presetId === 'new-api-relay'
                    ? '例如：New-API 中转池 01'
                    : '例如：中转用量池 01'
                : '例如：DeepSeek 官方按量'
          }
          required
        />
      </div>

      <div className="form-field full">
        <label className="form-label">Base URL</label>
        <div
          className={
            sourceType === 'self_hosted' ? 'input-row stack-mobile' : undefined
          }
        >
          <input
            className="input mono"
            value={props.baseUrl}
            onChange={(e) => props.onBaseUrlChange(e.target.value)}
            placeholder={
              sourceType === 'self_hosted'
                ? props.isMerchantPortal
                  ? 'https://gpu.example.com:8000'
                  : 'http://127.0.0.1:8000'
                : presetId === 'sub2api-relay'
                  ? 'https://your-sub2api.example.com'
                  : presetId === 'new-api-relay'
                    ? 'https://your-newapi.example.com/v1'
                    : 'https://api.example.com/v1'
            }
            required
          />
          {sourceType === 'self_hosted' && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onDetectEngine}
              disabled={props.detectingEngine}
              style={{ height: 40, flexShrink: 0 }}
            >
              {props.detectingEngine ? (
                <span className="spinner" />
              ) : (
                <Cpu size={14} strokeWidth={1.7} />
              )}
              识别引擎与模型
            </button>
          )}
        </div>
        {sourceType === 'self_hosted' && props.detectedBannerText && (
          <div className="detect-engine-pill tabular">
            <span className="inline-dot on" />
            <span>{props.detectedBannerText}</span>
          </div>
        )}
      </div>

      <div className="form-field full">
        <div className="form-label-row">
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <label className="form-label" style={{ margin: 0 }}>
              API Key
            </label>
            {props.authType !== 'none' && props.onKeyPoolModeChange && (
              <div className="chip-row" style={{ gap: 4 }}>
                <button
                  type="button"
                  className={`chip ${!isPoolMode ? 'selected' : ''}`}
                  style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => props.onKeyPoolModeChange?.('single')}
                >
                  单 Key
                </button>
                <button
                  type="button"
                  className={`chip ${isPoolMode ? 'selected' : ''}`}
                  style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => props.onKeyPoolModeChange?.('pool')}
                >
                  多 Key 轮询池
                </button>
              </div>
            )}
          </div>
          {sourceType === 'self_hosted' && (
            <button
              type="button"
              className="link-inline-btn"
              onClick={props.onToggleAuthNone}
            >
              {props.authType === 'none'
                ? '需要填写 API Key？'
                : '切换为免鉴权'}
            </button>
          )}
          {canTestQuota && (
            <button
              type="button"
              className="btn btn-secondary"
              style={{ height: 28, padding: '0 10px', fontSize: 12 }}
              onClick={props.onProbeQuota}
              disabled={props.probingQuota}
            >
              {props.probingQuota ? (
                <span className="spinner" />
              ) : (
                <Wallet size={13} strokeWidth={1.7} />
              )}
              测剩余额度
            </button>
          )}
        </div>

        {isPoolMode && props.authType !== 'none' ? (
          <div>
            {editing && savedPoolCount > 0 && (
              <div
                className="flex-inline-wrap tabular"
                style={{ gap: 6, marginBottom: 8, fontSize: 12, color: 'var(--muted)' }}
              >
                <span>已加密保存 {savedPoolCount} 个轮询 Key</span>
                {editing.runtime?.keyPool && (
                  <span>
                    · 健康 {editing.runtime.keyPool.healthyKeys}/
                    {editing.runtime.keyPool.totalKeys}
                  </span>
                )}
                {(editing.maskedApiKeys ?? []).slice(0, 8).map((mk, idx) => (
                  <span key={`${mk}-${idx}`} className="pill pill-neutral pill-xs mono">
                    {mk}
                  </span>
                ))}
              </div>
            )}
            <textarea
              className="textarea mono"
              rows={4}
              value={props.apiKeysText ?? ''}
              onChange={(e) => props.onApiKeysTextChange?.(e.target.value)}
              placeholder={
                editing && savedPoolCount > 0
                  ? `已加密保存 ${savedPoolCount} 个轮询 Key，留空保持不变；输入新列表（每行一把，最多 50 把）将覆盖更新`
                  : '每行输入一把上游 API Key（1~50 把，自动汇总剩余额度并在单 Key 耗尽或限流时自动切换）'
              }
            />
          </div>
        ) : (
          <div className="input-with-action">
            <input
              className="input mono"
              type={props.showKey ? 'text' : 'password'}
              value={props.apiKey}
              onChange={(e) => props.onApiKeyChange(e.target.value)}
              placeholder={
                props.authType === 'none'
                  ? presetId === 'magpie-plugin'
                    ? '已由 Magpie 订阅插件自动托管 OAuth / 凭据，无需手动填写'
                    : '本地免鉴权模式无需填写'
                  : editing?.hasApiKey
                    ? `已加密保存 (${editing.apiKeyMasked})，留空保持不变`
                    : '输入上游 API Key'
              }
              disabled={props.authType === 'none'}
            />
            {props.authType !== 'none' && (
              <button
                type="button"
                className="btn btn-ghost btn-icon input-action-btn"
                onClick={props.onToggleShowKey}
                aria-label={props.showKey ? '隐藏 API Key' : '显示 API Key'}
              >
                {props.showKey ? (
                  <EyeOff size={15} strokeWidth={1.65} />
                ) : (
                  <Eye size={15} strokeWidth={1.65} />
                )}
              </button>
            )}
          </div>
        )}

        {props.probedQuota && (
          <div
            className={`quota-probe-preview ${
              props.probedQuota.ok ? '' : 'is-error'
            }`.trim()}
          >
            {props.probedQuota.ok && props.probedQuota.quota ? (
              <>
                <div className="quota-probe-head tabular">
                  <div className="flex-inline-wrap" style={{ gap: 8 }}>
                    <span className="inline-dot on" />
                    <strong>
                      {previewPair
                        ? previewPair.primary
                        : props.probedQuota.quota.rolling
                          ? `5h/日水位 ${props.probedQuota.quota.rolling.percent}%`
                          : '额度连通'}
                    </strong>
                    {previewPair?.secondary && (
                      <span className="quota-probe-muted">
                        / {previewPair.secondary}
                      </span>
                    )}
                    {props.probedQuota.quota.balance?.planName && (
                      <span className="pill pill-neutral pill-xs">
                        {props.probedQuota.quota.balance.planName}
                      </span>
                    )}
                    {props.probedQuota.quota.balance?.expiresAt && (
                      <span className="pill pill-neutral pill-xs">
                        {formatExpiryLabel(
                          props.probedQuota.quota.balance.expiresAt,
                        )}
                      </span>
                    )}
                  </div>
                  <span className="quota-probe-muted">
                    {props.probedQuota.latencyMs}ms
                  </span>
                </div>
                {previewPair && previewPair.remainingPercent !== null && (
                  <div className="quota-meter-track" aria-hidden="true">
                    <div
                      className={`quota-meter-fill ${
                        previewPair.remainingPercent <= 15
                          ? 'is-low'
                          : previewPair.remainingPercent <= 35
                            ? 'is-warn'
                            : ''
                      }`.trim()}
                      style={{ width: `${previewPair.remainingPercent}%` }}
                    />
                  </div>
                )}
                {props.probedQuota.quota.keyBalances &&
                  props.probedQuota.quota.keyBalances.length > 1 && (
                    <div className="quota-key-list tabular">
                      {props.probedQuota.quota.keyBalances.map((kb) => {
                        const fmt =
                          kb.currency === 'CNY' ? formatCny : formatUsd;
                        const statusText = kb.error
                          ? kb.error
                          : kb.unlimited
                            ? '无限额'
                            : kb.depleted
                              ? '已耗尽'
                              : kb.remaining !== null
                                ? `剩 ${fmt(kb.remaining)}${kb.total !== null ? ` / ${fmt(kb.total)}` : ''}`
                                : '可用';
                        return (
                          <div
                            key={`${kb.keyIndex}-${kb.maskedKey}`}
                            className={`quota-key-row ${
                              kb.depleted || kb.error ? 'is-depleted' : ''
                            }`.trim()}
                          >
                            <span className="mono">{kb.maskedKey}</span>
                            <span>
                              {statusText}
                              {kb.expiresAt
                                ? ` · ${formatExpiryLabel(kb.expiresAt)}`
                                : ''}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
              </>
            ) : (
              <div className="quota-probe-error">
                {props.probedQuota.error || '未能获取上游剩余额度'}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
