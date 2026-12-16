import { BarChart3, Edit3, Plus, SlidersHorizontal, Trash2, Users } from 'lucide-react';
import type { MemberView } from '../../api';
import { Sparkline } from '../../components/charts/VisualCharts';
import { ToggleSwitch } from '../../components/UiPrimitives';
import { formatCacheRate } from '../../utils/cache';
import { formatCny, formatTokens } from '../../utils/format';
import type { AdjustTarget } from './keys-helpers';

export function MembersSection(props: {
  members: MemberView[];
  loading: boolean;
  onOpenCreateMember: () => void;
  onOpenEditMember: (m: MemberView) => void;
  onOpenAdjust: (target: AdjustTarget) => void;
  onOpenCache: (m: MemberView) => void;
  onToggleMember: (m: MemberView, enabled: boolean) => void;
  onRequestDeleteMember: (m: MemberView) => void;
}) {
  return (
    <div className="card">
      <div className="section-header">
        <h2 className="section-title">成员与团队共享钱包</h2>
        <span className="stat-meta tabular" style={{ margin: 0 }}>
          共 {props.members.length} 个
        </span>
      </div>

      {props.loading && props.members.length === 0 ? (
        <div className="skeleton" style={{ height: 120 }} />
      ) : props.members.length === 0 ? (
        <div className="empty-state" style={{ padding: '40px 16px' }}>
          <Users size={28} strokeWidth={1.5} color="var(--meta)" />
          <span>
            还没有成员或团队钱包，创建后可让多个子 Key 共享总预算与渠道分组
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={props.onOpenCreateMember}
          >
            <Plus size={14} strokeWidth={2} />
            新建第一个成员
          </button>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>成员 / 团队</th>
                <th>名下 Key</th>
                <th>允许分组 / 模型</th>
                <th>今日消耗</th>
                <th>近 7 天缓存</th>
                <th>共享钱包（累计 / 总额度）</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {props.members.map((m) => {
                const rawLimit = m.totalCostLimitCny;
                const earnedCny = m.earnedCny ?? 0;
                const hasTotalLimit = rawLimit !== null && rawLimit >= 0;
                const totalLimit = hasTotalLimit ? rawLimit + earnedCny : null;
                const totalPct =
                  totalLimit !== null
                    ? totalLimit <= 0
                      ? 100
                      : Math.min(
                          100,
                          Math.round((m.usedCostCny / totalLimit) * 100),
                        )
                    : null;
                const remainingTotal =
                  m.spendableCny !== undefined && m.spendableCny !== null
                    ? Math.max(0, m.spendableCny)
                    : totalLimit !== null
                      ? Math.max(0, totalLimit - m.usedCostCny)
                      : null;
                const overTotal =
                  totalLimit !== null && m.usedCostCny >= totalLimit;
                const overDaily =
                  m.dailyCostLimitCny !== null &&
                  m.dailyCostLimitCny > 0 &&
                  m.todayEstimatedCostCny >= m.dailyCostLimitCny;

                return (
                  <tr
                    key={m.id}
                    className={m.enabled ? '' : 'row-disabled'}
                  >
                    <td>
                      <div className="flex-inline-wrap">
                        <span style={{ fontWeight: 600 }}>{m.name}</span>
                        {!m.enabled && (
                          <span className="pill pill-neutral pill-xs">
                            已停用
                          </span>
                        )}
                      </div>
                      {m.notes && (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--meta)',
                            marginTop: 2,
                          }}
                        >
                          {m.notes}
                        </div>
                      )}
                    </td>

                    <td className="tabular" style={{ color: 'var(--fg-2)' }}>
                      {m.keyCount} 个
                    </td>

                    <td>
                      <div className="flex-inline-wrap" style={{ gap: 4 }}>
                        {m.allowedGroups.length > 0 ? (
                          m.allowedGroups.map((g) => (
                            <span
                              key={g}
                              className="pill pill-neutral pill-xs mono"
                            >
                              {g}
                            </span>
                          ))
                        ) : (
                          <span style={{ fontSize: 12, color: 'var(--meta)' }}>
                            全部分组
                          </span>
                        )}
                      </div>
                      {m.allowedModels.length > 0 && (
                        <div
                          className="mono"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--meta)',
                            marginTop: 3,
                          }}
                        >
                          {m.allowedModels.length === 1
                            ? `仅 ${m.allowedModels[0]}`
                            : `限 ${m.allowedModels.length} 模型`}
                        </div>
                      )}
                    </td>

                    <td className="tabular">
                      <div
                        style={{
                          color: overDaily
                            ? m.enforceDailyCostLimit
                              ? 'var(--danger)'
                              : 'var(--warn)'
                            : 'var(--fg)',
                          fontWeight: 500,
                        }}
                      >
                        {formatCny(m.todayEstimatedCostCny)}
                        {m.dailyCostLimitCny !== null && (
                          <span
                            style={{
                              color: 'var(--meta)',
                              fontWeight: 400,
                              fontSize: 12,
                            }}
                          >
                            {' '}
                            / ¥{m.dailyCostLimitCny}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        {formatTokens(m.todayTokens)} · {m.todayRequests} 次
                      </div>
                    </td>

                    <td className="tabular">
                      <button
                        type="button"
                        className="cache-cell"
                        onClick={() => props.onOpenCache(m)}
                        title="查看该成员的缓存趋势"
                      >
                        <span className="cache-rate">
                          {formatCacheRate(m.cacheHitRate7d, m.inputTokens7d)}
                        </span>
                        <span className="cache-spark">
                          <Sparkline
                            values={m.cacheHitSpark7d ?? []}
                            height={18}
                            color="var(--accent)"
                            ariaLabel={`${m.name} 近 7 天缓存命中趋势`}
                          />
                        </span>
                        <span className="cache-sub">
                          缓存读 {formatTokens(m.cacheReadTokens7d ?? 0)}
                        </span>
                      </button>
                    </td>

                    <td className="tabular">
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <span
                          style={{
                            fontWeight: 600,
                            color: overTotal
                              ? m.enforceTotalCostLimit
                                ? 'var(--danger)'
                                : 'var(--warn)'
                              : 'var(--fg)',
                          }}
                        >
                          {formatCny(m.usedCostCny)}
                        </span>
                        {totalLimit !== null ? (
                          <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                            / {formatCny(totalLimit)}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--meta)', fontSize: 12 }}>
                            （不限）
                          </span>
                        )}
                        {m.enforceTotalCostLimit && hasTotalLimit && (
                          <span className="pill pill-warn pill-xs">硬熔断</span>
                        )}
                      </div>
                      {totalPct !== null && (
                        <div
                          className="wallet-progress-track"
                          style={{ marginTop: 5, maxWidth: 180 }}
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
                        {formatTokens(m.usedTokens)} · {m.usedRequests} 次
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
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onOpenCache(m)}
                          title="查看缓存明细"
                          aria-label={`查看 ${m.name} 缓存明细`}
                        >
                          <BarChart3 size={15} strokeWidth={1.65} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() =>
                            props.onOpenAdjust({
                              kind: 'member',
                              id: m.id,
                              name: m.name,
                              usedCostCny: m.usedCostCny,
                              totalCostLimitCny: m.totalCostLimitCny,
                            })
                          }
                          title="调额 / 重置已用"
                          aria-label="调整成员额度"
                        >
                          <SlidersHorizontal size={15} strokeWidth={1.65} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onOpenEditMember(m)}
                          title="编辑成员"
                          aria-label="编辑成员"
                        >
                          <Edit3 size={15} strokeWidth={1.65} />
                        </button>
                        <ToggleSwitch
                          checked={m.enabled}
                          onChange={(val) => props.onToggleMember(m, val)}
                          ariaLabel={`启停成员 ${m.name}`}
                        />
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onRequestDeleteMember(m)}
                          title="删除成员"
                          aria-label="删除成员"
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
