import { useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Download,
  FileJson,
  FileSpreadsheet,
  ShieldCheck,
} from 'lucide-react';
import type { CreditsSettings } from '../../api';
import {
  buildOrgBillingExportUrl,
  type OrgBillingOverview,
  type OrgPermission,
  type OrgRole,
} from '../../api/orgs-api';
import {
  formatMicroCnyToCredits,
  getOrgCopy,
  type OrgUiLocale,
} from './org-copy';
import { getDefaultPermissionsForRole } from './OrgRoleManagerModal';

export interface OrgBillingPanelProps {
  orgId: string;
  myRole: OrgRole;
  myPermissions?: OrgPermission[];
  monthKey: string;
  onChangeMonth: (nextMonth: string) => void;
  billing: OrgBillingOverview | null;
  loading: boolean;
  effectiveCredits: CreditsSettings;
  locale: OrgUiLocale;
}

type BreakdownTab = 'by_member' | 'by_project' | 'by_model';

export function OrgBillingPanel(props: OrgBillingPanelProps) {
  const {
    orgId,
    myRole,
    myPermissions,
    monthKey,
    billing,
    loading,
    effectiveCredits,
    locale,
  } = props;
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('by_member');
  const copy = getOrgCopy(locale);
  const perms =
    myPermissions && myPermissions.length > 0
      ? myPermissions
      : getDefaultPermissionsForRole(myRole);
  const canExport = perms.includes('billing.view_all');
  const perCny = effectiveCredits.perCny || 100;
  const unitName = effectiveCredits.unitName || '积分';

  if (loading && !billing) {
    return <div className="skeleton" style={{ height: 220 }} />;
  }

  const usedMicro =
    (billing?.orgMonthSpentMicroCny ?? 0) +
    (billing?.orgMonthByokSpentMicroCny ?? 0);
  const usedFmt = formatMicroCnyToCredits(usedMicro, perCny, unitName, locale);
  const remainFmt =
    billing?.orgMonthRemainingMicroCny !== null &&
    billing?.orgMonthRemainingMicroCny !== undefined
      ? formatMicroCnyToCredits(
          billing.orgMonthRemainingMicroCny,
          perCny,
          unitName,
          locale,
        )
      : null;
  const cacheFmt = formatMicroCnyToCredits(
    billing?.estimatedCacheSavedMicroCny ?? 0,
    perCny,
    unitName,
    locale,
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div className="section-header" style={{ marginBottom: 0 }}>
          <div>
            <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <BarChart3 size={17} strokeWidth={1.8} />
              {copy.billing.title}
            </h2>
            <p className="section-subtitle">{copy.billing.subtitle}</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="month"
              className="input"
              style={{ width: 155 }}
              value={monthKey}
              onChange={(e) => e.target.value && props.onChangeMonth(e.target.value)}
            />
          </div>
        </div>

        {/* 80% / 90% Budget Alerts */}
        {billing && billing.alerts.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {billing.alerts.map((al) => (
              <div key={al.id} className="org-alert-banner">
                <AlertTriangle size={16} strokeWidth={2} style={{ flexShrink: 0 }} />
                <span>
                  {locale === 'en'
                    ? `${al.scopeType.toUpperCase()} (${al.scopeId}) reached ${al.thresholdPct}% of its ${al.monthKey} monthly budget.`
                    : `${al.scopeType === 'org' ? '团队整体' : al.scopeType === 'project' ? '项目' : '成员'}（${al.scopeId}）已触发 ${al.monthKey} 月度预算 ${al.thresholdPct}% 预警线。`}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Metric Cards */}
        <div className="org-metrics-grid">
          <div className="org-metric-card ink">
            <span className="org-metric-label">{copy.billing.metrics.orgMonthlyUsed}</span>
            <span className="org-metric-value">{usedFmt.primary}</span>
            <span className="org-metric-sub">
              {usedFmt.secondary} · {billing?.orgMonthRequestCount ?? 0}{' '}
              {locale === 'en' ? 'reqs' : '次调用'}
            </span>
          </div>
          <div className="org-metric-card">
            <span className="org-metric-label">{copy.billing.metrics.orgMonthlyRemaining}</span>
            <span className="org-metric-value">
              {remainFmt ? remainFmt.primary : copy.actions.unlimited}
            </span>
            <span className="org-metric-sub">
              {remainFmt ? remainFmt.secondary : copy.budgetHierarchy.resetNote.slice(0, 26)}
            </span>
          </div>
          <div className="org-metric-card">
            <span className="org-metric-label">{copy.billing.metrics.cacheSaved}</span>
            <span className="org-metric-value">{cacheFmt.primary}</span>
            <span className="org-metric-sub">
              {(billing?.cacheReadTokens ?? 0).toLocaleString()} cached tokens
            </span>
          </div>
          <div className="org-metric-card">
            <span className="org-metric-label">{copy.billing.metrics.bpeIntercepted}</span>
            <span className="org-metric-value">
              {(billing?.bpeClampedTokens ?? 0).toLocaleString()}
            </span>
            <span className="org-metric-sub">tokens</span>
          </div>
          <div className="org-metric-card">
            <span className="org-metric-label">{copy.billing.metrics.activeMembersCount}</span>
            <span className="org-metric-value">{billing?.activeMembersCount ?? 0}</span>
            <span className="org-metric-sub">{monthKey}</span>
          </div>
          <div className="org-metric-card">
            <span className="org-metric-label">{copy.billing.metrics.byokRequestShare}</span>
            <span className="org-metric-value">{billing?.byokRequestSharePct ?? 0}%</span>
            <span className="org-metric-sub">
              {billing?.byokRequestCount ?? 0} BYOK {locale === 'en' ? 'reqs' : '次'}
            </span>
          </div>
        </div>

        {/* Breakdown Tabs */}
        <div className="org-subtabs">
          <button
            type="button"
            className={`org-subtab-btn ${breakdownTab === 'by_member' ? 'active' : ''}`}
            onClick={() => setBreakdownTab('by_member')}
          >
            {copy.billing.tabs.byMember}
          </button>
          {!billing?.scopedToSelf && (
            <button
              type="button"
              className={`org-subtab-btn ${breakdownTab === 'by_project' ? 'active' : ''}`}
              onClick={() => setBreakdownTab('by_project')}
            >
              {copy.billing.tabs.byProject}
            </button>
          )}
          <button
            type="button"
            className={`org-subtab-btn ${breakdownTab === 'by_model' ? 'active' : ''}`}
            onClick={() => setBreakdownTab('by_model')}
          >
            {copy.billing.tabs.byModel}
          </button>
        </div>

        {breakdownTab === 'by_member' && (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{locale === 'en' ? 'Member' : '成员'}</th>
                  <th>{locale === 'en' ? 'Role' : '角色'}</th>
                  <th>{locale === 'en' ? 'Platform Spend' : '平台实扣'}</th>
                  <th>{locale === 'en' ? 'BYOK Ref Spend' : 'BYOK 参考消耗'}</th>
                  <th>{locale === 'en' ? 'Requests' : '调用次数'}</th>
                  <th>{locale === 'en' ? 'Utilization' : '预算进度'}</th>
                </tr>
              </thead>
              <tbody>
                {(billing?.byMember ?? []).map((m) => {
                  const pFmt = formatMicroCnyToCredits(m.spentMicroCny, perCny, unitName, locale);
                  const bFmt = formatMicroCnyToCredits(m.byokSpentMicroCny, perCny, unitName, locale);
                  return (
                    <tr key={m.userId}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{m.displayName}</div>
                        <div className="mono" style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                          @{m.username}
                        </div>
                      </td>
                      <td>
                        <span className={`org-role-pill role-${m.role}`}>
                          {copy.roles[m.role].name}
                        </span>
                      </td>
                      <td className="tabular">{pFmt.primary}</td>
                      <td className="tabular">{bFmt.primary}</td>
                      <td className="tabular">{m.requestCount}</td>
                      <td className="tabular">
                        {m.budgetUtilizationPct !== null ? `${m.budgetUtilizationPct}%` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {breakdownTab === 'by_project' && !billing?.scopedToSelf && (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{locale === 'en' ? 'Project' : '项目'}</th>
                  <th>{locale === 'en' ? 'Platform Spend' : '平台实扣'}</th>
                  <th>{locale === 'en' ? 'BYOK Ref Spend' : 'BYOK 参考消耗'}</th>
                  <th>{locale === 'en' ? 'Requests' : '调用次数'}</th>
                  <th>{locale === 'en' ? 'Utilization' : '预算进度'}</th>
                </tr>
              </thead>
              <tbody>
                {(billing?.byProject ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', color: 'var(--meta)', padding: 20 }}>
                      {locale === 'en' ? 'No projects configured.' : '暂无项目数据'}
                    </td>
                  </tr>
                ) : (
                  (billing?.byProject ?? []).map((p) => {
                    const pFmt = formatMicroCnyToCredits(p.spentMicroCny, perCny, unitName, locale);
                    const bFmt = formatMicroCnyToCredits(p.byokSpentMicroCny, perCny, unitName, locale);
                    return (
                      <tr key={p.projectId}>
                        <td style={{ fontWeight: 600 }}>{p.projectName}</td>
                        <td className="tabular">{pFmt.primary}</td>
                        <td className="tabular">{bFmt.primary}</td>
                        <td className="tabular">{p.requestCount}</td>
                        <td className="tabular">
                          {p.budgetUtilizationPct !== null ? `${p.budgetUtilizationPct}%` : '—'}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {breakdownTab === 'by_model' && (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{locale === 'en' ? 'Model' : '模型'}</th>
                  <th>{locale === 'en' ? 'Channel' : '通道'}</th>
                  <th>{locale === 'en' ? 'Requests' : '调用次数'}</th>
                  <th>{locale === 'en' ? 'Input / Cache / Output' : '输入 / 缓存 / 输出 Token'}</th>
                  <th>{locale === 'en' ? 'Platform Spend' : '平台实扣'}</th>
                </tr>
              </thead>
              <tbody>
                {(billing?.byModel ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', color: 'var(--meta)', padding: 20 }}>
                      {copy.billing.emptySpendTitle}
                    </td>
                  </tr>
                ) : (
                  (billing?.byModel ?? []).map((item, idx) => {
                    const pFmt = formatMicroCnyToCredits(
                      item.platformSpentMicroCny,
                      perCny,
                      unitName,
                      locale,
                    );
                    return (
                      <tr key={`${item.model}-${item.byokChannelId ?? 'platform'}-${idx}`}>
                        <td className="mono" style={{ fontSize: 12.5 }}>{item.model}</td>
                        <td>
                          <span className="org-role-pill">
                            {item.channelType === 'byok'
                              ? `BYOK · ${item.byokChannelName ?? item.byokChannelId}`
                              : locale === 'en'
                                ? 'Platform Pool'
                                : '平台共享池'}
                          </span>
                        </td>
                        <td className="tabular">{item.requestCount}</td>
                        <td className="tabular" style={{ fontSize: 12 }}>
                          {item.inputTokens.toLocaleString()} / {item.cacheReadTokens.toLocaleString()} / {item.outputTokens.toLocaleString()}
                        </td>
                        <td className="tabular">{pFmt.primary}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Export Section */}
      {canExport && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h3 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Download size={16} strokeWidth={1.8} />
                {copy.billing.exportTitle}
              </h3>
              <p className="section-subtitle">{copy.billing.exportDesc}</p>
            </div>
            <span className="org-sanitized-badge">
              <ShieldCheck size={14} strokeWidth={2} />
              {copy.billing.sanitizationBadge}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <a
              className="btn btn-primary btn-sm"
              href={buildOrgBillingExportUrl(orgId, 'csv', monthKey)}
              download
            >
              <FileSpreadsheet size={14} />
              {copy.billing.exportCsv}
            </a>
            <a
              className="btn btn-secondary btn-sm"
              href={buildOrgBillingExportUrl(orgId, 'json', monthKey)}
              download
            >
              <FileJson size={14} />
              {copy.billing.exportJson}
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
