import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Copy,
  ExternalLink,
  Lock,
  ReceiptText,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { CreditsSettings, DesensitizedUserLogView } from '../../api';
import {
  BILLING_SAVINGS_COPY,
  matchErrorGuideFromSummary,
} from '../../content/phase1-ux-presets';
import {
  formatCreditsParts,
  formatTimeShort,
  formatTokens,
} from '../../utils/format';
import { renderSourceBadge, type WorkspaceTab } from './user-workspace-helpers';

export function LogBillingDetailDrawer(props: {
  log: DesensitizedUserLogView | null;
  effectiveCredits: CreditsSettings;
  alreadyReported: boolean;
  onClose: () => void;
  onOpenReportModal?: (log: DesensitizedUserLogView) => void;
  onNavigateTab?: (tab: WorkspaceTab) => void;
  onToast?: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { log, effectiveCredits, alreadyReported, onClose } = props;
  const [copiedId, setCopiedId] = useState(false);

  useEffect(() => {
    if (!log) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [log, onClose]);

  const resolvedErrorGuide = useMemo(() => {
    if (!log) return null;
    const isErr =
      log.statusCode >= 400 ||
      (log.outcome !== 'success' && log.outcome !== 'failover_success') ||
      Boolean(log.errorSummary);
    if (!isErr && !log.errorGuide) return null;
    if (log.errorGuide) {
      return {
        ...log.errorGuide,
        matchedMapping: matchErrorGuideFromSummary(
          log.errorSummary,
          log.statusCode,
        )?.matchedMapping,
      };
    }
    return matchErrorGuideFromSummary(log.errorSummary, log.statusCode);
  }, [log]);

  if (!log) return null;

  const isOk =
    log.outcome === 'success' || log.outcome === 'failover_success';
  const copyCopy = BILLING_SAVINGS_COPY.logDetailDrawer;
  const costParts = formatCreditsParts(log.costCny, effectiveCredits);
  const canReport =
    log.costCny > 0 && Date.now() - log.createdAt <= 7 * 86_400_000;
  const isBpeClamped =
    log.usageAuditStatus === 'clamped_drift' ||
    log.usageAuditStatus === 'inflation_flagged';
  const outSpeed =
    log.outputTokens > 0 && log.durationMs > 0
      ? (log.outputTokens / (log.durationMs / 1000)).toFixed(1)
      : null;

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(log.id);
      setCopiedId(true);
      props.onToast?.('请求 ID 已复制', 'success');
      window.setTimeout(() => setCopiedId(false), 1500);
    } catch {
      props.onToast?.('复制失败', 'error');
    }
  };

  return (
    <div
      className="p1-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={copyCopy.drawerTitle}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="p1-drawer-panel">
        <div className="p1-drawer-header">
          <div className="flex-inline-wrap" style={{ gap: 10, alignItems: 'flex-start' }}>
            <ReceiptText
              size={18}
              strokeWidth={1.8}
              color="var(--accent)"
              style={{ marginTop: 2, flexShrink: 0 }}
            />
            <div style={{ minWidth: 0 }}>
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <h2 className="p1-drawer-title">{copyCopy.drawerTitle}</h2>
                <span
                  className={`pill pill-xs ${isOk ? 'pill-success' : 'pill-danger'}`}
                >
                  HTTP {log.statusCode}
                </span>
              </div>
              <p className="p1-drawer-subtitle mono" style={{ wordBreak: 'break-all' }}>
                {log.id}
              </p>
            </div>
          </div>

          <div className="flex-inline-wrap" style={{ gap: 4 }}>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => void handleCopyId()}
              title="复制请求 ID"
              aria-label="复制请求 ID"
            >
              {copiedId ? (
                <Check size={15} strokeWidth={2} />
              ) : (
                <Copy size={15} strokeWidth={1.7} />
              )}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={onClose}
              aria-label="关闭账单详情抽屉"
            >
              <X size={18} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        <div className="p1-drawer-body">
          {resolvedErrorGuide && (
            <div className="p1-error-guide-box">
              <div className="p1-error-guide-title">
                <AlertTriangle size={15} strokeWidth={2} />
                <span>{resolvedErrorGuide.title}</span>
              </div>
              <div className="p1-error-guide-body">
                {resolvedErrorGuide.explanation}
              </div>

              {resolvedErrorGuide.actions.length > 0 && (
                <ul
                  style={{
                    margin: '2px 0 0',
                    paddingLeft: 18,
                    fontSize: 12.5,
                    color: 'var(--fg-2)',
                    lineHeight: 1.6,
                  }}
                >
                  {resolvedErrorGuide.actions.map((act, idx) => (
                    <li key={`eg_act_${idx}`}>{act}</li>
                  ))}
                </ul>
              )}

              {resolvedErrorGuide.matchedMapping?.nextActions &&
                resolvedErrorGuide.matchedMapping.nextActions.length > 0 && (
                  <div className="flex-inline-wrap" style={{ gap: 6, marginTop: 4 }}>
                    {resolvedErrorGuide.matchedMapping.nextActions.map(
                      (act, idx) => {
                        if (
                          act.actionType === 'navigate_tab' &&
                          act.targetTab &&
                          props.onNavigateTab
                        ) {
                          return (
                            <button
                              key={`eg_btn_${idx}`}
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => {
                                props.onNavigateTab!(act.targetTab!);
                                onClose();
                              }}
                            >
                              <ArrowUpRight size={12} strokeWidth={1.9} />
                              {act.label}
                            </button>
                          );
                        }
                        if (act.actionType === 'open_path' && act.targetPath) {
                          return (
                            <a
                              key={`eg_lnk_${idx}`}
                              href={act.targetPath}
                              target="_blank"
                              rel="noreferrer"
                              className="btn btn-secondary btn-sm"
                            >
                              <ExternalLink size={12} strokeWidth={1.8} />
                              {act.label}
                            </a>
                          );
                        }
                        return null;
                      },
                    )}
                  </div>
                )}

              {log.errorSummary && (
                <div
                  className="mono"
                  style={{
                    fontSize: 11.5,
                    color: 'var(--muted)',
                    paddingTop: 6,
                    borderTop: '1px dashed var(--border)',
                    wordBreak: 'break-word',
                  }}
                >
                  原始摘要：{log.errorSummary}
                </div>
              )}
            </div>
          )}

          <div className="p1-receipt-sheet">
            <div className="p1-receipt-row">
              <span className="p1-receipt-label">请求时间</span>
              <span className="p1-receipt-value">
                {formatTimeShort(log.createdAt)}
              </span>
            </div>
            <div className="p1-receipt-row">
              <span className="p1-receipt-label">调用子 Key</span>
              <span className="p1-receipt-value">
                {log.apiKeyName || '已删除 Key'}
              </span>
            </div>
            <div className="p1-receipt-row">
              <span className="p1-receipt-label">请求模型</span>
              <span className="p1-receipt-value mono">
                {log.requestModel || '—'}
              </span>
            </div>
            {log.resolvedModel && log.resolvedModel !== log.requestModel && (
              <div className="p1-receipt-row">
                <span className="p1-receipt-label">
                  {copyCopy.resolvedModelLabel}
                </span>
                <span className="p1-receipt-value mono">
                  {log.resolvedModel}
                </span>
              </div>
            )}
            <div className="p1-receipt-row">
              <span className="p1-receipt-label">算力来源 / 协议</span>
              <span className="p1-receipt-value flex-inline-wrap" style={{ justifyContent: 'flex-end', gap: 6 }}>
                {renderSourceBadge(log.sourceType)}
                <span className="pill pill-neutral pill-xs mono">
                  {log.clientProtocol || 'openai'}
                </span>
                {log.stream && (
                  <span className="pill pill-neutral pill-xs">SSE 流式</span>
                )}
              </span>
            </div>
            <div className="p1-receipt-row">
              <span className="p1-receipt-label">路由特征</span>
              <span className="p1-receipt-value flex-inline-wrap" style={{ justifyContent: 'flex-end', gap: 6 }}>
                {log.stickyHit && (
                  <span className="pill pill-success pill-xs">缓存粘性命中</span>
                )}
                {log.attempts > 1 && (
                  <span className="pill pill-warn pill-xs">
                    切源重试 {log.attempts} 次
                  </span>
                )}
                {log.offPeakApplied && (
                  <span className="pill pill-warn pill-xs">
                    {copyCopy.offPeakTag}
                  </span>
                )}
                {typeof log.priceMultiplier === 'number' &&
                  log.priceMultiplier !== 1 && (
                    <span className="pill pill-neutral pill-xs tabular">
                      {copyCopy.multiplierLabel} ×{log.priceMultiplier}
                    </span>
                  )}
                {!log.stickyHit &&
                  log.attempts <= 1 &&
                  !log.offPeakApplied &&
                  (!log.priceMultiplier || log.priceMultiplier === 1) && (
                    <span>直达路由 · ×1.0</span>
                  )}
              </span>
            </div>
          </div>

          <div className="p1-receipt-sheet">
            <div
              className="flex-inline-wrap"
              style={{ justifyContent: 'space-between', marginBottom: 2 }}
            >
              <strong style={{ fontSize: 13 }}>Token 与复式计费明细</strong>
              {isBpeClamped && (
                <span className="pill pill-success pill-xs">
                  <ShieldCheck size={11} strokeWidth={2} />
                  {copyCopy.bpeClampedTag}
                </span>
              )}
            </div>

            <div className="p1-receipt-row">
              <span className="p1-receipt-label">{copyCopy.inputCostLabel}</span>
              <span className="p1-receipt-value">
                {formatTokens(log.inputTokens)} Tokens
                {typeof log.platformInputTokens === 'number' &&
                  log.platformInputTokens > 0 &&
                  log.platformInputTokens !== log.inputTokens && (
                    <span
                      style={{
                        color: 'var(--meta)',
                        fontSize: 11.5,
                        marginLeft: 6,
                      }}
                    >
                      （平台实测 {formatTokens(log.platformInputTokens)}）
                    </span>
                  )}
              </span>
            </div>

            <div className="p1-receipt-row">
              <span className="p1-receipt-label">
                {copyCopy.cacheReadCostLabel}
              </span>
              <span
                className="p1-receipt-value"
                style={{
                  color:
                    log.cacheReadTokens > 0 ? 'var(--success)' : 'var(--muted)',
                }}
              >
                {formatTokens(log.cacheReadTokens)} Tokens
              </span>
            </div>

            <div className="p1-receipt-row">
              <span className="p1-receipt-label">
                {copyCopy.cacheWriteCostLabel}
              </span>
              <span className="p1-receipt-value">
                {formatTokens(log.cacheWriteTokens)} Tokens
              </span>
            </div>

            <div className="p1-receipt-row">
              <span className="p1-receipt-label">{copyCopy.outputCostLabel}</span>
              <span className="p1-receipt-value">
                {formatTokens(log.outputTokens)} Tokens
                {typeof log.platformOutputTokens === 'number' &&
                  log.platformOutputTokens > 0 &&
                  log.platformOutputTokens !== log.outputTokens && (
                    <span
                      style={{
                        color: 'var(--meta)',
                        fontSize: 11.5,
                        marginLeft: 6,
                      }}
                    >
                      （平台实测 {formatTokens(log.platformOutputTokens)}）
                    </span>
                  )}
              </span>
            </div>

            <hr className="p1-receipt-divider" />

            <div className="p1-receipt-row">
              <span className="p1-receipt-label">首字延迟 (TTFT) / 总耗时</span>
              <span className="p1-receipt-value">
                {log.ttftMs !== null ? `${log.ttftMs} ms` : '—'} /{' '}
                {(log.durationMs / 1000).toFixed(2)}s
                {outSpeed ? ` · ${outSpeed} tok/s` : ''}
              </span>
            </div>

            <hr className="p1-receipt-divider" />

            <div className="p1-receipt-total">
              <span>实扣{effectiveCredits.unitName || '积分'}</span>
              <div style={{ textAlign: 'right' }}>
                <div>{costParts.primary}</div>
                <div
                  style={{
                    fontSize: 11.5,
                    fontWeight: 400,
                    color: 'var(--muted)',
                  }}
                >
                  折合参考价 {costParts.secondary}
                </div>
              </div>
            </div>
          </div>

          <div
            className="flex-inline-wrap"
            style={{
              gap: 8,
              alignItems: 'flex-start',
              fontSize: 12,
              color: 'var(--muted)',
              padding: '4px 2px',
              lineHeight: 1.55,
            }}
          >
            <Lock
              size={13}
              strokeWidth={1.8}
              style={{ marginTop: 2, flexShrink: 0 }}
            />
            <span>{copyCopy.zeroRawContentNote}</span>
          </div>
        </div>

        <div className="p1-drawer-footer">
          {alreadyReported ? (
            <span className="pill pill-warn pill-xs">该笔请求已提交举报</span>
          ) : canReport && props.onOpenReportModal ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                onClose();
                props.onOpenReportModal?.(log);
              }}
            >
              <AlertTriangle size={13} strokeWidth={1.8} />
              举报异常 / 申请仲裁
            </button>
          ) : (
            <span style={{ fontSize: 12, color: 'var(--meta)' }}>
              {isOk ? '计费分录已归档' : '失败请求不扣费'}
            </span>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onClose}
          >
            完成
          </button>
        </div>
      </aside>
    </div>
  );
}
