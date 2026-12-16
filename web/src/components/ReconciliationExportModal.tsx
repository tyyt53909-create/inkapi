import { Download, FileJson, FileSpreadsheet, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatCnySigned, formatCredits, formatTimeShort } from '../utils/format';
import { CreditsAmount, Modal, SegmentedControl } from './UiPrimitives';

type PeriodDays = '7' | '30' | '90';
type PreviewTab = 'group' | 'entries';

interface ReconciliationEntryRow {
  id: string;
  createdAt?: number;
  createdAtIso?: string;
  requestId?: string | null;
  merchantId?: string | null;
  merchantName?: string;
  accountType?: string;
  accountId?: string;
  channelId?: string | null;
  channelName?: string;
  kind?: string;
  hop?: number;
  amountCny?: number;
  creditsAmount?: number;
  holdStatus?: string | null;
  deliverAtIso?: string | null;
  maskedBuyer?: string | null;
  note?: string;
}

interface ReconciliationPayload {
  summary?: Record<string, number | undefined>;
  byDay?: Array<{
    date: string;
    requestCount?: number;
    grossEarningCny?: number;
    complaintReversalCny?: number;
    netEarningCny?: number;
    platformCommissionCny?: number;
  }>;
  byChannel?: Array<{
    channelId: string;
    channelName: string;
    requestCount?: number;
    grossEarningCny?: number;
    complaintReversalCny?: number;
    netEarningCny?: number;
    platformCommissionCny?: number;
  }>;
  byMerchant?: Array<{
    merchantId: string;
    merchantName: string;
    requestCount?: number;
    grossEarningCny?: number;
    complaintReversalCny?: number;
    netEarningCny?: number;
    platformCommissionCny?: number;
    depositSlashedCny?: number;
    depositBalanceCny?: number;
    pendingHoldCny?: number;
    frozenHoldCny?: number;
  }>;
  entries?: ReconciliationEntryRow[];
}

export interface ReconciliationExportModalProps {
  open: boolean;
  portalMode: 'operator' | 'merchant';
  creditRate?: number;
  creditUnitName?: string;
  merchants?: Array<{ id: string; name: string }>;
  initialMerchantId?: string;
  onClose: () => void;
  onToast: (msg: string, tone?: 'ok' | 'err') => void;
}

const PERIOD_OPTIONS: Array<{ value: PeriodDays; label: string }> = [
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '90', label: '近 90 天' },
];

const KIND_LABELS: Record<string, string> = {
  usage_charge: '调用扣费', merchant_earning: '渠道收益', platform_commission: '平台抽成',
  platform_adjust: '平台调账', adjust: '额度调账', pending_settle: '担保释放',
  deposit_lock: '保证金锁定', deposit_unlock: '保证金解锁', deposit_slash: '保证金罚没',
  complaint_refund: '客诉退费', complaint_reversal: '客诉冲正',
  complaint_commission_reversal: '抽成冲正', fraud_compensation: '欺诈赔付', probe_expense: '探针开销',
};

const HOLD_LABELS: Record<string, string> = {
  pending: '待结算', settled: '已结算', released: '已结算',
  frozen: '冻结中', reversed: '已冲正', slashed: '已罚没',
};

function safeNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function formatIsoTime(iso?: string): string {
  if (!iso) return '-';
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? iso.slice(0, 19).replace('T', ' ') : formatTimeShort(ts);
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const nested =
    data?.error && typeof data.error === 'object'
      ? (data.error as Record<string, unknown>).message
      : typeof data?.error === 'string'
        ? data.error
        : undefined;
  return (
    (typeof nested === 'string' && nested) ||
    (typeof data?.message === 'string' && data.message) ||
    `${fallback} (${res.status})`
  );
}

function buildReconciliationUrl(
  portalMode: 'operator' | 'merchant',
  format: 'json' | 'csv',
  days: PeriodDays,
  merchantId: string,
): string {
  const qs = new URLSearchParams({ format, days });
  if (merchantId.trim()) qs.set('merchantId', merchantId.trim());
  const base =
    portalMode === 'operator' ? '/api/reconciliation/export' : '/api/merchant/reconciliation/export';
  return `${base}?${qs.toString()}`;
}

