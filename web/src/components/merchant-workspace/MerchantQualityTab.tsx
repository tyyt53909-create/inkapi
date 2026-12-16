import { Radar, RefreshCw, Scale } from 'lucide-react';
import { useState } from 'react';
import type {
  CreditsSettings,
  MerchantComplaintView,
  VerificationProbeView,
} from '../../api';
import { formatTimeShort } from '../../utils/format';
import { CreditsAmount, SegmentedControl } from '../UiPrimitives';
import {
  COMPLAINT_STATUS_META,
  REASON_LABELS,
  VERDICT_META,
  type QualitySubTab,
} from './merchant-workspace-constants';

export function MerchantQualityTab(props: {
  probes: VerificationProbeView[];
  complaints: MerchantComplaintView[];
  qualityLoading: boolean;
  qualityError: string;
  effectiveCredits: CreditsSettings;
  isMobile: boolean;
  onReloadQuality: (silent?: boolean) => Promise<void>;
}) {
  const {
    probes,
    complaints,
    qualityLoading,
    qualityError,
    effectiveCredits,
    isMobile,
  } = props;

  const [qualitySubTab, setQualitySubTab] = useState<QualitySubTab>('probes');
  const [expandedProbeId, setExpandedProbeId] = useState<string | null>(null);

  return (
    <div className="card">
      <div className="ws-filter-bar">
        <SegmentedControl<QualitySubTab>
          value={qualitySubTab}
          onChange={setQualitySubTab}
          options={[
            {
              value: 'probes',
              label: `神秘顾客抽检（${probes.length}）`,
            },
            {
              value: 'complaints',
              label: `客诉与仲裁（${complaints.length}）`,
            },
          ]}
        />

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void props.onReloadQuality(false)}
          disabled={qualityLoading}
        >
          <RefreshCw
            size={13}
            strokeWidth={1.7}
            className={qualityLoading ? 'icon-spin' : ''}
          />
          刷新
        </button>
      </div>

      {qualityError && (
        <div className="inline-error-bar" style={{ marginBottom: 12 }}>
          <span>{qualityError}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void props.onReloadQuality(false)}
          >
            重试
          </button>
        </div>
      )}

      {qualityLoading && probes.length === 0 && complaints.length === 0 ? (
        <div className="skeleton" style={{ height: 140 }} />
      ) : qualityError &&
        probes.length === 0 &&
        complaints.length === 0 ? null : qualitySubTab === 'probes' ? (
        probes.length === 0 ? (
          <div className="empty-state" style={{ padding: '36px 16px' }}>
            <Radar size={28} strokeWidth={1.5} color="var(--meta)" />
            <span>暂无神秘顾客抽检记录</span>
          </div>
        ) : isMobile ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {probes.map((p) => {
              const vm = VERDICT_META[p.verdict] ?? VERDICT_META.pass;
              return (
                <div key={p.id} className="mobile-entity-card tabular">
                  <div className="mobile-entity-top">
                    <div>
                      <strong>{p.channelName || p.channelId}</strong>
                      <div
                        className="mono"
                        style={{
                          fontSize: 12,
                          color: 'var(--muted)',
                          marginTop: 2,
                        }}
                      >
                        {p.targetModel} · {p.suiteMask}
                      </div>
                    </div>
                    <span className={`pill pill-xs ${vm.cls}`}>
                      {vm.label} · {p.score}分
                    </span>
                  </div>
                  <div className="mobile-entity-meta">
                    <span>{formatTimeShort(p.createdAt)}</span>
                    <span>
                      首字 {p.ttftMs !== null ? `${p.ttftMs}ms` : '—'}
                    </span>
                  </div>
                  {p.evidence?.outputPreview && (
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--fg-2)',
                        wordBreak: 'break-word',
                      }}
                    >
                      {p.evidence.outputPreview}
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
                  <th>时间</th>
                  <th>渠道 / 模型</th>
                  <th>套件</th>
                  <th>得分与结论</th>
                  <th>首字 / 吐字</th>
                  <th>摘要</th>
                </tr>
              </thead>
              <tbody>
                {probes.map((p) => {
                  const vm = VERDICT_META[p.verdict] ?? VERDICT_META.pass;
                  const expanded = expandedProbeId === p.id;
                  return (
                    <tr
                      key={p.id}
                      className="clickable-row"
                      onClick={() => setExpandedProbeId(expanded ? null : p.id)}
                    >
                      <td style={{ fontSize: 12.5 }}>
                        {formatTimeShort(p.createdAt)}
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>
                          {p.channelName || p.channelId}
                        </div>
                        <div
                          className="mono"
                          style={{ fontSize: 12, color: 'var(--meta)' }}
                        >
                          {p.targetModel}
                        </div>
                      </td>
                      <td className="mono">{p.suiteMask}</td>
                      <td>
                        <span className={`pill pill-xs ${vm.cls}`}>
                          {vm.label} · {p.score}分
                        </span>
                      </td>
                      <td>
                        {p.ttftMs !== null ? `${p.ttftMs}ms` : '—'}
                        {p.tpotMs !== null ? ` / ${p.tpotMs}ms` : ''}
                      </td>
                      <td
                        style={{
                          maxWidth: 260,
                          fontSize: 12,
                          color: 'var(--muted)',
                          whiteSpace: expanded ? 'normal' : 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {p.evidence?.error ||
                          p.evidence?.outputPreview ||
                          p.evidence?.notes?.join('；') ||
                          '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : complaints.length === 0 ? (
        <div className="empty-state" style={{ padding: '36px 16px' }}>
          <Scale size={28} strokeWidth={1.5} color="var(--meta)" />
          <span>暂无针对本店铺的客诉记录</span>
        </div>
      ) : isMobile ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {complaints.map((c) => {
            const sm =
              COMPLAINT_STATUS_META[c.status] ?? COMPLAINT_STATUS_META.open;
            const snap = c.requestSnapshot;
            return (
              <div key={c.id} className="mobile-entity-card tabular">
                <div className="mobile-entity-top">
                  <div>
                    <div className="flex-inline-wrap" style={{ gap: 6 }}>
                      <code className="mono" style={{ fontWeight: 600 }}>
                        {c.complainantMasked}
                      </code>
                      <span className="pill pill-neutral pill-xs">
                        {REASON_LABELS[c.reasonCode] ?? c.reasonCode}
                      </span>
                    </div>
                    <div
                      className="mono"
                      style={{
                        fontSize: 12,
                        color: 'var(--meta)',
                        marginTop: 2,
                      }}
                    >
                      {snap?.requestModel || '—'} ·{' '}
                      {formatTimeShort(c.createdAt)}
                    </div>
                  </div>
                  <span className={`pill pill-xs ${sm.cls}`}>{sm.label}</span>
                </div>
                {snap && (
                  <div className="mobile-entity-meta">
                    <span>
                      上报 {snap.inputTokens}/{snap.outputTokens}
                    </span>
                    <span>
                      平台实测 {snap.platformInputTokens}/
                      {snap.platformOutputTokens}
                    </span>
                  </div>
                )}
                {c.resolutionNote && (
                  <div style={{ fontSize: 12, color: 'var(--fg-2)' }}>
                    仲裁说明：{c.resolutionNote}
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
                <th>时间 / 脱敏买家</th>
                <th>渠道 / 请求模型</th>
                <th>投诉类型</th>
                <th>双轨 Token 快照（上报 vs 实测）</th>
                <th>仲裁状态</th>
                <th style={{ textAlign: 'right' }}>退赔金额</th>
              </tr>
            </thead>
            <tbody>
              {complaints.map((c) => {
                const sm =
                  COMPLAINT_STATUS_META[c.status] ?? COMPLAINT_STATUS_META.open;
                const snap = c.requestSnapshot;
                const totalPenalty =
                  (c.refundCny ?? 0) + (c.compensationCny ?? 0);
                return (
                  <tr key={c.id}>
                    <td>
                      <div style={{ fontSize: 12.5 }}>
                        {formatTimeShort(c.createdAt)}
                      </div>
                      <div
                        className="mono"
                        style={{ fontSize: 12, color: 'var(--muted)' }}
                      >
                        {c.complainantMasked}
                      </div>
                    </td>
                    <td>
                      <div style={{ fontWeight: 600 }}>
                        {c.channelName || c.channelId}
                      </div>
                      <div
                        className="mono"
                        style={{ fontSize: 12, color: 'var(--meta)' }}
                      >
                        {snap?.requestModel || '—'}
                      </div>
                    </td>
                    <td>{REASON_LABELS[c.reasonCode] ?? c.reasonCode}</td>
                    <td style={{ fontSize: 12 }}>
                      {snap ? (
                        <>
                          <div>
                            上报 {snap.inputTokens} / {snap.outputTokens}
                          </div>
                          <div style={{ color: 'var(--muted)' }}>
                            实测 {snap.platformInputTokens} /{' '}
                            {snap.platformOutputTokens}
                          </div>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>
                      <span className={`pill pill-xs ${sm.cls}`}>
                        {sm.label}
                      </span>
                      {c.resolutionNote && (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--meta)',
                            marginTop: 3,
                          }}
                        >
                          {c.resolutionNote}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {totalPenalty > 0 ? (
                        <CreditsAmount
                          cny={totalPenalty}
                          credits={effectiveCredits}
                        />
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
