import { Check, Copy, Gift, History, Plus, Trash2 } from 'lucide-react';
import type { CreditsSettings, RedeemCodeView } from '../../api';
import { CreditsAmount, ToggleSwitch } from '../../components/UiPrimitives';
import { formatCreditsParts, formatExpiryLabel } from '../../utils/format';

export interface RedeemCodesSectionProps {
  codes: RedeemCodeView[];
  loading: boolean;
  codesError: string;
  isMobile: boolean;
  credits?: CreditsSettings;
  effectiveCredits: CreditsSettings;
  unitName: string;
  togglingCodeId: string | null;
  generatedCodesBatch: string[];
  copiedCodeKey: string | null;
  onDismissBatch: () => void;
  onCopyCodeText: (text: string, id: string, label: string) => void;
  onRetry: () => void;
  onOpenCreateCodeModal: () => void;
  onOpenCodeUsages: (code: RedeemCodeView) => void;
  onToggleCodeEnabled: (code: RedeemCodeView, enabled: boolean) => void;
  onDeleteCode: (code: RedeemCodeView) => void;
}

export function RedeemCodesSection(props: RedeemCodesSectionProps) {
  const {
    codes,
    loading,
    codesError,
    isMobile,
    credits,
    effectiveCredits,
    unitName,
    togglingCodeId,
    generatedCodesBatch,
    copiedCodeKey,
  } = props;

  return (
    <>
      {generatedCodesBatch.length > 0 && (
        <div className="minted-key-banner" style={{ marginBottom: 14 }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              刚生成的卡密（共 {generatedCodesBatch.length} 张）
            </div>
            <div
              className="mono"
              style={{
                fontSize: 12,
                marginTop: 4,
                wordBreak: 'break-all',
              }}
            >
              {generatedCodesBatch.join('  ·  ')}
            </div>
          </div>
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() =>
                props.onCopyCodeText(
                  generatedCodesBatch.join('\n'),
                  'batch-codes',
                  '全部卡密已复制',
                )
              }
            >
              {copiedCodeKey === 'batch-codes' ? (
                <Check size={13} strokeWidth={2} />
              ) : (
                <Copy size={13} strokeWidth={1.7} />
              )}
              一键复制全部
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={props.onDismissBatch}
            >
              收起
            </button>
          </div>
        </div>
      )}

      {loading && codes.length === 0 && !codesError ? (
        <div className="skeleton" style={{ height: 160 }} />
      ) : codesError ? (
        <div className="empty-state">
          <Gift size={30} strokeWidth={1.5} color="var(--meta)" />
          <span>{codesError}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={props.onRetry}
          >
            重试
          </button>
        </div>
      ) : codes.length === 0 ? (
        <div className="empty-state">
          <Gift size={30} strokeWidth={1.5} color="var(--meta)" />
          <span>还没有生成过注册邀请码或{unitName}兑换码</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={props.onOpenCreateCodeModal}
          >
            <Plus size={14} strokeWidth={2} />
            生成第一批卡密
          </button>
        </div>
      ) : !isMobile ? (
        <div className="table-wrap">
          <table className="data-table tabular">
            <thead>
              <tr>
                <th>卡密 / 备注</th>
                <th>用途类型</th>
                <th>面额 / 赠金</th>
                <th>核销进度</th>
                <th>有效期</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {codes.map((c) => {
                const expiryLabel = formatExpiryLabel(c.expiresAt);
                const exhausted = c.usedCount >= c.maxUses;
                return (
                  <tr
                    key={c.id}
                    className={
                      c.enabled && !exhausted && expiryLabel !== '已过期'
                        ? ''
                        : 'row-disabled'
                    }
                  >
                    <td>
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <code className="mono" style={{ fontWeight: 600 }}>
                          {c.code}
                        </code>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          style={{ width: 26, height: 26 }}
                          onClick={() =>
                            props.onCopyCodeText(
                              c.code,
                              c.id,
                              `已复制 ${c.code}`,
                            )
                          }
                          title="复制卡密"
                          aria-label={`复制 ${c.code}`}
                        >
                          {copiedCodeKey === c.id ? (
                            <Check size={13} strokeWidth={2} />
                          ) : (
                            <Copy size={13} strokeWidth={1.7} />
                          )}
                        </button>
                      </div>
                      {c.note && (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--meta)',
                            marginTop: 2,
                          }}
                        >
                          {c.note}
                        </div>
                      )}
                    </td>
                    <td>
                      <span
                        className={`pill pill-xs ${
                          c.kind === 'invite' ? 'pill-accent' : 'pill-success'
                        }`}
                      >
                        {c.kind === 'invite'
                          ? '注册邀请码'
                          : `${unitName}兑换码`}
                      </span>
                    </td>
                    <td>
                      {c.creditCny > 0 ? (
                        <CreditsAmount cny={c.creditCny} credits={credits} />
                      ) : (
                        <span style={{ color: 'var(--meta)' }}>无初始赠金</span>
                      )}
                    </td>
                    <td>
                      <span
                        style={{
                          fontWeight: 600,
                          color: exhausted ? 'var(--meta)' : 'var(--fg)',
                        }}
                      >
                        {c.usedCount} / {c.maxUses}
                      </span>
                    </td>
                    <td
                      style={{
                        fontSize: 12.5,
                        color: expiryLabel ? 'var(--fg-2)' : 'var(--meta)',
                      }}
                    >
                      {expiryLabel || '永不过期'}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onOpenCodeUsages(c)}
                          title="查看核销明细"
                          aria-label={`查看 ${c.code} 核销明细`}
                        >
                          <History size={15} strokeWidth={1.65} />
                        </button>
                        <ToggleSwitch
                          checked={c.enabled}
                          disabled={togglingCodeId === c.id}
                          onChange={(v) => props.onToggleCodeEnabled(c, v)}
                          ariaLabel={`启停卡密 ${c.code}`}
                        />
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onDeleteCode(c)}
                          title="删除卡密"
                          aria-label={`删除 ${c.code}`}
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
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {codes.map((c) => (
            <div key={c.id} className="mobile-entity-card tabular">
              <div className="mobile-entity-top">
                <div>
                  <div className="flex-inline-wrap" style={{ gap: 6 }}>
                    <code className="mono" style={{ fontWeight: 600 }}>
                      {c.code}
                    </code>
                    <span
                      className={`pill pill-xs ${
                        c.kind === 'invite' ? 'pill-accent' : 'pill-success'
                      }`}
                    >
                      {c.kind === 'invite' ? '邀请码' : '兑换码'}
                    </span>
                  </div>
                  {c.note && (
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--meta)',
                        marginTop: 2,
                      }}
                    >
                      {c.note}
                    </div>
                  )}
                </div>
                <ToggleSwitch
                  checked={c.enabled}
                  disabled={togglingCodeId === c.id}
                  onChange={(v) => props.onToggleCodeEnabled(c, v)}
                  ariaLabel={`启停 ${c.code}`}
                />
              </div>
              <div className="mobile-entity-meta">
                <span>
                  面额{' '}
                  {c.creditCny > 0
                    ? formatCreditsParts(c.creditCny, effectiveCredits).primary
                    : '无赠金'}
                </span>
                <span>
                  已用 {c.usedCount}/{c.maxUses}
                </span>
                <span>{formatExpiryLabel(c.expiresAt)}</span>
              </div>
              <div className="mobile-entity-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    props.onCopyCodeText(c.code, c.id, `已复制 ${c.code}`)
                  }
                >
                  <Copy size={13} strokeWidth={1.7} />
                  复制
                </button>
                <div className="mobile-entity-btn-group">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => props.onOpenCodeUsages(c)}
                  >
                    明细
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ color: 'var(--danger)' }}
                    onClick={() => props.onDeleteCode(c)}
                  >
                    删除
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
