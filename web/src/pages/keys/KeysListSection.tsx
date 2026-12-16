import {
  BarChart3,
  Edit3,
  KeyRound,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import type { ApiKeyView } from '../../api';
import { Sparkline } from '../../components/charts/VisualCharts';
import { KeyConnectivityTestButton } from '../../components/KeyConnectivityTestButton';
import { ToggleSwitch } from '../../components/UiPrimitives';
import { formatCacheRate } from '../../utils/cache';
import {
  formatCny,
  formatExpiryLabel,
  formatTimeShort,
  formatTokens,
} from '../../utils/format';
import { formatKeyGuardrails, type AdjustTarget } from './keys-helpers';

export function KeysListSection(props: {
  keys: ApiKeyView[];
  loading: boolean;
  globalKeyDailyCostCny: number | null;
  onOpenCreateKey: () => void;
  onOpenEditKey: (k: ApiKeyView) => void;
  onOpenAdjust: (target: AdjustTarget) => void;
  onOpenCache: (k: ApiKeyView) => void;
  onRequestRotateKey: (k: ApiKeyView) => void;
  onToggleKey: (k: ApiKeyView, enabled: boolean) => void;
  onRequestDeleteKey: (k: ApiKeyView) => void;
  onToast?: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  return (
    <div className="card">
      <div className="section-header">
        <h2 className="section-title">团队子 Key</h2>
        <span className="stat-meta tabular" style={{ margin: 0 }}>
          共 {props.keys.length} 个
        </span>
      </div>

      {props.loading && props.keys.length === 0 ? (
        <div className="skeleton" style={{ height: 120 }} />
      ) : props.keys.length === 0 ? (
        <div className="empty-state" style={{ padding: '36px 16px' }}>
          <KeyRound size={28} strokeWidth={1.5} color="var(--meta)" />
          <span>还没有子 Key，签发一个即可接入 Claude Code 或 OpenCode</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={props.onOpenCreateKey}
          >
            签发第一个子 Key
          </button>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>名称 / 归属</th>
                <th>负载与限流</th>
                <th>今日用量</th>
                <th>近 7 天缓存</th>
                <th>永久累计 / 总额度</th>
                <th>有效期 / 最近使用</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {props.keys.map((k) => {
                const overSoft =
                  k.dailyTokenSoftLimit !== null &&
                  k.todayTokens >= k.dailyTokenSoftLimit;
                const guardrailText = formatKeyGuardrails(
                  k,
                  props.globalKeyDailyCostCny,
                );
                const liveConc = k.activeConcurrency ?? 0;
                const liveRpm = k.rpmCurrent ?? 0;
                const expiryText = formatExpiryLabel(k.expiresAt);
                const isExpired = expiryText === '已过期';
                const totalLimit = k.totalCostLimitCny;
                const usedCost = k.usedCostCny ?? 0;
                const hasTotalLimit = totalLimit !== null && totalLimit >= 0;
                const totalPct = hasTotalLimit
                  ? totalLimit === 0
                    ? 100
                    : Math.min(100, Math.round((usedCost / totalLimit) * 100))
                  : null;
                const overTotal = hasTotalLimit && usedCost >= totalLimit;
                const remainingTotal = hasTotalLimit
                  ? Math.max(0, totalLimit - usedCost)
                  : null;

                return (
                  <tr
                    key={k.id}
                    className={k.enabled && !isExpired ? '' : 'row-disabled'}
                  >
                    <td>
                      <div className="flex-inline-wrap">
                        <span style={{ fontWeight: 600 }}>{k.name}</span>
                        {k.memberName && (
                          <span className="pill pill-accent pill-xs">
                            {k.memberName}
                          </span>
                        )}
                        {(k.allowedGroups ?? []).map((g) => (
                          <span
                            key={g}
                            className="pill pill-neutral pill-xs mono"
                          >
                            {g}
                          </span>
                        ))}
                        {k.priceMultiplier !== undefined &&
                          k.priceMultiplier !== 1 && (
                            <span
                              className="pill pill-neutral pill-xs tabular"
                              title="计费倍率"
                            >
                              ×{k.priceMultiplier}
                            </span>
                          )}
                        {!k.enabled && (
                          <span className="pill pill-neutral pill-xs">
                            已停用
                          </span>
                        )}
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          color: 'var(--meta)',
                          marginTop: 3,
                        }}
                      >
                        {k.keyPrefix}
                      </div>
                    </td>

                    <td className="tabular" style={{ fontSize: 12.5 }}>
                      <div style={{ color: 'var(--fg-2)' }}>
                        并发 {liveConc}
                        {k.maxConcurrency ? `/${k.maxConcurrency}` : ''} · RPM{' '}
                        {liveRpm}
                        {k.rpmLimit ? `/${k.rpmLimit}` : ''}
                        {k.tpmLimit ? ` · TPM ${formatTokens(k.tpmLimit)}` : ''}
                      </div>
                      {guardrailText && (
                        <div style={{ color: 'var(--meta)', fontSize: 11.5 }}>
                          {guardrailText}
                        </div>
                      )}
                    </td>

                    <td className="tabular">
                      <div>
                        <span
                          style={{
                            color: overSoft
                              ? k.enforceDailyTokenLimit
                                ? 'var(--danger)'
                                : 'var(--warn)'
                              : 'var(--fg)',
                          }}
                        >
                          {formatTokens(k.todayTokens)}
                        </span>{' '}
                        <span style={{ color: 'var(--meta)', fontSize: 12 }}>
                          ({k.todayRequests} 次)
                        </span>
                      </div>
                      {(() => {
                        const rowCostLimit =
                          k.dailyCostSoftLimitCny ??
                          (props.globalKeyDailyCostCny &&
                          props.globalKeyDailyCostCny > 0
                            ? props.globalKeyDailyCostCny
                            : null);
                        if (
                          (k.todayEstimatedCostCny ?? 0) <= 0 &&
                          rowCostLimit === null
                        ) {
                          return null;
                        }
                        const overBudget =
                          rowCostLimit !== null &&
                          (k.todayEstimatedCostCny ?? 0) >= rowCostLimit;
                        return (
                          <div
                            style={{
                              fontSize: 11.5,
                              color: overBudget
                                ? k.enforceDailyCostLimit
                                  ? 'var(--danger)'
                                  : 'var(--warn)'
                                : 'var(--meta)',
                            }}
                          >
                            {formatCny(k.todayEstimatedCostCny ?? 0)}
                            {rowCostLimit !== null ? ` / ¥${rowCostLimit}` : ''}
                          </div>
                        );
                      })()}
                    </td>

                    <td className="tabular">
                      <button
                        type="button"
                        className="cache-cell"
                        onClick={() => props.onOpenCache(k)}
                        title="查看该子 Key 的缓存趋势"
                      >
                        <span className="cache-rate">
                          {formatCacheRate(k.cacheHitRate7d, k.inputTokens7d)}
                        </span>
                        <span className="cache-spark">
                          <Sparkline
                            values={k.cacheHitSpark7d ?? []}
                            height={18}
                            color="var(--accent)"
                            ariaLabel={`${k.name} 近 7 天缓存命中趋势`}
                          />
                        </span>
                        <span className="cache-sub">
                          缓存读 {formatTokens(k.cacheReadTokens7d ?? 0)}
                        </span>
                      </button>
                    </td>

                    <td className="tabular">
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <span
                          style={{
                            fontWeight: 600,
                            color: overTotal
                              ? k.enforceTotalCostLimit
                                ? 'var(--danger)'
                                : 'var(--warn)'
                              : 'var(--fg)',
                          }}
                        >
                          {formatCny(usedCost)}
                        </span>
                        {hasTotalLimit && (
                          <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                            / {formatCny(totalLimit)}
                          </span>
                        )}
                        {k.enforceTotalCostLimit && hasTotalLimit && (
                          <span className="pill pill-warn pill-xs">硬熔断</span>
                        )}
                      </div>
                      {totalPct !== null && (
                        <div
                          className="wallet-progress-track"
                          style={{ marginTop: 5, maxWidth: 160 }}
                          title={`剩余 ${formatCny(remainingTotal ?? 0)}`}
                        >
                          <div
                            className={`wallet-progress-bar ${
                              totalPct >= 95
                                ? 'danger'
                                : totalPct >= 80
                                  ? 'warn'
                                  : ''
                            }`}
                            style={{ width: `${totalPct}%` }}
                          />
                        </div>
                      )}
                      <div
                        style={{
                          fontSize: 11.5,
                          color: 'var(--meta)',
                          marginTop: 3,
                        }}
                      >
                        {hasTotalLimit && (
                          <>剩余 {formatCny(remainingTotal ?? 0)} · </>
                        )}
                        {formatTokens(k.usedTokens ?? k.totalTokens)} ·{' '}
                        {k.usedRequests ?? k.totalRequests} 次
                      </div>
                    </td>

                    <td className="tabular" style={{ fontSize: 12 }}>
                      {expiryText ? (
                        <span
                          className={`pill pill-xs ${
                            isExpired ? 'pill-danger' : 'pill-neutral'
                          }`}
                        >
                          {expiryText}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--meta)' }}>永不过期</span>
                      )}
                      <div
                        style={{
                          color: 'var(--meta)',
                          fontSize: 11.5,
                          marginTop: 3,
                        }}
                      >
                        {k.lastUsedAt ? formatTimeShort(k.lastUsedAt) : '未使用'}
                      </div>
                    </td>

                    <td>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'flex-end',
                          gap: 4,
                        }}
                      >
                        <KeyConnectivityTestButton
                          keyId={k.id}
                          keyName={k.name}
                          mode="operator"
                          variant="icon"
                          onToast={props.onToast}
                        />
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onOpenCache(k)}
                          title="查看缓存明细"
                          aria-label={`查看 ${k.name} 缓存明细`}
                        >
                          <BarChart3 size={15} strokeWidth={1.65} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() =>
                            props.onOpenAdjust({
                              kind: 'key',
                              id: k.id,
                              name: k.name,
                              usedCostCny: usedCost,
                              totalCostLimitCny: totalLimit,
                            })
                          }
                          title="调额 / 重置已用"
                          aria-label="调整子 Key 额度"
                        >
                          <SlidersHorizontal size={15} strokeWidth={1.65} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onRequestRotateKey(k)}
                          title="重置密钥（旧密钥立即失效）"
                          aria-label={`重置 ${k.name} 密钥`}
                        >
                          <RotateCcw size={15} strokeWidth={1.65} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onOpenEditKey(k)}
                          title="编辑配额与权限"
                          aria-label="编辑子 Key"
                        >
                          <Edit3 size={15} strokeWidth={1.65} />
                        </button>
                        <ToggleSwitch
                          checked={k.enabled}
                          onChange={(val) => props.onToggleKey(k, val)}
                          ariaLabel={`开关 ${k.name}`}
                        />
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onRequestDeleteKey(k)}
                          title="吊销"
                          aria-label="删除子 Key"
                        >
                          <Trash2 size={15} strokeWidth={1.65} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
