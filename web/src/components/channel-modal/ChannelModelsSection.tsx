import { ArrowRight, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { Dispatch, SetStateAction } from 'react';
import type { ChannelSourceType, DetectEngineResponse } from '../../api';
import type { ModelMapRow } from './channel-modal-constants';

export interface ChannelModelsPrimaryFieldProps {
  sourceType: ChannelSourceType;
  upstreamModel: string;
  onUpstreamModelChange: (val: string) => void;
  isPassthrough: boolean;
  probing: boolean;
  onProbeModels: () => void;
  probedModels: string[];
  filteredModels: string[];
  probedModelDetails: DetectEngineResponse['modelDetails'];
  modelFilter: string;
  onModelFilterChange: (val: string) => void;
  onAutoFillMaxContextTokens: (ctxStr: string) => void;
}

export function ChannelModelsPrimaryField(
  props: ChannelModelsPrimaryFieldProps,
) {
  return (
    <div className="form-field full">
      <label className="form-label">上游模型 ID（通常不用改，* 表示透传）</label>
      <div className="input-row wrap-mobile">
        <input
          className="input mono"
          style={{ flex: '1 1 200px' }}
          value={props.upstreamModel}
          onChange={(e) => props.onUpstreamModelChange(e.target.value)}
          placeholder="deepseek-v4.1-flash 或 *（透传客户端模型名）"
        />
        <button
          type="button"
          className={`btn btn-secondary ${props.isPassthrough ? 'btn-active-soft' : ''}`}
          onClick={() => props.onUpstreamModelChange('*')}
          style={{ height: 40, flexShrink: 0 }}
          title="设为 * 后原样透传客户端请求的模型名"
        >
          设为透传 *
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={props.onProbeModels}
          disabled={props.probing}
          style={{ height: 40, flexShrink: 0 }}
        >
          {props.probing ? (
            <span className="spinner" />
          ) : (
            <RefreshCw size={14} strokeWidth={1.7} />
          )}
          拉取模型
        </button>
      </div>
      {props.probedModels.length > 0 && (
        <div style={{ marginTop: 8 }}>
          {props.probedModels.length > 8 && (
            <input
              className="input mono"
              style={{ height: 34, fontSize: 12.5, marginBottom: 8 }}
              value={props.modelFilter}
              onChange={(e) => props.onModelFilterChange(e.target.value)}
              placeholder={`搜索 ${props.probedModels.length} 个模型…`}
            />
          )}
          <div className="chip-row">
            {props.filteredModels.map((m) => {
              const detail = props.probedModelDetails.find((d) => d.id === m);
              const detailHint = detail
                ? [
                    detail.parameterSize,
                    detail.quantization,
                    detail.maxContextTokens
                      ? `${detail.maxContextTokens.toLocaleString('en-US')} ctx`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : '';
              return (
                <button
                  key={m}
                  type="button"
                  className={`chip mono ${props.upstreamModel === m ? 'selected' : ''}`}
                  style={{ height: 26, fontSize: 11.5 }}
                  title={detailHint || undefined}
                  onClick={() => {
                    props.onUpstreamModelChange(m);
                    if (
                      props.sourceType === 'self_hosted' &&
                      detail?.maxContextTokens &&
                      detail.maxContextTokens > 0
                    ) {
                      props.onAutoFillMaxContextTokens(
                        String(detail.maxContextTokens),
                      );
                    }
                  }}
                >
                  {m}
                </button>
              );
            })}
            {props.filteredModels.length === 0 && (
              <span className="stat-meta" style={{ margin: 0 }}>
                无匹配模型
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export interface ChannelQuickModelFieldProps {
  defaultModel: string;
  upstreamModel: string;
  modelPatternsText: string;
  probedModels: string[];
  probing: boolean;
  canProbe: boolean;
  probeHint: string;
  onProbeModels: () => void;
  onSelectModel: (model: string) => void;
}

export function ChannelQuickModelField(props: ChannelQuickModelFieldProps) {
  const current = props.upstreamModel.trim() || props.defaultModel.trim() || '*';
  const patternCount = props.modelPatternsText
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean).length;
  const isAll = current === '*';
  const isDefault = !isAll && current === props.defaultModel.trim();
  const hasProbe = props.probedModels.length > 0;
  const currentIsAvailable = hasProbe && props.probedModels.includes(current);

  return (
    <div className="quick-channel-model">
      <div className="quick-channel-model-head">
        <div className="quick-channel-model-copy">
          <label className="form-label">模型</label>
          <div className="quick-channel-meta">
            {patternCount > 0
              ? `已限定 ${patternCount} 个模型走这个渠道，请求名称会原样透传。`
              : isAll
                ? '全部模型原样透传，客户端请求什么就转发什么。'
                : isDefault
                  ? '使用预设默认模型，通常不需要修改。'
                  : '当前使用自定义模型 ID，可在高级设置中调整。'}
          </div>
        </div>
        <span className="pill pill-neutral pill-xs mono">
          {patternCount > 0
            ? `限定 ${patternCount} 个模型`
            : isAll
              ? '* 全部透传'
              : current}
        </span>
      </div>

      <div className="quick-channel-actions">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={props.onProbeModels}
          disabled={props.probing || !props.canProbe}
          title={!props.canProbe ? props.probeHint : undefined}
        >
          {props.probing ? (
            <span className="spinner" />
          ) : (
            <RefreshCw size={13} strokeWidth={1.7} />
          )}
          检测可用模型
        </button>
        {hasProbe && (
          <span className="quick-channel-status">
            <span className="inline-dot on" />
            已连通，返回 {props.probedModels.length} 个模型
            {patternCount === 0 &&
              !isAll &&
              (currentIsAvailable ? ' · 当前模型可用' : ' · 当前模型不在列表')}
          </span>
        )}
      </div>

      {hasProbe && patternCount === 0 && !isAll && !currentIsAvailable && (
        <div className="quick-channel-warning">
          <span>当前模型不在上游返回列表中，请选择一个可用模型：</span>
          <select
            className="select"
            value=""
            onChange={(event) => {
              if (event.target.value) {
                props.onSelectModel(event.target.value);
              }
            }}
          >
            <option value="" disabled>
              选择模型…
            </option>
            {props.probedModels.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}

export interface ChannelModelRoutingFieldsProps {
  modelPatternsText: string;
  onModelPatternsTextChange: (val: string) => void;
  modelMapRows: ModelMapRow[];
  setModelMapRows: Dispatch<SetStateAction<ModelMapRow[]>>;
}

export function ChannelModelRoutingFields(
  props: ChannelModelRoutingFieldsProps,
) {
  return (
    <>
      <div className="form-field full">
        <label className="form-label">
          限定走此渠道的模型（可选，逗号分隔；留空承接默认主池）
        </label>
        <input
          className="input mono"
          value={props.modelPatternsText}
          onChange={(e) => props.onModelPatternsTextChange(e.target.value)}
          placeholder="例如：deepseek-v4-pro, deepseek-reasoner"
        />
      </div>

      <div className="form-field full">
        <div className="form-label-row">
          <label className="form-label">
            模型映射（可选，客户端模型 → 上游模型）
          </label>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() =>
              props.setModelMapRows((prev) => [
                ...prev,
                { source: '', target: '' },
              ])
            }
          >
            <Plus size={13} strokeWidth={1.8} />
            添加映射
          </button>
        </div>
        {props.modelMapRows.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {props.modelMapRows.map((row, idx) => (
              <div key={idx} className="input-row stack-mobile">
                <input
                  className="input mono"
                  value={row.source}
                  onChange={(e) =>
                    props.setModelMapRows((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, source: e.target.value } : item,
                      ),
                    )
                  }
                  placeholder="客户端模型名，如 claude-3-7-sonnet"
                />
                <ArrowRight
                  size={14}
                  strokeWidth={1.7}
                  color="var(--meta)"
                  style={{ flexShrink: 0 }}
                />
                <input
                  className="input mono"
                  value={row.target}
                  onChange={(e) =>
                    props.setModelMapRows((prev) =>
                      prev.map((item, i) =>
                        i === idx ? { ...item, target: e.target.value } : item,
                      ),
                    )
                  }
                  placeholder="上游模型名，如 claude-sonnet-4"
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  onClick={() =>
                    props.setModelMapRows((prev) =>
                      prev.filter((_, i) => i !== idx),
                    )
                  }
                  aria-label="删除模型映射"
                >
                  <Trash2 size={15} strokeWidth={1.65} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
