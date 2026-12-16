import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { formatApiError } from '../../api/http';
import {
  paymentsApi,
  withdrawalsApi,
  type PaymentFeeRiskCheckView,
  type WithdrawalAdminItemView,
  type WithdrawalStatus,
} from '../../api/payments-api';
import { Modal } from '../UiPrimitives';

const STATUS_LABELS: Record<WithdrawalStatus, string> = {
  pending_review: '待审核',
  approved_processing: '打款中',
  paid: '已打款',
  rejected: '已驳回',
  cancelled: '已撤回',
};

const METHOD_LABELS: Record<string, string> = {
  alipay: '支付宝',
  wechat: '微信',
  bank: '银行卡',
  usdt: 'USDT',
  stripe: 'Stripe',
};

function fmtCny(micro: number): string {
  return `¥${(micro / 1_000_000).toFixed(2)}`;
}

function fmtTime(ms: number | null): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

export function OperatorWithdrawalsTab() {
  const [risk, setRisk] = useState<PaymentFeeRiskCheckView | null>(null);
  const [items, setItems] = useState<WithdrawalAdminItemView[]>([]);
  const [total, setTotal] = useState(0);
  const [statusFilter, setStatusFilter] = useState<WithdrawalStatus | ''>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Revealed account cache (in-memory only, audit-logged on server)
  const [revealedMap, setRevealedMap] = useState<Record<string, string>>({});

  // Mark-paid modal
  const [payTarget, setPayTarget] = useState<WithdrawalAdminItemView | null>(
    null,
  );
  const [payoutRef, setPayoutRef] = useState('');
  const [payoutNote, setPayoutNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Reject modal
  const [rejectTarget, setRejectTarget] =
    useState<WithdrawalAdminItemView | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [riskRes, listRes] = await Promise.all([
        paymentsApi.adminGetRiskCheck(),
        withdrawalsApi.adminList({
          status: statusFilter || undefined,
          limit: 50,
        }),
      ]);
      setRisk(riskRes.risk);
      setItems(listRes.items);
      setTotal(listRes.total);
    } catch (err) {
      setError(formatApiError(err, '加载提现审批列表失败'));
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleReveal = async (id: string) => {
    setError('');
    try {
      const res = await withdrawalsApi.adminRevealAccount(id);
      setRevealedMap((prev) => ({ ...prev, [id]: res.payoutAccountPlain }));
      setNotice('已解密收款账号并写入安全审计日志');
    } catch (err) {
      setError(formatApiError(err, '解密收款账号失败'));
    }
  };

  const handleApprove = async (item: WithdrawalAdminItemView) => {
    setError('');
    setNotice('');
    try {
      await withdrawalsApi.adminApprove(item.id, '运营审核通过');
      setNotice(`提现单 ${item.id} 已进入打款中`);
      await loadData();
    } catch (err) {
      setError(formatApiError(err, '审核操作失败'));
    }
  };

  const handleConfirmPaid = async () => {
    if (!payTarget) return;
    if (!payoutRef.trim()) {
      setError('请填写银行/支付宝转账流水号');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await withdrawalsApi.adminMarkPaid(payTarget.id, {
        externalPayoutRef: payoutRef.trim(),
        note: payoutNote.trim(),
      });
      setNotice(`提现单 ${payTarget.id} 已核销打款`);
      setPayTarget(null);
      setPayoutRef('');
      setPayoutNote('');
      await loadData();
    } catch (err) {
      setError(formatApiError(err, '确认打款失败'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmReject = async () => {
    if (!rejectTarget) return;
    if (!rejectReason.trim()) {
      setError('请填写驳回原因');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await withdrawalsApi.adminReject(rejectTarget.id, rejectReason.trim());
      setNotice(`提现单 ${rejectTarget.id} 已驳回并解冻退回商家余额`);
      setRejectTarget(null);
      setRejectReason('');
      await loadData();
    } catch (err) {
      setError(formatApiError(err, '驳回操作失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Anti-Arbitrage Rate Inversion Health Banner */}
      {risk && (
        <div
          className="card"
          style={{
            padding: '14px 18px',
            borderColor:
              risk.level === 'danger'
                ? 'var(--danger)'
                : risk.level === 'warning'
                  ? 'var(--warn)'
                  : 'var(--border)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {risk.level === 'danger' ? (
                <ShieldAlert size={18} style={{ color: 'var(--danger)' }} />
              ) : risk.level === 'warning' ? (
                <AlertTriangle size={18} style={{ color: 'var(--warn)' }} />
              ) : (
                <ShieldCheck size={18} style={{ color: 'var(--ok)' }} />
              )}
              <div>
                <div style={{ fontWeight: 600, fontSize: 14 }}>
                  防套利费率体检：{risk.summary}
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                  最高充值费率：{risk.maxInboundChannelName} ({risk.maxInboundFeeRatePct}%) ·
                  商家最低抽成：{risk.minMerchantCommissionPct}% ·
                  提现手续费：{risk.withdrawalFeeRatePct}% ·
                  净安全边际：{risk.netMarginPct >= 0 ? `+${risk.netMarginPct}%` : `${risk.netMarginPct}%`}
                </div>
              </div>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadData()}
              disabled={loading}
            >
              <RefreshCw size={14} /> 刷新
            </button>
          </div>
          {risk.warnings.length > 0 && (
            <ul
              style={{
                margin: '10px 0 0',
                paddingLeft: 20,
                fontSize: 12,
                color: risk.level === 'danger' ? 'var(--danger)' : 'var(--warn)',
              }}
            >
              {risk.warnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {error && <div className="inline-error-bar">{error}</div>}
      {notice && (
        <div
          className="card"
          style={{ padding: '10px 14px', fontSize: 13, color: 'var(--ok)' }}
        >
          {notice}
        </div>
      )}

      {/* Filter bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <select
            className="input"
            style={{ width: 160 }}
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as WithdrawalStatus | '')
            }
          >
            <option value="">全部状态 ({total})</option>
            <option value="pending_review">待审核</option>
            <option value="approved_processing">打款中</option>
            <option value="paid">已打款</option>
            <option value="rejected">已驳回</option>
            <option value="cancelled">已撤回</option>
          </select>
        </div>
        <div style={{ fontSize: 12, color: 'var(--muted)' }}>
          共 {total} 条商家提现申请
        </div>
      </div>

      {/* Table */}
      <div className="card" style={{ overflowX: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>单号 / 时间</th>
              <th>商家 / 账号</th>
              <th>提现金额 / 实付净额</th>
              <th>收款方式与账号</th>
              <th>风控快照</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={7} style={{ textAlign: 'center', padding: 28, color: 'var(--muted)' }}>
                  {loading ? '加载中…' : '暂无提现申请记录'}
                </td>
              </tr>
            ) : (
              items.map((item) => (
                <tr key={item.id}>
                  <td>
                    <div className="mono" style={{ fontSize: 12 }}>
                      {item.id}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                      {fmtTime(item.createdAt)}
                    </div>
                  </td>
                  <td>
                    <div style={{ fontWeight: 500 }}>
                      {item.merchantName || item.merchantId}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                      {item.username || item.userId}
                    </div>
                  </td>
                  <td className="tabular">
                    <div style={{ fontWeight: 600 }}>
                      {fmtCny(item.amountMicroCny)}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                      手续费 {fmtCny(item.feeMicroCny)} → 实打{' '}
                      <strong>{fmtCny(item.netPayoutMicroCny)}</strong>
                    </div>
                  </td>
                  <td>
                    <div>
                      <span className="badge">
                        {METHOD_LABELS[item.payoutMethod] ?? item.payoutMethod}
                      </span>{' '}
                      <span className="mono" style={{ fontSize: 12 }}>
                        {revealedMap[item.id] ?? item.payoutAccountMasked}
                      </span>
                    </div>
                    {!revealedMap[item.id] && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        style={{ marginTop: 4, padding: '2px 8px', fontSize: 11 }}
                        onClick={() => void handleReveal(item.id)}
                      >
                        <Eye size={12} /> 审计查看明文
                      </button>
                    )}
                  </td>
                  <td style={{ fontSize: 11 }}>
                    <div>信誉分：{item.riskSnapshot.reputationScore}</div>
                    <div>
                      待处客诉：{item.riskSnapshot.openComplaintsCount} · 外卡占比：
                      {item.riskSnapshot.cardFundingRatioPct}%
                    </div>
                    {item.riskSnapshot.isFirstWithdrawal && (
                      <span className="badge" style={{ marginTop: 2 }}>
                        首次提现
                      </span>
                    )}
                  </td>
                  <td>
                    <span className="badge">
                      {STATUS_LABELS[item.status] ?? item.status}
                    </span>
                    {item.externalPayoutRef && (
                      <div className="mono" style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                        流水：{item.externalPayoutRef}
                      </div>
                    )}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {item.status === 'pending_review' && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleApprove(item)}
                        >
                          通过
                        </button>
                      )}
                      {(item.status === 'pending_review' ||
                        item.status === 'approved_processing') && (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => {
                              setPayTarget(item);
                              setPayoutRef('');
                              setPayoutNote('');
                            }}
                          >
                            <CheckCircle2 size={13} /> 确认打款
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => {
                              setRejectTarget(item);
                              setRejectReason('');
                            }}
                          >
                            <XCircle size={13} /> 驳回
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Mark Paid Modal */}
      <Modal
        open={Boolean(payTarget)}
        onClose={() => setPayTarget(null)}
        title="确认线下打款并核销"
      >
        {payTarget && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13 }}>
              商家 <strong>{payTarget.merchantName || payTarget.merchantId}</strong> ·
              应打净额 <strong>{fmtCny(payTarget.netPayoutMicroCny)}</strong>
            </div>
            <label className="field">
              <span>转账流水号 / 凭证编号 *</span>
              <input
                className="input"
                placeholder="例如：支付宝/银行转账单号"
                value={payoutRef}
                onChange={(e) => setPayoutRef(e.target.value)}
              />
            </label>
            <label className="field">
              <span>备注（可选）</span>
              <input
                className="input"
                placeholder="如：周五批次已打款"
                value={payoutNote}
                onChange={(e) => setPayoutNote(e.target.value)}
              />
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setPayTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitting}
                onClick={() => void handleConfirmPaid()}
              >
                {submitting ? '核销中…' : '确认已打款'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Reject Modal */}
      <Modal
        open={Boolean(rejectTarget)}
        onClose={() => setRejectTarget(null)}
        title="驳回提现申请"
      >
        {rejectTarget && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13 }}>
              驳回后将自动解冻{' '}
              <strong>{fmtCny(rejectTarget.amountMicroCny)}</strong> 退回商家可提现余额。
            </div>
            <label className="field">
              <span>驳回原因 *</span>
              <input
                className="input"
                placeholder="例如：收款账号实名核验不一致"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
              />
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setRejectTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitting}
                onClick={() => void handleConfirmReject()}
              >
                {submitting ? '处理中…' : '确认驳回'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
