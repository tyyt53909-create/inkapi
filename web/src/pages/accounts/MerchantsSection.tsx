import { Award, Edit3, Plus, Store } from 'lucide-react';
import { useMemo } from 'react';
import type {
  AdminMerchantApplicationView,
  CreditsSettings,
  MerchantLeaderboardItemView,
  MerchantView,
} from '../../api';
import {
  CreditsAmount,
  SegmentedControl,
  ToggleSwitch,
} from '../../components/UiPrimitives';
import {
  formatCommissionPercent,
  formatCreditsParts,
  formatTimeShort,
} from '../../utils/format';

export type MerchantsPanelView = 'list' | 'applications' | 'leaderboard';
export type AppFilterStatus = 'pending' | 'all';
export type LeaderboardDays = '7' | '30';

const SOURCE_SHORT_LABEL: Record<string, string> = {
  official_payg: '官方按量',
  self_hosted: '自部署',
  subscription_relay: '订阅转发',
};

export interface MerchantsSectionProps {
  merchants: MerchantView[];
  loading: boolean;
  merchantsError: string;
  isMobile: boolean;
  hasUsers: boolean;
  credits?: CreditsSettings;
  effectiveCredits: CreditsSettings;
  defaultRate: number;
  userNameMap: Map<string, string>;
  togglingMerchantId: string | null;
  merchantPanelView: MerchantsPanelView;
  onChangePanelView: (next: MerchantsPanelView) => void;
  appFilterStatus: AppFilterStatus;
  onChangeAppFilterStatus: (next: AppFilterStatus) => void;
  applications: AdminMerchantApplicationView[];
  pendingAppsCount: number;
  leaderboardDays: LeaderboardDays;
  onChangeLeaderboardDays: (next: LeaderboardDays) => void;
  leaderboardItems: MerchantLeaderboardItemView[];
  leaderboardLoading: boolean;
  onRetry: () => void;
  onOpenCreateMerchant: () => void;
  onOpenEditMerchant: (merchant: MerchantView) => void;
  onOpenDepositModal: (merchant: MerchantView) => void;
  onToggleMerchantStatus: (merchant: MerchantView, active: boolean) => void;
  onOpenApproveApp: (app: AdminMerchantApplicationView) => void;
  onOpenRejectApp: (app: AdminMerchantApplicationView) => void;
}

