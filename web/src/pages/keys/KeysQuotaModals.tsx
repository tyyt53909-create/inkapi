import { Check, Copy, History, RefreshCw } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  api,
  type AdjustUsagePayload,
  type ApiKeyView,
  type MemberView,
  type QuotaAdjustmentRecord,
} from '../../api';
import {
  ConfirmDialog,
  Modal,
  SegmentedControl,
  ToggleSwitch,
} from '../../components/UiPrimitives';
import { formatCny, formatTimeShort } from '../../utils/format';
import {
  ADJUST_QUICK_LIMITS,
  ADJUSTMENT_ACTION_META,
  formatAdjustmentTransition,
  getAdjustmentDeltaItems,
  LEDGER_FILTER_OPTIONS,
  type AdjustTarget,
  type LedgerFilter,
} from './keys-helpers';

export function KeysQuotaModals(props: {
  adjustTarget: AdjustTarget | null;
  onUpdateAdjustTarget: (
    updater: (curr: AdjustTarget | null) => AdjustTarget | null,
  ) => void;
  onCloseAdjust: () => void;
  ledgerModalOpen: boolean;
  onCloseLedger: () => void;
  revealedKey: string | null;
  onCloseRevealedKey: () => void;
  rotatingKey: ApiKeyView | null;
  onCloseRotatingKey: () => void;
  onRotatedPlaintextKey: (plaintextKey: string) => void;
  deletingKey: ApiKeyView | null;
  onCloseDeletingKey: () => void;
  deletingMember: MemberView | null;
  onCloseDeletingMember: () => void;
  onReload: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const {
    adjustTarget,
    onUpdateAdjustTarget,
    ledgerModalOpen,
    revealedKey,
    rotatingKey,
    deletingKey,
    deletingMember,
  } = props;

  // Adjust usage modal state
  const [adjAddLimit, setAdjAddLimit] = useState('');
  const [adjAddUsed, setAdjAddUsed] = useState('');
  const [adjResetUsed, setAdjResetUsed] = useState(false);
  const [adjNote, setAdjNote] = useState('');
  const [savingAdjust, setSavingAdjust] = useState(false);
  const [adjHistory, setAdjHistory] = useState<QuotaAdjustmentRecord[]>([]);
  const [adjHistoryLoading, setAdjHistoryLoading] = useState(false);
  const [adjHistoryError, setAdjHistoryError] = useState('');
  const adjHistoryReqIdRef = useRef(0);
  const adjustTargetRef = useRef<AdjustTarget | null>(null);
  adjustTargetRef.current = adjustTarget;

  // Global quota adjustments ledger modal state
  const [ledgerFilter, setLedgerFilter] = useState<LedgerFilter>('all');
  const [ledgerItems, setLedgerItems] = useState<QuotaAdjustmentRecord[]>([]);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState('');
  const ledgerReqIdRef = useRef(0);

  // Copy & delete busy state
  const [copiedReveal, setCopiedReveal] = useState(false);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [rotatingBusy, setRotatingBusy] = useState(false);

  const loadTargetAdjustments = useCallback(
    async (kind: 'key' | 'member', id: string) => {
      const reqId = ++adjHistoryReqIdRef.current;
      setAdjHistoryLoading(true);
      setAdjHistoryError('');
      try {
        const res =
          kind === 'key'
            ? await api.listApiKeyAdjustments(id, 10)
            : await api.listMemberAdjustments(id, 10);
        if (adjHistoryReqIdRef.current !== reqId) return;
        setAdjHistory(res.adjustments ?? []);
      } catch (err) {
        if (adjHistoryReqIdRef.current !== reqId) return;
        setAdjHistoryError(err instanceof Error ? err.message : '加载流水失败');
      } finally {
        if (adjHistoryReqIdRef.current === reqId) {
          setAdjHistoryLoading(false);
        }
      }
    },
    [],
  );

  const adjustTargetKind = adjustTarget?.kind ?? null;
  const adjustTargetId = adjustTarget?.id ?? null;

  useEffect(() => {
    if (!adjustTargetKind || !adjustTargetId) {
      adjHistoryReqIdRef.current += 1;
      setAdjHistory([]);
      setAdjHistoryError('');
      setAdjHistoryLoading(false);
      return;
    }
    setAdjAddLimit('');
    setAdjAddUsed('');
    setAdjResetUsed(false);
    setAdjNote('');
    setAdjHistory([]);
    setAdjHistoryError('');
    void loadTargetAdjustments(adjustTargetKind, adjustTargetId);
    return () => {
      adjHistoryReqIdRef.current += 1;
    };
  }, [adjustTargetKind, adjustTargetId, loadTargetAdjustments]);

  const loadGlobalLedger = useCallback(async (filter: LedgerFilter) => {
    const reqId = ++ledgerReqIdRef.current;
    setLedgerLoading(true);
    setLedgerError('');
    try {
      const res = await api.listQuotaAdjustments({
        targetType: filter === 'all' ? undefined : filter,
        limit: 50,
      });
      if (ledgerReqIdRef.current !== reqId) return;
      setLedgerItems(res.adjustments ?? []);
    } catch (err) {
      if (ledgerReqIdRef.current !== reqId) return;
      setLedgerError(err instanceof Error ? err.message : '加载账本失败');
    } finally {
      if (ledgerReqIdRef.current === reqId) {
        setLedgerLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!ledgerModalOpen) {
      ledgerReqIdRef.current += 1;
      setLedgerLoading(false);
      return;
    }
    void loadGlobalLedger(ledgerFilter);
    return () => {
      ledgerReqIdRef.current += 1;
    };
  }, [ledgerModalOpen, ledgerFilter, loadGlobalLedger]);

  const handleSaveAdjust = async (e: FormEvent) => {
    e.preventDefault();
    if (!adjustTarget) return;
    const submittingTarget = adjustTarget;

    const payload: AdjustUsagePayload = {};

    if (adjAddLimit.trim()) {
      const val = Number(adjAddLimit.trim());
      if (!Number.isFinite(val) || val === 0) {
        props.onToast('请输入非零的额度调整金额', 'error');
        return;
      }
      const rounded = Math.round(val * 100) / 100;
      if (rounded === 0) {
        props.onToast('金额过小（最小精度 ¥0.01）', 'error');
        return;
      }
      if (Math.abs(rounded) > 10_000_000) {
        props.onToast('额度调整金额超出允许范围（±10,000,000）', 'error');
        return;
      }
      payload.addTotalLimitCny = rounded;
    }

    if (adjResetUsed) {
      payload.resetUsed = true;
    } else if (adjAddUsed.trim()) {
      const val = Number(adjAddUsed.trim());
      if (!Number.isFinite(val) || val === 0) {
        props.onToast('请输入非零的已用调整金额', 'error');
        return;
      }
      const rounded = Math.round(val * 100) / 100;
      if (rounded === 0) {
        props.onToast('金额过小（最小精度 ¥0.01）', 'error');
        return;
      }
      if (Math.abs(rounded) > 10_000_000) {
        props.onToast('已用调整金额超出允许范围（±10,000,000）', 'error');
        return;
      }
      payload.addUsedCostCny = rounded;
    }

    if (
      payload.addTotalLimitCny === undefined &&
      payload.addUsedCostCny === undefined &&
      !payload.resetUsed
    ) {
      props.onToast('请至少填写一项额度调整或勾选清零已用', 'error');
      return;
    }

    const trimmedNote = adjNote.trim();
    if (trimmedNote) {
      payload.note = trimmedNote.slice(0, 200);
    }

    setSavingAdjust(true);
    try {
      let createdAdjustment: QuotaAdjustmentRecord | null = null;
      if (submittingTarget.kind === 'key') {
        const res = await api.adjustApiKeyUsage(submittingTarget.id, payload);
        createdAdjustment = res.adjustment ?? null;
        if (res.key) {
          onUpdateAdjustTarget((curr) =>
            curr && curr.kind === 'key' && curr.id === res.key.id
              ? {
                  ...curr,
                  usedCostCny: res.key.usedCostCny,
                  totalCostLimitCny: res.key.totalCostLimitCny,
                }
              : curr,
          );
        }
      } else {
        const res = await api.adjustMemberUsage(submittingTarget.id, payload);
        createdAdjustment = res.adjustment ?? null;
        if (res.member) {
          onUpdateAdjustTarget((curr) =>
            curr && curr.kind === 'member' && curr.id === res.member.id
              ? {
                  ...curr,
                  usedCostCny: res.member.usedCostCny,
                  totalCostLimitCny: res.member.totalCostLimitCny,
                }
              : curr,
          );
        }
      }

      const currTarget = adjustTargetRef.current;
      const isSameTarget = Boolean(
        currTarget &&
          currTarget.kind === submittingTarget.kind &&
          currTarget.id === submittingTarget.id,
      );
      if (isSameTarget) {
        if (createdAdjustment) {
          setAdjHistoryError('');
          setAdjHistory((prev) =>
            [
              createdAdjustment!,
              ...prev.filter((item) => item.id !== createdAdjustment!.id),
            ].slice(0, 10),
          );
        } else {
          void loadTargetAdjustments(
            submittingTarget.kind,
            submittingTarget.id,
          );
        }
        setAdjAddLimit('');
        setAdjAddUsed('');
        setAdjResetUsed(false);
        setAdjNote('');
      }

      props.onToast(`已更新「${submittingTarget.name}」额度`, 'success');
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '调额失败', 'error');
    } finally {
      setSavingAdjust(false);
    }
  };

  const copyRevealText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedReveal(true);
      props.onToast('Key 已复制', 'success');
      setTimeout(() => setCopiedReveal(false), 1800);
    } catch {
      props.onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleDeleteKey = async () => {
    if (!deletingKey) return;
    setDeletingBusy(true);
    try {
      await api.deleteKey(deletingKey.id);
      props.onToast(`已吊销 ${deletingKey.name}`, 'info');
      props.onCloseDeletingKey();
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '删除失败', 'error');
    } finally {
      setDeletingBusy(false);
    }
  };

  const handleRotateKey = async () => {
    if (!rotatingKey) return;
    setRotatingBusy(true);
    try {
      const res = await api.rotateKey(rotatingKey.id);
      props.onCloseRotatingKey();
      props.onRotatedPlaintextKey(res.plaintextKey);
      props.onToast(`已重置「${res.key.name}」密钥`, 'success');
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '重置密钥失败', 'error');
    } finally {
      setRotatingBusy(false);
    }
  };

  const handleDeleteMember = async () => {
    if (!deletingMember) return;
    setDeletingBusy(true);
    try {
      await api.deleteMember(deletingMember.id);
      props.onToast(`已删除成员 ${deletingMember.name}`, 'info');
      props.onCloseDeletingMember();
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '删除失败', 'error');
    } finally {
      setDeletingBusy(false);
    }
  };

  return (
    <>
      {/* Lightweight Adjust Quota / Reset Modal */}
      <Modal
        open={Boolean(adjustTarget)}
        title={`调额 / 重置 · ${adjustTarget?.name ?? ''}`}
        onClose={props.onCloseAdjust}
        size="md"
      >
        {adjustTarget && (
          <>
            <form onSubmit={handleSaveAdjust}>
              <div
                className="preview-box tabular"
                style={{ marginTop: 0, marginBottom: 16 }}
              >
                当前累计已用 <strong>{formatCny(adjustTarget.usedCostCny)}</strong>
                {' · '}总额度上限{' '}
                <strong>
                  {adjustTarget.totalCostLimitCny !== null
                    ? formatCny(adjustTarget.totalCostLimitCny)
                    : '未设上限'}
                </strong>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div className="form-field">
                  <label className="form-label">
                    追加 / 调整总额度（¥，正数充值、负数扣减）
                  </label>
                  <input
                    className="input tabular"
                    type="number"
                    step="any"
                    value={adjAddLimit}
                    onChange={(e) => setAdjAddLimit(e.target.value)}
                    placeholder="例如：50 或 -20"
                  />
                  <div className="chip-row" style={{ marginTop: 2 }}>
                    {ADJUST_QUICK_LIMITS.map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        className={`chip tabular ${adjAddLimit === String(amt) ? 'selected' : ''}`}
                        style={{ height: 26, fontSize: 11.5 }}
                        onClick={() => setAdjAddLimit(String(amt))}
                      >
                        +¥{amt}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="form-field">
                  <label className="form-label">
                    增减已用费用（¥，正数补扣、负数退回）
                  </label>
                  <input
                    className="input tabular"
                    type="number"
                    step="any"
                    value={adjAddUsed}
                    onChange={(e) => setAdjAddUsed(e.target.value)}
                    placeholder="例如：-5"
                    disabled={adjResetUsed}
                  />
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    paddingTop: 2,
                  }}
                >
                  <span
                    className="form-label"
                    style={{ margin: 0, color: 'var(--fg)' }}
                  >
                    一键清零已用费用与计数
                  </span>
                  <ToggleSwitch
                    checked={adjResetUsed}
                    onChange={(val) => {
                      setAdjResetUsed(val);
                      if (val) setAdjAddUsed('');
                    }}
                    ariaLabel="一键清零已用"
                  />
                </div>

                <div className="form-field">
                  <label className="form-label">
                    变动备注（可选，最多 200 字）
                  </label>
                  <input
                    className="input"
                    value={adjNote}
                    maxLength={200}
                    onChange={(e) => setAdjNote(e.target.value)}
                    placeholder="例如：微信转账充值 ¥50 / 月度清零"
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={props.onCloseAdjust}
                >
                  关闭
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={savingAdjust}
                >
                  {savingAdjust && <span className="spinner" />}
                  应用调整
                </button>
              </div>
            </form>

            <div className="section-divider">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  marginBottom: 10,
                }}
              >
                <span
                  className="form-label"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    margin: 0,
                  }}
                >
                  <History size={13} strokeWidth={1.8} />
                  近期调额流水
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    void loadTargetAdjustments(
                      adjustTarget.kind,
                      adjustTarget.id,
                    )
                  }
                  disabled={adjHistoryLoading}
                >
                  <RefreshCw size={12} strokeWidth={1.8} />
                  刷新
                </button>
              </div>

              {adjHistoryLoading && adjHistory.length === 0 ? (
                <div className="skeleton" style={{ height: 84 }} />
              ) : adjHistoryError ? (
                <div className="empty-state" style={{ padding: '20px 12px' }}>
                  <span style={{ color: 'var(--danger)', fontSize: 12.5 }}>
                    {adjHistoryError}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      void loadTargetAdjustments(
                        adjustTarget.kind,
                        adjustTarget.id,
                      )
                    }
                  >
                    重试
                  </button>
                </div>
              ) : adjHistory.length === 0 ? (
                <div
                  style={{
                    padding: '18px 12px',
                    textAlign: 'center',
                    fontSize: 12.5,
                    color: 'var(--meta)',
                    border: '1px solid var(--border-soft)',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--surface-subtle)',
                  }}
                >
                  暂无调额流水
                </div>
              ) : (
                <div className="adj-history-list tabular">
                  {adjHistory.map((item) => {
                    const meta = ADJUSTMENT_ACTION_META[item.action] ?? {
                      label: item.action,
                      pillClass: 'pill-neutral',
                    };
                    const deltas = getAdjustmentDeltaItems(item);
                    const transition = formatAdjustmentTransition(item);
                    return (
                      <div key={item.id} className="adj-history-item">
                        <div className="adj-history-top">
                          <div className="flex-inline-wrap" style={{ gap: 6 }}>
                            <span className={`pill pill-xs ${meta.pillClass}`}>
                              {meta.label}
                            </span>
                            {deltas.map((d, idx) => (
                              <span
                                key={idx}
                                className={`adj-history-delta ${d.tone}`}
                              >
                                {d.text}
                              </span>
                            ))}
                          </div>
                          <span className="adj-history-time">
                            {formatTimeShort(item.createdAt)}
                          </span>
                        </div>
                        {transition && (
                          <div className="adj-history-sub">{transition}</div>
                        )}
                        {item.note && (
                          <div className="adj-history-note">{item.note}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </Modal>

      {/* Global Quota Adjustments Ledger Modal */}
      <Modal
        open={ledgerModalOpen}
        title="调额流水账本"
        onClose={props.onCloseLedger}
        size="lg"
      >
        <div className="adj-ledger-toolbar">
          <SegmentedControl
            options={LEDGER_FILTER_OPTIONS}
            value={ledgerFilter}
            onChange={setLedgerFilter}
          />
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <span className="stat-meta tabular" style={{ margin: 0 }}>
              共 {ledgerItems.length} 条
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadGlobalLedger(ledgerFilter)}
              disabled={ledgerLoading}
            >
              <RefreshCw size={12} strokeWidth={1.8} />
              刷新
            </button>
          </div>
        </div>

        {ledgerLoading && ledgerItems.length === 0 ? (
          <div className="skeleton" style={{ height: 180 }} />
        ) : ledgerError ? (
          <div className="empty-state" style={{ padding: '32px 16px' }}>
            <span style={{ color: 'var(--danger)' }}>{ledgerError}</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadGlobalLedger(ledgerFilter)}
            >
              重试加载
            </button>
          </div>
        ) : ledgerItems.length === 0 ? (
          <div className="empty-state" style={{ padding: '40px 16px' }}>
            <History size={28} strokeWidth={1.5} color="var(--meta)" />
            <span>暂无调额流水记录</span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>对象</th>
                  <th>动作</th>
                  <th>变动与前后值</th>
                  <th>备注</th>
                </tr>
              </thead>
              <tbody className="tabular">
                {ledgerItems.map((item) => {
                  const meta = ADJUSTMENT_ACTION_META[item.action] ?? {
                    label: item.action,
                    pillClass: 'pill-neutral',
                  };
                  const deltas = getAdjustmentDeltaItems(item);
                  const transition = formatAdjustmentTransition(item);
                  return (
                    <tr key={item.id}>
                      <td
                        style={{
                          whiteSpace: 'nowrap',
                          fontSize: 12,
                          color: 'var(--muted)',
                        }}
                      >
                        {formatTimeShort(item.createdAt)}
                      </td>
                      <td>
                        <div className="flex-inline-wrap" style={{ gap: 6 }}>
                          <span
                            className={`pill pill-xs ${
                              item.targetType === 'member'
                                ? 'pill-accent'
                                : 'pill-neutral'
                            }`}
                          >
                            {item.targetType === 'member' ? '成员' : '子 Key'}
                          </span>
                          <span style={{ fontWeight: 500 }}>
                            {item.targetName}
                          </span>
                        </div>
                      </td>
                      <td>
                        <span className={`pill pill-xs ${meta.pillClass}`}>
                          {meta.label}
                        </span>
                      </td>
                      <td>
                        <div className="flex-inline-wrap" style={{ gap: 8 }}>
                          {deltas.map((d, idx) => (
                            <span
                              key={idx}
                              className={`adj-history-delta ${d.tone}`}
                            >
                              {d.text}
                            </span>
                          ))}
                        </div>
                        {transition && (
                          <div
                            className="adj-history-sub"
                            style={{ marginTop: 2 }}
                          >
                            {transition}
                          </div>
                        )}
                      </td>
                      <td
                        style={{
                          fontSize: 12.5,
                          color: item.note ? 'var(--fg-2)' : 'var(--meta)',
                          maxWidth: 200,
                          wordBreak: 'break-word',
                        }}
                      >
                        {item.note || '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Modal>

      {/* One-time reveal modal */}
      <Modal
        open={Boolean(revealedKey)}
        title="请立即保存此子 Key"
        onClose={props.onCloseRevealedKey}
        size="sm"
      >
        <p style={{ margin: '0 0 12px', color: 'var(--muted)', fontSize: 13 }}>
          关闭弹窗后将不再显示明文。已自动填入「接入与查额指南」示例中。
        </p>
        <div
          className="code-box"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '12px 14px',
          }}
        >
          <span style={{ wordBreak: 'break-all' }}>{revealedKey}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ flexShrink: 0 }}
            onClick={() => revealedKey && void copyRevealText(revealedKey)}
          >
            {copiedReveal ? (
              <Check size={13} strokeWidth={2} />
            ) : (
              <Copy size={13} strokeWidth={1.7} />
            )}
            复制
          </button>
        </div>
        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-primary"
            onClick={props.onCloseRevealedKey}
          >
            我已保存
          </button>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(rotatingKey)}
        title="重置子 Key 密钥"
        message={`确认重新生成「${rotatingKey?.name ?? ''}」的密钥吗？原密钥将立即失效，原有配额、分组、白名单与模型别名保持不变。`}
        confirmLabel="确认重置"
        danger
        busy={rotatingBusy}
        onConfirm={() => void handleRotateKey()}
        onClose={props.onCloseRotatingKey}
      />

      <ConfirmDialog
        open={Boolean(deletingKey)}
        title="吊销子 Key"
        message={`确认永久吊销「${deletingKey?.name ?? ''}」吗？使用该 Key 的客户端将立即无法调用网关。`}
        confirmLabel="吊销"
        danger
        busy={deletingBusy}
        onConfirm={handleDeleteKey}
        onClose={props.onCloseDeletingKey}
      />

      <ConfirmDialog
        open={Boolean(deletingMember)}
        title="删除成员 / 团队"
        message={`确认删除「${deletingMember?.name ?? ''}」吗？删除后关联子 Key 将解除绑定（子 Key 不会被删除）。`}
        confirmLabel="删除"
        danger
        busy={deletingBusy}
        onConfirm={handleDeleteMember}
        onClose={props.onCloseDeletingMember}
      />
    </>
  );
}