export function ReconciliationExportModal(props: ReconciliationExportModalProps) {
  const [days, setDays] = useState<PeriodDays>('30');
  const [merchantId, setMerchantId] = useState(props.initialMerchantId ?? '');
  const [previewTab, setPreviewTab] = useState<PreviewTab>('group');
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [exportErr, setExportErr] = useState('');
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null);
  const [data, setData] = useState<ReconciliationPayload | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const isOperator = props.portalMode === 'operator';
  const creditsCfg = useMemo(
    () => ({
      perCny: typeof props.creditRate === 'number' && props.creditRate > 0 ? props.creditRate : 100,
      unitName: props.creditUnitName?.trim() || '积分',
    }),
    [props.creditRate, props.creditUnitName],
  );

  useEffect(() => {
    if (!props.open) return;
    setMerchantId(props.initialMerchantId ?? '');
    setPreviewTab('group');
    setExportErr('');
  }, [props.open, props.initialMerchantId]);

  const effectiveMerchantId = isOperator ? merchantId : (props.initialMerchantId ?? '');

  const loadStatement = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setLoadErr('');
    try {
      const url = buildReconciliationUrl(props.portalMode, 'json', days, effectiveMerchantId);
      const res = await fetch(url, { credentials: 'same-origin', signal: ctrl.signal });
      if (!res.ok) throw new Error(await parseErrorMessage(res, '加载对账单失败'));
      const json = (await res.json()) as ReconciliationPayload;
      if (!ctrl.signal.aborted) setData(json);
    } catch (err) {
      if (!ctrl.signal.aborted) setLoadErr(err instanceof Error ? err.message : '加载对账单失败');
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }, [props.portalMode, days, effectiveMerchantId]);

  useEffect(() => {
    if (!props.open) return;
    void loadStatement();
    return () => abortRef.current?.abort();
  }, [props.open, loadStatement]);

  const handleDownload = async (format: 'csv' | 'json') => {
    setExportErr('');
    setExporting(format);
    try {
      const url = buildReconciliationUrl(props.portalMode, format, days, effectiveMerchantId);
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) {
        const msg = await parseErrorMessage(res, '导出对账单失败');
        setExportErr(msg);
        props.onToast(msg, 'err');
        return;
      }
      const rawBlob = await res.blob();
      const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
      const blob = new Blob([rawBlob], { type: mime });
      const cd = res.headers.get('content-disposition') ?? '';
      const matchedName = /filename="?([^";]+)"?/i.exec(cd)?.[1];
      const dateTag = new Date().toISOString().slice(0, 10);
      const scopeTag = effectiveMerchantId.trim() || props.portalMode;
      const filename = matchedName || `reconciliation-${scopeTag}-${days}d-${dateTag}.${format}`;

      const objUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
      props.onToast(format === 'csv' ? '已导出 CSV 对账单' : '已导出 JSON 明细', 'ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '导出对账单失败';
      setExportErr(msg);
      props.onToast(msg, 'err');
    } finally {
      setExporting(null);
    }
  };

  const s = data?.summary;
  const zeroSumDelta = safeNum(s?.ledgerZeroSumDeltaCny);
  const isZeroSumOk = Math.abs(zeroSumDelta) < 0.0001;
  const merchantRows = (data?.byMerchant ?? []).slice(0, 10);
  const channelRows = (data?.byChannel ?? []).slice(0, 10);
  const entryRows = (data?.entries ?? []).slice(0, 10);
  const groupCount = isOperator ? merchantRows.length : channelRows.length;
  const showEntries = previewTab === 'entries' || (groupCount === 0 && entryRows.length > 0);

  const kpiItems = isOperator
    ? [
        { label: '用户总扣费', cny: safeNum(s?.totalUserChargesCny) },
        { label: '商家净收益', cny: safeNum(s?.totalMerchantNetEarningsCny) },
        { label: '平台总抽成', cny: safeNum(s?.totalPlatformCommissionCny) },
        { label: '罚没 / 调账', cny: safeNum(s?.totalFraudSlashesCny) + safeNum(s?.totalPlatformAdjustCny) },
      ]
    : [
        { label: '净收益', cny: safeNum(s?.netEarningCny) },
        { label: '已结算入账', cny: safeNum(s?.settledToWalletCny) },
        { label: '待结算担保', cny: safeNum(s?.pendingHoldCny) },
        { label: '保证金余额', cny: safeNum(s?.depositBalanceCny) },
      ];

  return (
    <Modal
      open={props.open}
      title={isOperator ? '平台多跳结算对账单' : '商家结算对账单'}
      onClose={props.onClose}
      size="lg"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="adj-ledger-toolbar" style={{ marginBottom: 0 }}>
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <SegmentedControl<PeriodDays> value={days} onChange={setDays} ariaLabel="对账周期" options={PERIOD_OPTIONS} />
            {isOperator && (props.merchants?.length ?? 0) > 0 && (
              <select
                className="select select-compact"
                value={merchantId}
                onChange={(e) => setMerchantId(e.target.value)}
                aria-label="按商家筛选"
              >
                <option value="">全部商家</option>
                {props.merchants!.map((m) => (
                  <option key={m.id} value={m.id}>{m.name}</option>
                ))}
              </select>
            )}
          </div>

          {!loading && data && (
            <div className="flex-inline-wrap tabular">
              {isOperator ? (
                <>
                  <span className={`pill ${isZeroSumOk ? 'pill-success' : 'pill-danger'}`}>
                    <span className="pill-dot" />
                    {isZeroSumOk ? '零和平衡' : `零和偏差 ${formatCnySigned(zeroSumDelta)}`}
                  </span>
                  <span className="pill pill-neutral">台账 {safeNum(s?.entryCount).toLocaleString('zh-CN')} 笔</span>
                </>
              ) : (
                <>
                  <span className="pill pill-neutral">调用 {safeNum(s?.requestCount).toLocaleString('zh-CN')} 次</span>
                  <span className="pill pill-neutral">抽成 {formatCredits(safeNum(s?.platformCommissionCny), creditsCfg)}</span>
                  {safeNum(s?.frozenHoldCny) > 0 && (
                    <span className="pill pill-warn">冻结 {formatCredits(safeNum(s?.frozenHoldCny), creditsCfg)}</span>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {loadErr && (
          <div className="inline-error-bar" style={{ marginBottom: 0 }}>
            <span>{loadErr}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadStatement()}>
              <RefreshCw size={13} strokeWidth={1.7} />重试
            </button>
          </div>
        )}

        {exportErr && (
          <div className="inline-error-bar" style={{ marginBottom: 0 }}>
            <span>{exportErr}</span>
          </div>
        )}

        {loading ? (
          <>
            <div className="skeleton" style={{ height: 74 }} />
            <div className="skeleton" style={{ height: 176 }} />
          </>
        ) : (
          data && (
            <>
              <div className="savings-metrics tabular">
                {kpiItems.map((item) => (
                  <div key={item.label} className="savings-item">
                    <span className="savings-item-label">{item.label}</span>
                    <CreditsAmount cny={item.cny} credits={creditsCfg} layout="stacked" primaryClassName="savings-item-val" />
                  </div>
                ))}
              </div>

              {groupCount > 0 && entryRows.length > 0 && (
                <div className="chip-row">
                  <button
                    type="button"
                    className={`chip ${!showEntries ? 'selected' : ''}`}
                    style={{ height: 26, fontSize: 12 }}
                    onClick={() => setPreviewTab('group')}
                  >
                    {isOperator ? '按商家汇总' : '按渠道汇总'}
                  </button>
                  <button
                    type="button"
                    className={`chip ${showEntries ? 'selected' : ''}`}
                    style={{ height: 26, fontSize: 12 }}
                    onClick={() => setPreviewTab('entries')}
                  >
                    最近台账流水
                  </button>
                </div>
              )}

              {groupCount === 0 && entryRows.length === 0 ? (
                <div className="empty-state" style={{ padding: '28px 14px' }}>
                  <FileSpreadsheet size={26} strokeWidth={1.5} color="var(--meta)" />
                  <span>所选周期暂无结算记录</span>
                </div>
              ) : (
                <div className="table-wrap" style={{ maxHeight: 240, overflowY: 'auto' }}>
                  <table className="data-table tabular">
                    {showEntries ? (
                      <>
                        <thead>
                          <tr>
                            <th>时间</th>
                            <th>类型 / 跳数</th>
                            <th>{isOperator ? '账户 / 备注' : '状态 / 买家'}</th>
                            <th style={{ textAlign: 'right' }}>变动金额</th>
                          </tr>
                        </thead>
                        <tbody>
                          {entryRows.map((e) => (
                            <tr key={e.id}>
                              <td style={{ color: 'var(--meta)', fontSize: 12 }}>{formatIsoTime(e.createdAtIso)}</td>
                              <td>
                                <span style={{ fontWeight: 500 }}>{KIND_LABELS[e.kind ?? ''] ?? (e.kind || '流水')}</span>
                                {safeNum(e.hop) > 0 && (
                                  <span className="pill pill-neutral pill-xs" style={{ marginLeft: 6 }}>H{safeNum(e.hop)}</span>
                                )}
                              </td>
                              <td style={{ fontSize: 12, color: 'var(--muted)' }}>
                                {isOperator
                                  ? [e.accountType, e.note].filter(Boolean).join(' · ') || '-'
                                  : [e.holdStatus ? HOLD_LABELS[e.holdStatus] ?? e.holdStatus : '', e.maskedBuyer, e.note]
                                      .filter(Boolean)
                                      .join(' · ') || '-'}
                              </td>
                              <td style={{ textAlign: 'right', fontWeight: 600 }}>
                                <CreditsAmount cny={safeNum(e.amountCny)} credits={creditsCfg} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </>
                    ) : isOperator ? (
                      <>
                        <thead>
                          <tr>
                            <th>商家</th>
                            <th style={{ textAlign: 'right' }}>净收益</th>
                            <th style={{ textAlign: 'right' }}>平台抽成</th>
                            <th style={{ textAlign: 'right' }}>待结算 / 罚没</th>
                          </tr>
                        </thead>
                        <tbody>
                          {merchantRows.map((m) => (
                            <tr key={m.merchantId}>
                              <td style={{ fontWeight: 600 }}>{m.merchantName || m.merchantId}</td>
                              <td style={{ textAlign: 'right' }}><CreditsAmount cny={safeNum(m.netEarningCny)} credits={creditsCfg} /></td>
                              <td style={{ textAlign: 'right' }}><CreditsAmount cny={safeNum(m.platformCommissionCny)} credits={creditsCfg} /></td>
                              <td style={{ textAlign: 'right' }}>
                                <CreditsAmount cny={safeNum(m.pendingHoldCny)} credits={creditsCfg} />
                                {safeNum(m.depositSlashedCny) > 0 && (
                                  <span className="pill pill-danger pill-xs" style={{ marginLeft: 6 }}>
                                    罚没 {formatCnySigned(safeNum(m.depositSlashedCny))}
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </>
                    ) : (
                      <>
                        <thead>
                          <tr>
                            <th>渠道名称</th>
                            <th style={{ textAlign: 'right' }}>调用次数</th>
                            <th style={{ textAlign: 'right' }}>渠道净收益</th>
                          </tr>
                        </thead>
                        <tbody>
                          {channelRows.map((c) => (
                            <tr key={c.channelId}>
                              <td style={{ fontWeight: 600 }}>{c.channelName || c.channelId}</td>
                              <td style={{ textAlign: 'right' }}>{safeNum(c.requestCount).toLocaleString('zh-CN')}</td>
                              <td style={{ textAlign: 'right', fontWeight: 600 }}>
                                <CreditsAmount cny={safeNum(c.netEarningCny)} credits={creditsCfg} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </>
                    )}
                  </table>
                </div>
              )}
            </>
          )
        )}
      </div>

      <div className="modal-footer">
        <button
          type="button"
          className="btn btn-secondary"
          disabled={exporting !== null}
          onClick={() => void handleDownload('json')}
        >
          {exporting === 'json' ? <span className="spinner" /> : <FileJson size={14} strokeWidth={1.75} />}
          导出 JSON 明细
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={exporting !== null}
          onClick={() => void handleDownload('csv')}
        >
          {exporting === 'csv' ? <span className="spinner" /> : <Download size={14} strokeWidth={1.75} />}
          导出 CSV 对账单
        </button>
      </div>
    </Modal>
  );
}