export function MerchantsSection(props: MerchantsSectionProps) {
  const {
    merchants,
    loading,
    merchantsError,
    isMobile,
    hasUsers,
    credits,
    effectiveCredits,
    defaultRate,
    userNameMap,
    togglingMerchantId,
    merchantPanelView,
    appFilterStatus,
    applications,
    pendingAppsCount,
    leaderboardDays,
    leaderboardItems,
    leaderboardLoading,
  } = props;

  const displayedApplications = useMemo(
    () =>
      appFilterStatus === 'pending'
        ? applications.filter((a) => a.status === 'pending')
        : applications,
    [applications, appFilterStatus],
  );

  if (merchantPanelView === 'applications') {
    return (
      <div>
        <div
          className="flex-inline-wrap"
          style={{ justifyContent: 'space-between', marginBottom: 14 }}
        >
          <SegmentedControl<AppFilterStatus>
            value={appFilterStatus}
            onChange={props.onChangeAppFilterStatus}
            options={[
              {
                value: 'pending',
                label: `待审核（${pendingAppsCount}）`,
              },
              { value: 'all', label: `全部（${applications.length}）` },
            ]}
          />
        </div>

        {displayedApplications.length === 0 ? (
          <div className="empty-state" style={{ padding: '36px 16px' }}>
            <Store size={28} strokeWidth={1.5} color="var(--meta)" />
            <span>
              {appFilterStatus === 'pending'
                ? '当前没有待审核的商家入驻申请'
                : '暂无商家入驻申请记录'}
            </span>
          </div>
        ) : isMobile ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {displayedApplications.map((app) => {
              const userLabel = app.applicantUsername
                ? `@${app.applicantUsername}`
                : (userNameMap.get(app.userId) ?? app.userId);
              const statusCls =
                app.status === 'pending'
                  ? 'pill-warn'
                  : app.status === 'approved'
                    ? 'pill-success'
                    : 'pill-danger';
              const statusLabel =
                app.status === 'pending'
                  ? '待审核'
                  : app.status === 'approved'
                    ? '已开通'
                    : '已驳回';

              return (
                <div key={app.id} className="mobile-entity-card tabular">
                  <div className="mobile-entity-top">
                    <div>
                      <strong>{app.proposedName}</strong>
                      <div
                        className="mono"
                        style={{
                          fontSize: 12,
                          color: 'var(--muted)',
                          marginTop: 2,
                        }}
                      >
                        {userLabel} · {formatTimeShort(app.createdAt)}
                      </div>
                    </div>
                    <span className={`pill pill-xs ${statusCls}`}>
                      {statusLabel}
                    </span>
                  </div>

                  <div className="flex-inline-wrap" style={{ gap: 6 }}>
                    {(app.plannedSourceTypes ?? []).map((src) => (
                      <span key={src} className="pill pill-neutral pill-xs">
                        {SOURCE_SHORT_LABEL[src] ?? src}
                      </span>
                    ))}
                    {app.riskAcknowledged && (
                      <span className="pill pill-accent pill-xs">
                        已签风险确认
                      </span>
                    )}
                  </div>

                  {app.intro && (
                    <div style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
                      {app.intro}
                    </div>
                  )}

                  {app.reviewNote && (
                    <div style={{ fontSize: 12, color: 'var(--meta)' }}>
                      审核备注：{app.reviewNote}
                    </div>
                  )}

                  {app.status === 'pending' && (
                    <div className="mobile-entity-actions">
                      <div className="mobile-entity-btn-group">
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => props.onOpenApproveApp(app)}
                        >
                          批准开通
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => props.onOpenRejectApp(app)}
                        >
                          驳回
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table tabular">
              <thead>
                <tr>
                  <th>申请店铺 / 简介</th>
                  <th>申请账号</th>
                  <th>计划供给类型</th>
                  <th>申请时间</th>
                  <th>状态</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {displayedApplications.map((app) => {
                  const userLabel = app.applicantUsername
                    ? `@${app.applicantUsername}`
                    : (userNameMap.get(app.userId) ?? app.userId);
                  const statusCls =
                    app.status === 'pending'
                      ? 'pill-warn'
                      : app.status === 'approved'
                        ? 'pill-success'
                        : 'pill-danger';
                  const statusLabel =
                    app.status === 'pending'
                      ? '待审核'
                      : app.status === 'approved'
                        ? '已开通'
                        : '已驳回';

                  return (
                    <tr key={app.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>
                          {app.proposedName}
                        </div>
                        {app.intro && (
                          <div
                            style={{
                              fontSize: 12,
                              color: 'var(--muted)',
                              marginTop: 2,
                              maxWidth: 280,
                            }}
                          >
                            {app.intro}
                          </div>
                        )}
                      </td>
                      <td className="mono">{userLabel}</td>
                      <td>
                        <div className="flex-inline-wrap" style={{ gap: 5 }}>
                          {(app.plannedSourceTypes ?? []).map((src) => (
                            <span
                              key={src}
                              className="pill pill-neutral pill-xs"
                            >
                              {SOURCE_SHORT_LABEL[src] ?? src}
                            </span>
                          ))}
                          {app.riskAcknowledged && (
                            <span className="pill pill-accent pill-xs">
                              风险已签
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ fontSize: 12.5 }}>
                        {formatTimeShort(app.createdAt)}
                      </td>
                      <td>
                        <span className={`pill pill-xs ${statusCls}`}>
                          {statusLabel}
                        </span>
                        {app.reviewNote && (
                          <div
                            style={{
                              fontSize: 11.5,
                              color: 'var(--meta)',
                              marginTop: 3,
                            }}
                          >
                            {app.reviewNote}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {app.status === 'pending' ? (
                          <div className="table-actions">
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => props.onOpenApproveApp(app)}
                            >
                              批准开通
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => props.onOpenRejectApp(app)}
                            >
                              驳回
                            </button>
                          </div>
                        ) : (
                          <span style={{ color: 'var(--meta)' }}>—</span>
                        )}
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

  if (merchantPanelView === 'leaderboard') {
    return (
      <div>
        <div
          className="flex-inline-wrap"
          style={{ justifyContent: 'space-between', marginBottom: 14 }}
        >
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <Award size={15} strokeWidth={1.7} color="var(--muted)" />
            <span style={{ fontWeight: 600, fontSize: 14 }}>
              商家收益与抽成贡献榜
            </span>
          </div>
          <SegmentedControl<LeaderboardDays>
            value={leaderboardDays}
            onChange={props.onChangeLeaderboardDays}
            options={[
              { value: '7', label: '近 7 天' },
              { value: '30', label: '近 30 天' },
            ]}
          />
        </div>

        {leaderboardLoading && leaderboardItems.length === 0 ? (
          <div className="skeleton" style={{ height: 150 }} />
        ) : leaderboardItems.length === 0 ? (
          <div className="empty-state" style={{ padding: '36px 16px' }}>
            <Award size={28} strokeWidth={1.5} color="var(--meta)" />
            <span>所选周期暂无商家结算排行数据</span>
          </div>
        ) : isMobile ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {leaderboardItems.map((row, idx) => {
              const rank = idx + 1;
              const net = row.netEarningCny ?? 0;
              const comm = row.platformCommissionCny ?? 0;
              return (
                <div key={row.merchantId} className="mobile-entity-card tabular">
                  <div className="mobile-entity-top">
                    <div className="flex-inline-wrap" style={{ gap: 6 }}>
                      <span className="pill pill-neutral pill-xs mono">
                        #{rank}
                      </span>
                      <strong>{row.merchantName}</strong>
                      {row.ownerUsername && (
                        <span
                          className="mono"
                          style={{ fontSize: 12, color: 'var(--muted)' }}
                        >
                          @{row.ownerUsername}
                        </span>
                      )}
                    </div>
                    <span className="pill pill-success pill-xs">
                      信誉 {(row.reputationScore ?? 80).toFixed(1)}
                    </span>
                  </div>
                  <div className="mobile-entity-meta">
                    <span>
                      渠道 {row.activeChannelCount}（转售{' '}
                      {row.resaleChannelCount ?? 0}）
                    </span>
                    <span>请求 {row.requests} 次</span>
                  </div>
                  <div className="mobile-entity-meta">
                    <span>
                      净收益 {formatCreditsParts(net, effectiveCredits).primary}
                    </span>
                    <span>
                      待结{' '}
                      {
                        formatCreditsParts(
                          row.pendingEarningCny ?? 0,
                          effectiveCredits,
                        ).primary
                      }
                    </span>
                    <span>
                      平台抽成{' '}
                      {formatCreditsParts(comm, effectiveCredits).primary}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table tabular">
              <thead>
                <tr>
                  <th>排名</th>
                  <th>商家名</th>
                  <th>信誉分</th>
                  <th>有效 / 转卖渠道</th>
                  <th>请求量</th>
                  <th>商家净收益</th>
                  <th>T+7 待结</th>
                  <th style={{ textAlign: 'right' }}>平台抽成贡献</th>
                </tr>
              </thead>
              <tbody>
                {leaderboardItems.map((row, idx) => {
                  const rank = idx + 1;
                  const net = row.netEarningCny ?? 0;
                  const comm = row.platformCommissionCny ?? 0;
                  return (
                    <tr key={row.merchantId}>
                      <td className="mono" style={{ fontWeight: 600 }}>
                        #{rank}
                      </td>
                      <td>
                        <div className="flex-inline-wrap" style={{ gap: 6 }}>
                          <span style={{ fontWeight: 600 }}>
                            {row.merchantName}
                          </span>
                          {row.ownerUsername && (
                            <span
                              className="mono"
                              style={{ fontSize: 12, color: 'var(--muted)' }}
                            >
                              @{row.ownerUsername}
                            </span>
                          )}
                          {row.status === 'suspended' && (
                            <span className="pill pill-warn pill-xs">
                              已停用
                            </span>
                          )}
                        </div>
                      </td>
                      <td>{(row.reputationScore ?? 80).toFixed(1)}</td>
                      <td>
                        {row.activeChannelCount} / {row.resaleChannelCount ?? 0}
                      </td>
                      <td>{row.requests}</td>
                      <td>
                        <CreditsAmount cny={net} credits={effectiveCredits} />
                      </td>
                      <td>
                        <CreditsAmount
                          cny={row.pendingEarningCny ?? 0}
                          credits={effectiveCredits}
                        />
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <CreditsAmount cny={comm} credits={effectiveCredits} />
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

  return (
    <>
      {pendingAppsCount > 0 && (
        <div
          className="inline-warn-note"
          style={{
            marginTop: 0,
            marginBottom: 14,
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span className="tabular">
            有 {pendingAppsCount} 份商家入驻申请待审核
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => props.onChangePanelView('applications')}
          >
            前往审核
          </button>
        </div>
      )}

      {loading && merchants.length === 0 && !merchantsError ? (
        <div className="skeleton" style={{ height: 180 }} />
      ) : merchantsError ? (
        <div className="empty-state">
          <Store size={30} strokeWidth={1.5} color="var(--meta)" />
          <span>商家服务暂不可用</span>
          <span className="stat-meta" style={{ margin: 0 }}>
            {merchantsError}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={props.onRetry}
          >
            重试
          </button>
        </div>
      ) : merchants.length === 0 ? (
        <div className="empty-state">
          <Store size={30} strokeWidth={1.5} color="var(--meta)" />
          <span>还没有开通商家身份</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={props.onOpenCreateMerchant}
            disabled={!hasUsers}
          >
            <Plus size={14} strokeWidth={2} />
            开通第一个商家
          </button>
        </div>
      ) : !isMobile ? (
        <div className="table-wrap desktop-only-table">
          <table className="data-table">
            <thead>
              <tr>
                <th>商家名称</th>
                <th>所属账号</th>
                <th>抽成比例</th>
                <th>信誉 / 保证金 / T+7 待结</th>
                <th>累计收益</th>
                <th>状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {merchants.map((m) => {
                const isPlatform = m.id === 'mch_platform';
                const ownerText = m.ownerUsername
                  ? `@${m.ownerUsername}`
                  : (userNameMap.get(m.ownerUserId) ?? m.ownerUserId);
                return (
                  <tr
                    key={m.id}
                    className={m.status === 'suspended' ? 'row-disabled' : ''}
                  >
                    <td>
                      <div className="flex-inline-wrap">
                        <span style={{ fontWeight: 600 }}>{m.name}</span>
                        {isPlatform && (
                          <span className="pill pill-accent pill-xs">
                            平台自营
                          </span>
                        )}
                      </div>
                      {m.notes && (
                        <div
                          style={{
                            fontSize: 12,
                            color: 'var(--meta)',
                            marginTop: 2,
                          }}
                        >
                          {m.notes}
                        </div>
                      )}
                    </td>
                    <td className="mono" style={{ color: 'var(--fg-2)' }}>
                      {ownerText}
                    </td>
                    <td className="tabular">
                      {m.commissionRate !== null &&
                      m.commissionRate !== undefined ? (
                        <span style={{ fontWeight: 500 }}>
                          {formatCommissionPercent(m.commissionRate)}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--muted)' }}>
                          跟随全站（{formatCommissionPercent(defaultRate)}）
                        </span>
                      )}
                    </td>
                    <td className="tabular" style={{ fontSize: 12.5 }}>
                      <div>
                        信誉{' '}
                        <strong>{(m.reputationScore ?? 80).toFixed(0)}</strong>
                        {m.settlementFrozen && (
                          <span
                            className="pill pill-danger pill-xs"
                            style={{ marginLeft: 6 }}
                          >
                            已冻款
                          </span>
                        )}
                      </div>
                      <div style={{ color: 'var(--muted)', marginTop: 2 }}>
                        押金{' '}
                        {isPlatform
                          ? '免押'
                          : `${formatCreditsParts(m.depositBalanceCny ?? 0, credits).primary} / ${formatCreditsParts(m.requiredDepositCny ?? 50, credits).primary}`}
                        {(m.pendingEarningCny ?? 0) > 0 &&
                          ` · 待结 ${formatCreditsParts(m.pendingEarningCny ?? 0, credits).primary}`}
                      </div>
                    </td>
                    <td className="tabular">
                      <CreditsAmount
                        cny={m.earnedTotalCny}
                        credits={credits}
                        layout="stacked"
                      />
                    </td>
                    <td>
                      <span
                        className={`pill ${
                          m.status === 'active' ? 'pill-success' : 'pill-warn'
                        }`}
                      >
                        <span className="pill-dot" />
                        {m.status === 'active' ? '营业中' : '已停用'}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="table-actions">
                        {!isPlatform && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => props.onOpenDepositModal(m)}
                          >
                            押金
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onOpenEditMerchant(m)}
                          title="编辑商家"
                          aria-label={`编辑 ${m.name}`}
                        >
                          <Edit3 size={15} strokeWidth={1.65} />
                        </button>
                        <span
                          title={
                            isPlatform
                              ? '平台自营商家不可停用'
                              : m.status === 'active'
                                ? '停用商家'
                                : '恢复商家'
                          }
                        >
                          <ToggleSwitch
                            checked={m.status === 'active'}
                            disabled={
                              isPlatform || togglingMerchantId === m.id
                            }
                            onChange={(val) =>
                              props.onToggleMerchantStatus(m, val)
                            }
                            ariaLabel={`启用或停用商家 ${m.name}`}
                          />
                        </span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="mobile-card-list">
          {merchants.map((m) => {
            const isPlatform = m.id === 'mch_platform';
            const ownerText = m.ownerUsername
              ? `@${m.ownerUsername}`
              : (userNameMap.get(m.ownerUserId) ?? m.ownerUserId);
            return (
              <div
                key={m.id}
                className="mobile-entity-card"
                style={
                  m.status === 'suspended' ? { opacity: 0.65 } : undefined
                }
              >
                <div className="mobile-entity-top">
                  <div className="flex-inline-wrap">
                    <span style={{ fontWeight: 600 }}>{m.name}</span>
                    {isPlatform && (
                      <span className="pill pill-accent pill-xs">平台自营</span>
                    )}
                  </div>
                  <span
                    className={`pill ${
                      m.status === 'active' ? 'pill-success' : 'pill-warn'
                    }`}
                  >
                    <span className="pill-dot" />
                    {m.status === 'active' ? '营业中' : '已停用'}
                  </span>
                </div>

                <div className="mobile-entity-meta tabular">
                  <span>
                    账号：<span className="mono">{ownerText}</span>
                  </span>
                  <span>
                    抽成：
                    {m.commissionRate !== null &&
                    m.commissionRate !== undefined
                      ? formatCommissionPercent(m.commissionRate)
                      : `跟随全站 (${formatCommissionPercent(defaultRate)})`}
                  </span>
                  <span>
                    信誉 {(m.reputationScore ?? 80).toFixed(0)}
                    {m.settlementFrozen ? ' · 已冻款' : ''}
                  </span>
                  {!isPlatform && (
                    <span>
                      押金{' '}
                      {
                        formatCreditsParts(m.depositBalanceCny ?? 0, credits)
                          .primary
                      }{' '}
                      /{' '}
                      {
                        formatCreditsParts(m.requiredDepositCny ?? 50, credits)
                          .primary
                      }
                    </span>
                  )}
                </div>

                <div className="tabular" style={{ fontSize: 13 }}>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                    累计收益：
                  </span>
                  <CreditsAmount cny={m.earnedTotalCny} credits={credits} />
                </div>

                {m.notes && (
                  <div style={{ fontSize: 12, color: 'var(--meta)' }}>
                    {m.notes}
                  </div>
                )}

                <div className="mobile-entity-actions">
                  <div className="mobile-entity-btn-group">
                    {!isPlatform && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => props.onOpenDepositModal(m)}
                      >
                        押金
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => props.onOpenEditMerchant(m)}
                    >
                      <Edit3 size={13} strokeWidth={1.7} />
                      编辑
                    </button>
                  </div>
                  <span
                    title={
                      isPlatform
                        ? '平台自营商家不可停用'
                        : m.status === 'active'
                          ? '停用商家'
                          : '恢复商家'
                    }
                  >
                    <ToggleSwitch
                      checked={m.status === 'active'}
                      disabled={isPlatform || togglingMerchantId === m.id}
                      onChange={(val) => props.onToggleMerchantStatus(m, val)}
                      ariaLabel={`启用或停用商家 ${m.name}`}
                    />
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
