import { ArrowUpRight, RefreshCw, XCircle } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatApiError } from '../../api/http';
import {
  withdrawalsApi,
  type MerchantWithdrawalSummaryView,
  type WithdrawalPayoutMethod,
  type WithdrawalRecordView,
  type WithdrawalStatus,
} from '../../api/payments-api';
import { Modal } from '../UiPrimitives';

const STATUS_LABEL: Record<WithdrawalStatus, string> = {
  pending_review: '待审核',
  approved_processing: '打款中',
  paid: '已打款',
  rejected: '已驳回',
  cancelled: '已撤回',
};

const METHOD_LABEL: Record<WithdrawalPayoutMethod, string> = {
  alipay: '支付宝',
  wechat: '微信',
  bank: '银行卡',
  usdt: 'USDT',
  stripe: 'Stripe',
};

function fmtCny(micro: number): string {
  return `¥${(micro / 1_000_000).toFixed(2)}`;
}

export interface MerchantWithdrawalPanelProps {
  onBalanceChanged?: () => void;
}

export function MerchantWithdrawalPanel(props: MerchantWithdrawalPanelProps) {
  const [summary, setSummary] = useState<MerchantWithdrawalSummaryView | null>(
    null,
  );
  const [items, setItems] = useState<WithdrawalRecordView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [modalOpen, setModalOpen] = useState(false);
  const [amountStr, setAmountStr] = useState('');
  const [method, setMethod] = useState<WithdrawalPayoutMethod>('alipay');
  const [account, setAccount] = useState('');
  const [kycNote, setKycNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [sumRes, listRes] = await Promise.all([
        withdrawalsApi.merchantGetSummary(),
        withdrawalsApi.merchantList({ limit: 15 }),
      ]);
      setSummary(sumRes.summary);
      setItems(listRes.items);
      if (
        sumRes.summary.allowedMethods.length > 0 &&
        !sumRes.summary.allowedMethods.includes(method)
      ) {
        setMethod(sumRes.summary.allowedMethods[0]!);
      }
    } catch {
      // Merchant may not exist or feature disabled; hide silently
      setSummary(null);
    } finally {
      setLoading(false);
    }
  }, [method]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!summary || summary.mode === 'disabled') {
    return null;
  }

  const parsedAmount = Number(amountStr);
  const estFee =
    Number.isFinite(parsedAmount) && parsedAmount > 0
      ? Math.round(parsedAmount * summary.feeRatePct) / 100 +
        summary.fixedFeeCny
      : 0;
  const estNet =
    Number.isFinite(parsedAmount) && parsedAmount > 0
      ? Math.max(0, parsedAmount - estFee)
      : 0;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!Number.isFinite(parsedAmount) || parsedAmount < summary.minAmountCny) {
      setError(`最低提现金额为 ¥${summary.minAmountCny}`);
      return;
    }
    setSubmitting(true);
    setError('');
    setNotice('');
    try {
      await withdrawalsApi.merchantCreate({
        amountCny: parsedAmount,
        payoutMethod: method,
        payoutAccount: account.trim(),
        kycNote: kycNote.trim(),
      });
      setModalOpen(false);
      setAmountStr('');
      setAccount('');
      setKycNote('');
      setNotice('提现申请已提交，对应余额已冻结，等待运营审核打款');
      await load();
      props.onBalanceChanged?.();
    } catch (err) {
      setError(formatApiError(err, '提交提现申请失败'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (id: string) => {
    setError('');
    setNotice('');
    try {
      await withdrawalsApi.merchantCancel(id);
      setNotice(`已撤回提现单 ${id}，余额已解冻`);
      await load();
      props.onBalanceChanged?.();
    } catch (err) {
      setError(formatApiError(err, '撤回失败'));
    }
  };

  return (
    <div className="card" style={{ padding: 18, marginTop: 16 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <div style={{ fontWeight: 600, fontSize: 15 }}>商家收益提现</div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
            仅来自买家实付充值且度过冻结期的净收益支持提现（赠金/体验码消费仅限站内使用）
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw size={13} /> 刷新
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={summary.withdrawableEarnedCny < summary.minAmountCny}
            onClick={() => {
              setError('');
              setAmountStr(
                summary.withdrawableEarnedCny >= summary.minAmountCny
                  ? summary.withdrawableEarnedCny.toFixed(2)
                  : '',
              );
              setModalOpen(true);
            }}
          >
            <ArrowUpRight size={14} /> 申请提现
          </button>
        </div>
      </div>

      {error && (
        <div className="inline-error-bar" style={{ marginTop: 10 }}>
          {error}
        </div>
      )}
      {notice && (
        <div style={{ marginTop: 10, fontSize: 13, color: 'var(--ok)' }}>
          {notice}
        </div>
      )}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
          gap: 12,
          marginTop: 14,
        }}
      >
        <div className="card" style={{ padding: '12px 14px' }}>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            当前可提现（实付分账）
          </div>
          <div className="tabular" style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>
            ¥{summary.withdrawableEarnedCny.toFixed(2)}
          </div>
        </div>
        <div className="card" style={{ padding: '12px 14px' }}>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>提现审批/打款冻结</div>
          <div className="tabular" style={{ fontSize: 20, fontWeight: 600, marginTop: 4 }}>
            ¥{summary.withdrawalLockedCny.toFixed(2)}
          </div>
        </div>
        <div className="card" style={{ padding: '12px 14px' }}>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>起提门槛 / 手续费</div>
          <div className="tabular" style={{ fontSize: 15, fontWeight: 600, marginTop: 6 }}>
            满 ¥{summary.minAmountCny} · {summary.feeRatePct}%
            {summary.fixedFeeCny > 0 ? ` + ¥${summary.fixedFeeCny}` : ''}
          </div>
        </div>
      </div>

      {items.length > 0 && (
        <div style={{ marginTop: 14, overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>单号</th>
                <th>申请金额 / 实到</th>
                <th>收款账号</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {item.id}
                  </td>
                  <td className="tabular" style={{ fontSize: 12 }}>
                    {fmtCny(item.amountMicroCny)} →{' '}
                    <strong>{fmtCny(item.netPayoutMicroCny)}</strong>
                  </td>
                  <td style={{ fontSize: 12 }}>
                    {METHOD_LABEL[item.payoutMethod]} · {item.payoutAccountMasked}
                  </td>
                  <td>
                    <span className="badge">{STATUS_LABEL[item.status]}</span>
                    {item.externalPayoutRef && (
                      <div className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                        流水：{item.externalPayoutRef}
                      </div>
                    )}
                    {item.reviewNote && item.status === 'rejected' && (
                      <div style={{ fontSize: 11, color: 'var(--danger)' }}>
                        {item.reviewNote}
                      </div>
                    )}
                  </td>
                  <td>
                    {item.status === 'pending_review' && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleCancel(item.id)}
                      >
                        <XCircle size={12} /> 撤回
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="发起商家收益提现"
      >
        <form
          onSubmit={(e) => void handleSubmit(e)}
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            当前可提现：<strong>¥{summary.withdrawableEarnedCny.toFixed(2)}</strong>
            （起提 ¥{summary.minAmountCny}，费率 {summary.feeRatePct}%）
          </div>
          <label className="field">
            <span>提现金额（元）*</span>
            <input
              type="number"
              step="0.01"
              min={summary.minAmountCny}
              max={summary.withdrawableEarnedCny}
              className="input"
              value={amountStr}
              onChange={(e) => setAmountStr(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>收款方式 *</span>
            <select
              className="input"
              value={method}
              onChange={(e) =>
                setMethod(e.target.value as WithdrawalPayoutMethod)
              }
            >
              {summary.allowedMethods.map((m) => (
                <option key={m} value={m}>
                  {METHOD_LABEL[m]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>收款账号 *</span>
            <input
              className="input"
              placeholder="支付宝账号 / 银行卡号 / 收款地址"
              value={account}
              onChange={(e) => setAccount(e.target.value)}
              required
            />
          </label>
          {summary.requireKycNote && (
            <label className="field">
              <span>收款人实名姓名 / 核验备注 *</span>
              <input
                className="input"
                placeholder="用于运营打款核对实名"
                value={kycNote}
                onChange={(e) => setKycNote(e.target.value)}
                required
              />
            </label>
          )}
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            预计手续费：¥{estFee.toFixed(2)} · 预计实际到账：
            <strong>¥{estNet.toFixed(2)}</strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setModalOpen(false)}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              {submitting ? '提交中…' : '提交提现申请'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
