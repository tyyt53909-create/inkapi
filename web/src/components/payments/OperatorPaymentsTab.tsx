import { useSingleMerchant } from '../../single-merchant';
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Wrench,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatApiError } from '../../api/http';
import {
  paymentsApi,
  type AdminPaymentsConfigView,
  type PaymentOrderStatus,
  type PaymentOrderView,
  type PaymentProviderId,
  type PaymentRefundKind,
  type ReconciliationRunView,
} from '../../api/payments-api';
import { Modal, SegmentedControl } from '../UiPrimitives';
import { useI18n } from '../../i18n';
import { OperatorChannelsPolicySection } from './OperatorChannelsPolicySection';
import { LegacyHolds } from './LegacyHolds';
import { OperatorWithdrawalsTab } from './OperatorWithdrawalsTab';
import { PlansAndPacksSettingsSection } from '../settings-modal/PlansAndPacksSettingsSection';

const STRIPE_SUPPORTED_CURRENCIES = [
  'USD',
  'EUR',
  'GBP',
  'HKD',
  'SGD',
  'CAD',
  'AUD',
  'CNY',
] as const;

const STRIPE_CURRENCY_EXPONENTS: Readonly<Record<string, number>> = {
  USD: 2,
  EUR: 2,
  GBP: 2,
  HKD: 2,
  SGD: 2,
  CAD: 2,
  AUD: 2,
  CNY: 2,
};

type AdminPaymentOrderRow = PaymentOrderView & {
  settledRefundMicroCny?: number;
  remainingRefundableMicroCny?: number;
};

function formatMicroCny(micro: number): string {
  return `¥${(micro / 1_000_000).toFixed(2)}`;
}

function formatForeignMinor(minor: number, currency: string): string {
  const upper = currency.trim().toUpperCase();
  const decimals = STRIPE_CURRENCY_EXPONENTS[upper] ?? 2;
  const scale = 10 ** decimals;
  return `${upper} ${(minor / scale).toFixed(decimals)}`;
}

function getRemainingRefundableMicro(order: AdminPaymentOrderRow): number {
  if (typeof order.remainingRefundableMicroCny === 'number') {
    return Math.max(0, order.remainingRefundableMicroCny);
  }
  if (typeof order.settledRefundMicroCny === 'number') {
    return Math.max(0, order.paidAmountMicroCny - order.settledRefundMicroCny);
  }
  return order.status === 'paid' ? order.paidAmountMicroCny : 0;
}

function canRefundOrder(order: AdminPaymentOrderRow): boolean {
  if (
    order.status !== 'paid' &&
    order.status !== 'refunded' &&
    order.status !== 'disputed'
  ) {
    return false;
  }
  return getRemainingRefundableMicro(order) > 0;
}

function formatTime(ms: number | null): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

const STATUS_LABEL: Record<PaymentOrderStatus, string> = {
  pending: '待支付',
  paid: '已入账',
  failed: '失败',
  expired: '已过期',
  refunded: '已退款',
  disputed: '拒付争议',
};

export function OperatorPaymentsTab() {
  const single = useSingleMerchant();
  const { isEn, t } = useI18n();
  const [subView, setSubView] = useState<'orders' | 'withdrawals' | 'channels' | 'catalog'>('orders');
  const [orders, setOrders] = useState<AdminPaymentOrderRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Search filters
  const [statusFilter, setStatusFilter] = useState<PaymentOrderStatus | ''>('');
  const [providerFilter, setProviderFilter] = useState<PaymentProviderId | ''>(
    '',
  );
  const [searchQuery, setSearchQuery] = useState('');

  // Reconciliation sentinel state
  const [latestRecon, setLatestRecon] = useState<ReconciliationRunView | null>(
    null,
  );
  const [runningRecon, setRunningRecon] = useState(false);

  // Syncing single order
  const [syncingId, setSyncingId] = useState<string | null>(null);

  // Manual reconcile modal
  const [reconcileTarget, setReconcileTarget] =
    useState<PaymentOrderView | null>(null);
  const [reconcileTxnId, setReconcileTxnId] = useState('');
  const [reconcileNote, setReconcileNote] = useState('');
  const [reconciling, setReconciling] = useState(false);

  // Refund / dispute modal
  const [refundTarget, setRefundTarget] = useState<AdminPaymentOrderRow | null>(
    null,
  );
  const [refundKind, setRefundKind] = useState<PaymentRefundKind>('refund');
  const [refundAmountYuan, setRefundAmountYuan] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [refunding, setRefunding] = useState(false);

  // Provider config drawer/modal
  const [configOpen, setConfigOpen] = useState(false);
  const [cfg, setCfg] = useState<AdminPaymentsConfigView | null>(null);
  const [epayKeyInput, setEpayKeyInput] = useState('');
  const [stripeSecretInput, setStripeSecretInput] = useState('');
  const [stripeWebhookInput, setStripeWebhookInput] = useState('');
  const [savingCfg, setSavingCfg] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [ordersRes, reconRes] = await Promise.all([
        paymentsApi.adminListOrders({
          status: statusFilter || undefined,
          provider: providerFilter || undefined,
          q: searchQuery.trim() || undefined,
          limit: 50,
        }),
        paymentsApi.adminListReconciliationRuns(10),
      ]);
      setOrders(ordersRes.items);
      setTotal(ordersRes.total);
      setLatestRecon(reconRes.latest);
    } catch (err) {
      setError(formatApiError(err, '加载支付订单与对账数据失败'));
    } finally {
      setLoading(false);
    }
  }, [statusFilter, providerFilter, searchQuery]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleTriggerRecon = async () => {
    setRunningRecon(true);
    setError('');
    setNotice('');
    try {
      const res = await paymentsApi.adminRunReconciliationCheck();
      setLatestRecon(res.run);
      setNotice(
        res.allOk
          ? `对账完成（${res.run.id}）：零和、钱包恒等、支付流水全部一致（差额 0 微元）。`
          : `对账发现差额 ${res.run.diffMicroCny} 微元，已写入安全审计日志！`,
      );
    } catch (err) {
      setError(formatApiError(err, '触发账本试算对账失败'));
    } finally {
      setRunningRecon(false);
    }
  };

  const handleSyncOrder = async (orderId: string) => {
    setSyncingId(orderId);
    setError('');
    setNotice('');
    try {
      const res = await paymentsApi.adminSyncOrder(orderId);
      setNotice(
        res.settled
          ? `订单 ${orderId} 主动查单成功，已幂等补齐入账。`
          : `订单 ${orderId} 上游状态：${res.providerResult.status}`,
      );
      await loadData();
    } catch (err) {
      setError(formatApiError(err, '向支付渠道主动查单失败'));
    } finally {
      setSyncingId(null);
    }
  };

  const handleSubmitReconcile = async (e: FormEvent) => {
    e.preventDefault();
    if (!reconcileTarget || !reconcileTxnId.trim()) return;
    setReconciling(true);
    setError('');
    setNotice('');
    try {
      const res = await paymentsApi.adminReconcileOrder(reconcileTarget.id, {
        externalTxnId: reconcileTxnId.trim(),
        note: reconcileNote.trim() || undefined,
      });
      setNotice(
        res.alreadyPaid
          ? `订单 ${reconcileTarget.id} 已入账（幂等跳过，未重复加钱）。`
          : `订单 ${reconcileTarget.id} 人工幂等补单成功，已写入审计日志。`,
      );
      setReconcileTarget(null);
      setReconcileTxnId('');
      setReconcileNote('');
      await loadData();
    } catch (err) {
      setError(formatApiError(err, '人工补单失败'));
    } finally {
      setReconciling(false);
    }
  };

  const handleSubmitRefund = async (e: FormEvent) => {
    e.preventDefault();
    if (!refundTarget) return;
    const trimmedAmt = refundAmountYuan.trim();
    let refundMicroCny: number | undefined;
    if (trimmedAmt) {
      const parsedYuan = Number(trimmedAmt);
      if (!Number.isFinite(parsedYuan) || parsedYuan <= 0) {
        setError('部分退款金额必须为大于 0 的有效数字');
        return;
      }
      refundMicroCny = Math.round(parsedYuan * 1_000_000);
    }
    setRefunding(true);
    setError('');
    setNotice('');
    try {
      const res = await paymentsApi.adminRefundOrder(refundTarget.id, {
        kind: refundKind,
        ...(refundMicroCny !== undefined ? { refundMicroCny } : {}),
        reason: refundReason.trim() || undefined,
      });
      setNotice(
        `订单 ${refundTarget.id} 已完成${refundKind === 'dispute' ? '拒付' : '退款'}冲正（扣回 ${formatMicroCny(
          res.refund.refundMicroCny + res.refund.bonusClawbackMicroCny,
        )}）。`,
      );
      setRefundTarget(null);
      setRefundAmountYuan('');
      setRefundReason('');
      await loadData();
    } catch (err) {
      setError(formatApiError(err, '发起冲正失败'));
    } finally {
      setRefunding(false);
    }
  };

  const openConfigModal = async () => {
    setError('');
    try {
      const res = await paymentsApi.adminGetConfig();
      setCfg(res.config);
      setEpayKeyInput('');
      setStripeSecretInput('');
      setStripeWebhookInput('');
      setConfigOpen(true);
    } catch (err) {
      setError(formatApiError(err, '读取支付渠道配置失败'));
    }
  };

  const handleSaveConfig = async (e: FormEvent) => {
    e.preventDefault();
    if (!cfg) return;
    setSavingCfg(true);
    setError('');
    try {
      const payload = {
        epay: {
          enabled: cfg.epay.enabled,
          apiBaseUrl: cfg.epay.apiBaseUrl,
          pid: cfg.epay.pid,
          signType: cfg.epay.signType,
          notifyUrl: cfg.epay.notifyUrl,
          returnUrl: cfg.epay.returnUrl,
          methods: cfg.epay.methods,
          ...(epayKeyInput.trim() ? { key: epayKeyInput.trim() } : {}),
        },
        stripe: {
          enabled: cfg.stripe.enabled,
          apiBaseUrl: cfg.stripe.apiBaseUrl,
          publishableKey: cfg.stripe.publishableKey,
          defaultCurrency: cfg.stripe.defaultCurrency,
          fxRateMicro: cfg.stripe.fxRateMicro,
          ...(stripeSecretInput.trim()
            ? { secretKey: stripeSecretInput.trim() }
            : {}),
          ...(stripeWebhookInput.trim()
            ? { webhookSecret: stripeWebhookInput.trim() }
            : {}),
        },
      };
      const res = await paymentsApi.adminUpdateConfig(payload);
      setCfg(res.config);
      setConfigOpen(false);
      setNotice('支付渠道配置已加密保存。');
    } catch (err) {
      setError(formatApiError(err, '保存支付渠道配置失败'));
    } finally {
      setSavingCfg(false);
    }
  };

  const reconHealthy = latestRecon
    ? latestRecon.ledgerZeroSumOk &&
      latestRecon.walletInvariantOk &&
      latestRecon.paymentLedgerMatchOk &&
      latestRecon.diffMicroCny === 0
    : true;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <SegmentedControl<'orders' | 'withdrawals' | 'channels' | 'catalog'>
        value={subView}
        onChange={setSubView}
        options={[
          { value: 'orders', label: isEn ? 'Orders & Recon' : '订单与对账哨兵' },
          ...(single ? [] : [{ value: 'withdrawals' as const, label: isEn ? 'Withdrawals & Risk' : '商家提现与防套利体检' }]),
          { value: 'channels', label: isEn ? 'Channels & Policy' : '收款通道配置' },
          { value: 'catalog', label: isEn ? 'Plans & Top-up Packs' : '套餐与充值包' },
        ]}
        ariaLabel="支付管理"
      />

      {subView === 'withdrawals' && <OperatorWithdrawalsTab />}
      {subView === 'channels' && (
        <OperatorChannelsPolicySection onSaved={() => void loadData()} />
      )}
      {subView === 'catalog' && (
        <div className="card" style={{ padding: '18px 20px' }}>
          <PlansAndPacksSettingsSection />
        </div>
      )}

      {subView === 'orders' && (
        <>
          {single && <LegacyHolds />}
      {/* Reconciliation Sentinel Banner */}
      <div
        className="card"
        style={{
          padding: '16px 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 14,
          flexWrap: 'wrap',
          borderColor: reconHealthy ? 'var(--border)' : 'var(--danger-border-strong)',
          background: reconHealthy ? 'var(--page-sheet)' : 'var(--danger-tint)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: 'var(--radius-sm)',
              display: 'grid',
              placeItems: 'center',
              background: reconHealthy ? 'var(--success-soft)' : 'var(--danger-soft)',
              color: reconHealthy ? 'var(--success)' : 'var(--danger)',
              flexShrink: 0,
            }}
          >
            {reconHealthy ? <ShieldCheck size={18} /> : <ShieldAlert size={18} />}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--fg)' }}>
              {isEn
                ? 'Hourly Zero-Sum Ledger Reconciliation Sentinel'
                : '每小时账本试算平衡对账哨兵'}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
              {latestRecon ? (
                isEn ? (
                  <>
                    Last check: {formatTime(latestRecon.checkedAt)} · Zero-Sum:{' '}
                    {latestRecon.ledgerZeroSumOk ? 'OK' : 'Mismatch'} · Wallet:{' '}
                    {latestRecon.walletInvariantOk ? 'OK' : 'Mismatch'} · Orders:{' '}
                    {latestRecon.paymentLedgerMatchOk ? 'OK' : 'Mismatch'} · Diff:{' '}
                    <span className="tabular">{latestRecon.diffMicroCny}</span> µCNY
                  </>
                ) : (
                  <>
                    最近巡检：{formatTime(latestRecon.checkedAt)} · 零和账本：
                    {latestRecon.ledgerZeroSumOk ? '通过' : '异常'} · 钱包恒等：
                    {latestRecon.walletInvariantOk ? '通过' : '异常'} · 支付流水：
                    {latestRecon.paymentLedgerMatchOk ? '通过' : '异常'} · 差额：
                    <span className="tabular">{latestRecon.diffMicroCny}</span> 微元
                  </>
                )
              ) : isEn ? (
                'No reconciliation run yet — click Run Reconciliation to verify zero-sum invariants.'
              ) : (
                '尚未运行过对账巡检，点击右侧按钮可立即校验全表零和与支付账本一致率。'
              )}
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void openConfigModal()}
          >
            <Settings2 size={14} />
            {t('admin.payments.tabConfig')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={runningRecon}
            onClick={() => void handleTriggerRecon()}
          >
            <RefreshCw size={14} />
            {runningRecon
              ? isEn
                ? 'Checking…'
                : '对账校验中…'
              : isEn
                ? 'Run Reconciliation'
                : '立即试算对账'}
          </button>
        </div>
      </div>

      {error && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--danger-soft)',
            border: '1px solid var(--danger-border)',
            color: 'var(--danger-text)',
            fontSize: 13,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <AlertTriangle size={15} />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--success-soft)',
            border: '1px solid var(--success-border)',
            color: 'var(--success-text)',
            fontSize: 13,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <CheckCircle2 size={15} />
          <span>{notice}</span>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div
        className="card"
        style={{
          padding: '14px 16px',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div
          style={{
            display: 'flex',
            gap: 10,
            flexWrap: 'wrap',
            alignItems: 'center',
          }}
        >
          <div
            style={{
              position: 'relative',
              flex: '1 1 240px',
              display: 'flex',
              alignItems: 'center',
            }}
          >
            <Search
              size={14}
              style={{
                position: 'absolute',
                left: 10,
                color: 'var(--meta)',
                pointerEvents: 'none',
              }}
            />
            <input
              type="text"
              className="input"
              style={{ paddingLeft: 32, width: '100%' }}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="检索订单号 / 渠道外部单号 / 用户名…"
            />
          </div>
          <select
            className="input"
            value={providerFilter}
            onChange={(e) =>
              setProviderFilter(e.target.value as PaymentProviderId | '')
            }
            aria-label="按支付渠道筛选"
          >
            <option value="">全部渠道</option>
            <option value="epay">易支付 (EPay)</option>
            <option value="stripe">Stripe</option>
          </select>
          <select
            className="input"
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as PaymentOrderStatus | '')
            }
            aria-label="按订单状态筛选"
          >
            <option value="">全部状态</option>
            <option value="pending">待支付 (pending)</option>
            <option value="paid">已入账 (paid)</option>
            <option value="expired">已过期 (expired)</option>
            <option value="refunded">已退款 (refunded)</option>
            <option value="disputed">拒付争议 (disputed)</option>
          </select>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={loading}
            onClick={() => void loadData()}
          >
            <RefreshCw size={14} />
            刷新 ({total})
          </button>
        </div>

        {/* Orders Table */}
        <div style={{ overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>商户订单号</th>
                <th>用户</th>
                <th>渠道 / 方式</th>
                <th>实付 / 赠金</th>
                <th>外部单号</th>
                <th>状态</th>
                <th>创建时间</th>
                <th>运维操作</th>
              </tr>
            </thead>
            <tbody>
              {orders.length === 0 && (
                <tr>
                  <td
                    colSpan={8}
                    style={{ textAlign: 'center', color: 'var(--meta)', padding: 24 }}
                  >
                    {loading ? '正在检索支付订单…' : '暂无匹配的支付订单'}
                  </td>
                </tr>
              )}
              {orders.map((order) => (
                <tr key={order.id}>
                  <td>
                    <code className="tabular" style={{ fontSize: 12 }}>
                      {order.id}
                    </code>
                    {order.planCode && (
                      <div style={{ fontSize: 11, color: 'var(--meta)' }}>
                        {order.orderKind === 'plan' ? '月卡' : '按量'} · {order.planCode}
                      </div>
                    )}
                  </td>
                  <td>
                    <div>{order.username || order.userId}</div>
                    <div style={{ fontSize: 11, color: 'var(--meta)' }}>
                      {order.walletMemberId}
                    </div>
                  </td>
                  <td>
                    <div>
                      {order.provider.toUpperCase()} / {order.channelMethod}
                    </div>
                    {order.currency !== 'CNY' && (
                      <div style={{ fontSize: 11, color: 'var(--meta)' }}>
                        {formatForeignMinor(
                          order.originalAmountMinor,
                          order.currency,
                        )}
                      </div>
                    )}
                  </td>
                  <td className="tabular">
                    <div>{formatMicroCny(order.amountMicroCny)}</div>
                    {order.bonusMicroCny > 0 && (
                      <div style={{ fontSize: 11, color: 'var(--accent)' }}>
                        + 赠 {formatMicroCny(order.bonusMicroCny)}
                      </div>
                    )}
                    {(order.settledRefundMicroCny ?? 0) > 0 && (
                      <div style={{ fontSize: 11, color: 'var(--warn-text)' }}>
                        已退 {formatMicroCny(order.settledRefundMicroCny ?? 0)}
                        {getRemainingRefundableMicro(order) > 0
                          ? ` · 余 ${formatMicroCny(getRemainingRefundableMicro(order))}`
                          : ' · 已全退'}
                      </div>
                    )}
                  </td>
                  <td>
                    <code style={{ fontSize: 11.5 }}>
                      {order.externalTxnId || '—'}
                    </code>
                  </td>
                  <td>
                    <span
                      className={`pill ${
                        order.status === 'paid'
                          ? 'pill-success'
                          : order.status === 'disputed' || order.status === 'failed'
                            ? 'pill-danger'
                            : order.status === 'pending'
                              ? 'pill-warn'
                              : 'pill-neutral'
                      }`}
                    >
                      {STATUS_LABEL[order.status]}
                    </span>
                  </td>
                  <td style={{ fontSize: 12, color: 'var(--meta)' }}>
                    {formatTime(order.createdAt)}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {(order.status === 'pending' ||
                        order.status === 'expired') && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={syncingId === order.id}
                          onClick={() => void handleSyncOrder(order.id)}
                        >
                          <RefreshCw size={12} />
                          查单
                        </button>
                      )}
                      {(order.status === 'pending' ||
                        order.status === 'expired') && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            setReconcileTarget(order);
                            setReconcileTxnId(order.externalTxnId ?? '');
                            setReconcileNote('');
                          }}
                        >
                          <Wrench size={12} />
                          补单
                        </button>
                      )}
                      {canRefundOrder(order) && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            setRefundTarget(order);
                            setRefundKind('refund');
                            setRefundAmountYuan('');
                            setRefundReason('');
                          }}
                        >
                          <RotateCcw size={12} />
                          {(order.settledRefundMicroCny ?? 0) > 0
                            ? '继续冲正'
                            : '冲正'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Manual Reconcile Modal */}
      <Modal
        open={Boolean(reconcileTarget)}
        title="人工幂等补单（CAS 安全入账）"
        onClose={() => setReconcileTarget(null)}
        size="sm"
      >
        {reconcileTarget && (
          <form
            onSubmit={handleSubmitReconcile}
            style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
          >
            <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.6 }}>
              订单 <code>{reconcileTarget.id}</code> · 金额{' '}
              <strong>{formatMicroCny(reconcileTarget.amountMicroCny)}</strong>
              {reconcileTarget.bonusMicroCny > 0
                ? ` + 赠金 ${formatMicroCny(reconcileTarget.bonusMicroCny)}`
                : ''}
              。补单受 CAS 状态机与唯一外部单号索引保护，强制写入安全审计日志。
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                渠道外部交易单号（必填）
              </span>
              <input
                type="text"
                className="input"
                required
                value={reconcileTxnId}
                onChange={(e) => setReconcileTxnId(e.target.value)}
                placeholder="如支付宝/微信商户单号或 pi_..."
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>核验备注</span>
              <input
                type="text"
                className="input"
                value={reconcileNote}
                onChange={(e) => setReconcileNote(e.target.value)}
                placeholder="已核对支付后台收款回执"
              />
            </label>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setReconcileTarget(null)}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={reconciling}
              >
                {reconciling ? '提交补单中…' : '确认安全补单'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Refund / Dispute Reversal Modal */}
      <Modal
        open={Boolean(refundTarget)}
        title="订单退款 / 拒付逆向冲正"
        onClose={() => setRefundTarget(null)}
        size="sm"
      >
        {refundTarget && (
          <form
            onSubmit={handleSubmitRefund}
            style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
          >
            <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.6 }}>
              将对订单 <code>{refundTarget.id}</code> 执行原子逆向冲正，同事务扣回钱包余额与对应赠金，写入零和复式账本。当前剩余可退本金：
              <strong className="tabular">
                {formatMicroCny(getRemainingRefundableMicro(refundTarget))}
              </strong>
              。
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>冲正类型</span>
              <select
                className="input"
                value={refundKind}
                onChange={(e) =>
                  setRefundKind(e.target.value as PaymentRefundKind)
                }
              >
                <option value="refund">正常退款 (refund)</option>
                <option value="dispute">争议拒付 (dispute)</option>
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                本次退款本金（CNY，留空则退剩余全额）
              </span>
              <input
                type="number"
                step="0.01"
                min="0.01"
                max={(getRemainingRefundableMicro(refundTarget) / 1_000_000).toFixed(2)}
                className="input"
                value={refundAmountYuan}
                onChange={(e) => setRefundAmountYuan(e.target.value)}
                placeholder={`留空退全额 ${formatMicroCny(getRemainingRefundableMicro(refundTarget))}`}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>原因说明</span>
              <input
                type="text"
                className="input"
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="如：用户申请退款 / Stripe Chargeback"
              />
            </label>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setRefundTarget(null)}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-danger"
                disabled={refunding}
              >
                {refunding ? '冲正处理中…' : '确认执行冲正'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Payment Channels Config Modal */}
      <Modal
        open={configOpen}
        title="支付渠道配置（密钥 AES-256-GCM 密文落盘）"
        onClose={() => setConfigOpen(false)}
        size="lg"
      >
        {cfg && (
          <form
            onSubmit={handleSaveConfig}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <div
              style={{
                padding: 12,
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-soft)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong>易支付 (EPay)</strong>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={cfg.epay.enabled}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        epay: { ...cfg.epay, enabled: e.target.checked },
                      })
                    }
                  />
                  启用易支付
                </label>
              </div>
              <input
                type="url"
                className="input"
                value={cfg.epay.apiBaseUrl}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    epay: { ...cfg.epay, apiBaseUrl: e.target.value },
                  })
                }
                placeholder="易支付网关地址（如 https://pay.example.com）"
              />
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <input
                  type="text"
                  className="input"
                  value={cfg.epay.pid}
                  onChange={(e) =>
                    setCfg({ ...cfg, epay: { ...cfg.epay, pid: e.target.value } })
                  }
                  placeholder="商户 PID"
                />
                <input
                  type="password"
                  className="input"
                  value={epayKeyInput}
                  onChange={(e) => setEpayKeyInput(e.target.value)}
                  placeholder={
                    cfg.epay.hasKey
                      ? '密钥已加密存储（留空保持不变）'
                      : '输入商户密钥'
                  }
                />
              </div>
            </div>

            <div
              style={{
                padding: 12,
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-soft)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong>Stripe 国际卡</strong>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={cfg.stripe.enabled}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        stripe: { ...cfg.stripe, enabled: e.target.checked },
                      })
                    }
                  />
                  启用 Stripe
                </label>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <input
                  type="password"
                  className="input"
                  value={stripeSecretInput}
                  onChange={(e) => setStripeSecretInput(e.target.value)}
                  placeholder={
                    cfg.stripe.hasSecretKey
                      ? 'Secret Key 已加密存储（留空不变）'
                      : 'Stripe Secret Key (sk_...)'
                  }
                />
                <input
                  type="password"
                  className="input"
                  value={stripeWebhookInput}
                  onChange={(e) => setStripeWebhookInput(e.target.value)}
                  placeholder={
                    cfg.stripe.hasWebhookSecret
                      ? 'Webhook Secret 已加密存储（留空不变）'
                      : 'Webhook Signing Secret (whsec_...)'
                  }
                />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <select
                  className="input"
                  value={cfg.stripe.defaultCurrency.toUpperCase()}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      stripe: {
                        ...cfg.stripe,
                        defaultCurrency: e.target.value.toLowerCase(),
                      },
                    })
                  }
                  aria-label="Stripe 结算币种"
                >
                  {STRIPE_SUPPORTED_CURRENCIES.map((curr) => (
                    <option key={curr} value={curr}>
                      {curr}（2 位小数标准币种）
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  className="input"
                  min={100_000}
                  max={100_000_000}
                  step={10_000}
                  value={cfg.stripe.fxRateMicro}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      stripe: {
                        ...cfg.stripe,
                        fxRateMicro: Number(e.target.value) || 7_200_000,
                      },
                    })
                  }
                  placeholder="汇率微值（1 USD = 7200000）"
                />
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setConfigOpen(false)}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={savingCfg}
              >
                {savingCfg ? '加密保存中…' : '保存渠道配置'}
              </button>
            </div>
          </form>
        )}
      </Modal>
        </>
      )}
    </div>
  );
}
