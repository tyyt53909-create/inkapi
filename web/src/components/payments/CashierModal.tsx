import {
  AlertCircle,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  HelpCircle,
  KeyRound,
  QrCode,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  paymentsApi,
  type CodingPlanOfferView,
  type CreateOrderResponse,
  type PaygTopupTierView,
  type PaymentConfigResponse,
  type PaymentOrderKind,
} from '../../api/payments-api';
import { formatApiError } from '../../api/http';
import { useI18n } from '../../i18n';
import { Modal, SegmentedControl } from '../UiPrimitives';

export interface CashierModalProps {
  open: boolean;
  onClose: () => void;
  onBalanceUpdated?: () => void;
  defaultTab?: 'epay' | 'stripe' | 'card_key';
  initialOrderKind?: PaymentOrderKind;
  initialPlanCode?: string;
  initialConfig?: PaymentConfigResponse | null;
}

type CashierTab = 'epay' | 'stripe' | 'card_key';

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

function formatMicroToCny(micro: number): string {
  const yuan = micro / 1_000_000;
  return Number.isInteger(yuan) ? String(yuan) : yuan.toFixed(2);
}

function getCurrencyDecimals(currency: string): number {
  const upper = currency.trim().toUpperCase();
  return STRIPE_CURRENCY_EXPONENTS[upper] ?? 2;
}

function formatForeignMinor(minor: number, currency: string): string {
  const upper = currency.trim().toUpperCase();
  const decimals = getCurrencyDecimals(upper);
  const scale = 10 ** decimals;
  return `${upper} ${(minor / scale).toFixed(decimals)}`;
}

function estimateForeignMinor(
  amountMicroCny: number,
  fxRateMicro: number,
  currency: string,
): number | null {
  const upper = currency.trim().toUpperCase();
  if (
    !Object.prototype.hasOwnProperty.call(STRIPE_CURRENCY_EXPONENTS, upper) ||
    !Number.isFinite(amountMicroCny) ||
    amountMicroCny <= 0 ||
    !Number.isFinite(fxRateMicro) ||
    fxRateMicro <= 0
  ) {
    return null;
  }
  const decimals = STRIPE_CURRENCY_EXPONENTS[upper]!;
  const scale = 10 ** decimals;
  const minor = Math.round((amountMicroCny * scale) / fxRateMicro);
  return minor > 0 ? minor : null;
}

function toSafePaymentHttpUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith('//')) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function CashierModal(props: CashierModalProps) {
  const { isEn, t } = useI18n();
  const [tab, setTab] = useState<CashierTab>(props.defaultTab ?? 'epay');
  const [orderKind, setOrderKind] = useState<PaymentOrderKind>(
    props.initialOrderKind ?? 'topup',
  );
  const [config, setConfig] = useState<PaymentConfigResponse | null>(
    props.initialConfig ?? null,
  );
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [configError, setConfigError] = useState('');

  const [selectedTierId, setSelectedTierId] = useState<string>('topup_100');
  const [selectedPlanId, setSelectedPlanId] = useState<string>('plan_coding_pro');
  const [epayMethod, setEpayMethod] = useState<'alipay' | 'wechat'>('alipay');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [activeOrder, setActiveOrder] = useState<CreateOrderResponse | null>(
    null,
  );
  const [checkingOrder, setCheckingOrder] = useState(false);
  const [orderNotice, setOrderNotice] = useState('');

  // Card-key redeem state
  const [cardCode, setCardCode] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemSuccess, setRedeemSuccess] = useState('');
  const [redeemError, setRedeemError] = useState('');

  // Self-service order recovery state
  const [showRecovery, setShowRecovery] = useState(false);
  const [recoveryOrderId, setRecoveryOrderId] = useState('');
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [checkingRecovery, setCheckingRecovery] = useState(false);

  const loadConfig = useCallback(async () => {
    setLoadingConfig(true);
    setConfigError('');
    try {
      const res = await paymentsApi.getConfig();
      setConfig(res);
      if (res.providers.epay.methods.length > 0) {
        setEpayMethod(res.providers.epay.methods[0]!);
      }
      if (!res.providers.epay.enabled && res.providers.stripe.enabled) {
        setTab('stripe');
      } else if (
        !res.providers.epay.enabled &&
        !res.providers.stripe.enabled
      ) {
        setTab('card_key');
      }
    } catch (err) {
      setConfigError(formatApiError(err, '加载收银台配置失败'));
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  useEffect(() => {
    if (!props.open) return;
    if (props.defaultTab) setTab(props.defaultTab);
    if (props.initialOrderKind) {
      setOrderKind(props.initialOrderKind);
    } else {
      setOrderKind('topup');
    }
    if (props.initialPlanCode) {
      if (props.initialOrderKind === 'plan') {
        setSelectedPlanId(props.initialPlanCode);
      } else {
        setSelectedTierId(props.initialPlanCode);
      }
    }
    setActiveOrder(null);
    setSubmitError('');
    setOrderNotice('');
    setRedeemError('');
    setRedeemSuccess('');
    setRecoveryMessage('');
    setRecoveryError('');
    void loadConfig();
  }, [
    props.open,
    props.defaultTab,
    props.initialOrderKind,
    props.initialPlanCode,
    loadConfig,
  ]);

  const visibleTiers = useMemo<PaygTopupTierView[]>(() => {
    if (!config) return [];
    if (tab === 'stripe') {
      return config.tiers.filter((t) => t.supportedProviders.includes('stripe'));
    }
    return config.tiers.filter((t) => t.supportedProviders.includes('epay'));
  }, [config, tab]);

  useEffect(() => {
    if (visibleTiers.length === 0) return;
    const stillValid = visibleTiers.some(
      (t) =>
        t.id === selectedTierId &&
        !(t.id === 'topup_newcomer_9_9' && config && !config.newcomerEligible),
    );
    if (!stillValid) {
      const preferred =
        visibleTiers.find(
          (t) =>
            !(
              t.id === 'topup_newcomer_9_9' &&
              config &&
              !config.newcomerEligible
            ),
        ) ?? visibleTiers[0]!;
      setSelectedTierId(preferred.id);
    }
  }, [visibleTiers, selectedTierId, config]);

  const selectedTier = useMemo(
    () => visibleTiers.find((t) => t.id === selectedTierId) ?? visibleTiers[0],
    [visibleTiers, selectedTierId],
  );

  const visiblePlans = useMemo<CodingPlanOfferView[]>(() => {
    if (!config) return [];
    if (tab === 'stripe') {
      return config.plans.filter((p) => p.supportedProviders.includes('stripe'));
    }
    return config.plans.filter((p) => p.supportedProviders.includes('epay'));
  }, [config, tab]);

  const selectedPlan = useMemo(
    () => visiblePlans.find((p) => p.id === selectedPlanId) ?? visiblePlans[0],
    [visiblePlans, selectedPlanId],
  );

  const handleCreateOrder = async () => {
    const planCode =
      orderKind === 'plan' ? selectedPlan?.id : selectedTier?.id;
    if (!planCode || (tab !== 'epay' && tab !== 'stripe')) return;
    setSubmitting(true);
    setSubmitError('');
    setOrderNotice('');
    try {
      const resolvedProvider =
        tab === 'stripe'
          ? 'stripe'
          : epayMethod === 'alipay' && config?.providers.alipayOfficial?.enabled
            ? 'alipay_official'
            : epayMethod === 'wechat' && config?.providers.wechatOfficial?.enabled
              ? 'wechat_official'
              : 'epay';
      const res = await paymentsApi.createOrder({
        provider: resolvedProvider,
        channelMethod: tab === 'epay' ? epayMethod : 'card',
        orderKind,
        planCode,
      });
      setActiveOrder(res);
      setRecoveryOrderId(res.order.id);
    } catch (err) {
      setSubmitError(formatApiError(err, '创建支付订单失败'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCheckActiveOrder = async () => {
    if (!activeOrder) return;
    setCheckingOrder(true);
    setSubmitError('');
    setOrderNotice('');
    try {
      const res = await paymentsApi.checkMyOrder(activeOrder.order.id);
      setActiveOrder((prev) => (prev ? { ...prev, order: res.order } : prev));
      if (res.order.status === 'paid') {
        if (res.order.orderKind === 'plan') {
          setOrderNotice('已收到付款回执，Coding 周期月卡已自动开通生效。');
        } else {
          const totalCredits = Math.round(
            (res.order.paidAmountMicroCny + res.order.bonusMicroCny) / 10_000,
          );
          setOrderNotice(
            `已收到付款回执，${totalCredits.toLocaleString()} 积分已记入你的永久钱包。`,
          );
        }
        props.onBalanceUpdated?.();
      } else {
        setOrderNotice(
          '上游尚未返回成功状态。若已完成付款，请稍候数秒再次核验或联系管理员补单。',
        );
      }
    } catch (err) {
      setSubmitError(formatApiError(err, '核验订单状态失败'));
    } finally {
      setCheckingOrder(false);
    }
  };

  const handleRedeemSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = cardCode.trim();
    if (!cleaned) {
      setRedeemError(
        '卡密格式不完整，请检查是否多带了空格或漏掉了末尾字符。',
      );
      return;
    }
    setRedeeming(true);
    setRedeemError('');
    setRedeemSuccess('');
    try {
      const res = await paymentsApi.redeemCardKey(cleaned);
      const credits = Math.round(res.creditCny * 100);
      const balanceCredits =
        res.wallet.spendableCny !== null
          ? Math.round(res.wallet.spendableCny * 100).toLocaleString()
          : '不限额';
      setRedeemSuccess(
        `兑换成功，已入账 ${credits.toLocaleString()} 积分（等值 ¥${res.creditCny.toFixed(2)}），当前钱包可用余额 ${balanceCredits} 积分。`,
      );
      setCardCode('');
      props.onBalanceUpdated?.();
    } catch (err) {
      setRedeemError(formatApiError(err, '卡密核验失败'));
    } finally {
      setRedeeming(false);
    }
  };

  const handleSelfRecoveryCheck = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = recoveryOrderId.trim();
    if (!trimmed) {
      setRecoveryError('请输入站内商户订单号');
      return;
    }
    setCheckingRecovery(true);
    setRecoveryError('');
    setRecoveryMessage('');
    try {
      const res = await paymentsApi.checkMyOrder(trimmed);
      if (res.settled || res.order.status === 'paid') {
        setRecoveryMessage('已补齐回执，积分已为你记入永久钱包。');
        props.onBalanceUpdated?.();
      } else {
        setRecoveryMessage(
          '上游尚未返回成功状态。如果你确定手机端已扣款，请保留凭证走第二步人工核验。',
        );
      }
    } catch (err) {
      setRecoveryError(formatApiError(err, '核验订单失败'));
    } finally {
      setCheckingRecovery(false);
    }
  };

  const tabOptions: Array<{ value: CashierTab; label: string }> = [
    { value: 'epay', label: t('cashier.tabs.epay') },
    { value: 'stripe', label: t('cashier.tabs.stripe') },
    { value: 'card_key', label: t('cashier.tabs.card_key') },
  ];

  const isEpayEnabled = Boolean(
    config?.providers.epay.enabled ||
      config?.providers.alipayOfficial?.enabled ||
      config?.providers.wechatOfficial?.enabled,
  );
  const isStripeEnabled = Boolean(config?.providers.stripe.enabled);

  return (
    <Modal
      open={props.open}
      title={t('cashier.modalTitle')}
      onClose={props.onClose}
      size="lg"
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
          color: 'var(--fg)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            padding: '10px 14px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--surface-subtle)',
            border: '1px solid var(--border-soft)',
          }}
        >
          <div style={{ fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.5 }}>
            {t('cashier.modalSubtitle')}
          </div>
          <span
            className="pill"
            style={{
              background: 'var(--accent-bg)',
              color: 'var(--accent)',
              borderColor: 'var(--accent-border)',
              fontWeight: 600,
              whiteSpace: 'nowrap',
            }}
          >
            <ShieldCheck size={13} strokeWidth={1.8} />
            {t('pricing.anchorPill')}
          </span>
        </div>

        <SegmentedControl
          options={tabOptions}
          value={tab}
          onChange={(next) => {
            setTab(next);
            setSubmitError('');
            setOrderNotice('');
          }}
          ariaLabel={t('cashier.payMethodLabel')}
          fullWidth
        />

        {loadingConfig && !config && (
          <div style={{ padding: '20px 0', textAlign: 'center', color: 'var(--meta)' }}>
            {t('cashier.loadingConfig')}
          </div>
        )}

        {configError && (
          <div
            style={{
              padding: '10px 12px',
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
            <AlertCircle size={15} />
            <span>{configError}</span>
          </div>
        )}

        {(tab === 'epay' || tab === 'stripe') && config && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.6 }}>
              {tab === 'epay'
                ? isEn
                  ? 'Supports Alipay and WeChat Pay QR checkout. Settled in micro-CNY upon verified callback (typically 3–5 seconds).'
                  : '支持支付宝与微信扫码。支付完成后由服务端原报文验签并按实付微元自动入账，一般 3–5 秒到账。'
                : t('cashier.stripeNote')}
            </div>

            {tab === 'epay' && !isEpayEnabled && (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--warn-soft)',
                  border: '1px solid var(--warn-border)',
                  color: 'var(--warn-text)',
                  fontSize: 13,
                }}
              >
                {t('cashier.providerDisabled')}
              </div>
            )}

            {tab === 'stripe' && !isStripeEnabled && (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--warn-soft)',
                  border: '1px solid var(--warn-border)',
                  color: 'var(--warn-text)',
                  fontSize: 13,
                }}
              >
                {t('cashier.providerDisabled')}
              </div>
            )}

            {tab === 'epay' && isEpayEnabled && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {config.providers.epay.methods.map((m) => {
                  const active = epayMethod === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      className={`btn ${active ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setEpayMethod(m)}
                    >
                      <QrCode size={14} />
                      {m === 'alipay'
                        ? t('cashier.epayMethods.alipay')
                        : t('cashier.epayMethods.wechat')}
                    </button>
                  );
                })}
              </div>
            )}

            <SegmentedControl
              options={[
                { value: 'topup' as const, label: t('cashier.orderKinds.topup') },
                { value: 'plan' as const, label: t('cashier.orderKinds.coding_plan') },
              ]}
              value={orderKind}
              onChange={(next) => {
                setOrderKind(next);
                setActiveOrder(null);
                setSubmitError('');
                setOrderNotice('');
              }}
              ariaLabel={t('cashier.orderKindLabel')}
            />

            {orderKind === 'plan' ? (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))',
                  gap: 10,
                }}
              >
                {visiblePlans.map((plan) => {
                  const active = selectedPlan?.id === plan.id;
                  return (
                    <button
                      key={plan.id}
                      type="button"
                      onClick={() => setSelectedPlanId(plan.id)}
                      style={{
                        textAlign: 'left',
                        padding: '12px 13px',
                        borderRadius: 'var(--radius-md)',
                        border: `1px solid ${active ? 'var(--accent)' : 'var(--border-soft)'}`,
                        background: active ? 'var(--accent-bg)' : 'var(--bg)',
                        color: 'var(--fg)',
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                        }}
                      >
                        <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                          {plan.name}
                        </span>
                        {plan.badge && (
                          <span
                            style={{
                              fontSize: 10.5,
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'var(--accent-soft)',
                              color: 'var(--accent)',
                              fontWeight: 600,
                            }}
                          >
                            {plan.badge}
                          </span>
                        )}
                      </div>
                      <div
                        className="tabular"
                        style={{
                          fontFamily: 'var(--font-display)',
                          fontSize: 20,
                          fontWeight: 700,
                        }}
                      >
                        ¥{formatMicroToCny(plan.priceMicroCny)}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--fg-2)' }}>
                        有效期 {plan.durationDays} 天 · 支付后即时激活
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
                  gap: 10,
                }}
              >
                {visibleTiers.map((tier) => {
                  const lockedNewcomer =
                    tier.id === 'topup_newcomer_9_9' && !config.newcomerEligible;
                  const active = selectedTier?.id === tier.id;
                  return (
                    <button
                      key={tier.id}
                      type="button"
                      disabled={lockedNewcomer}
                      onClick={() => setSelectedTierId(tier.id)}
                      style={{
                        textAlign: 'left',
                        padding: '12px 13px',
                        borderRadius: 'var(--radius-md)',
                        border: `1px solid ${active ? 'var(--accent)' : 'var(--border-soft)'}`,
                        background: active ? 'var(--accent-bg)' : 'var(--bg)',
                        color: 'var(--fg)',
                        cursor: lockedNewcomer ? 'not-allowed' : 'pointer',
                        opacity: lockedNewcomer ? 0.52 : 1,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                        transition: 'border-color 140ms ease, background 140ms ease',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                        }}
                      >
                        <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                          {tier.name}
                        </span>
                        {tier.badge && (
                          <span
                            style={{
                              fontSize: 10.5,
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'var(--accent-soft)',
                              color: 'var(--accent)',
                              fontWeight: 600,
                            }}
                          >
                            {tier.badge}
                          </span>
                        )}
                      </div>
                      <div
                        className="tabular"
                        style={{
                          fontFamily: 'var(--font-display)',
                          fontSize: 20,
                          fontWeight: 700,
                        }}
                      >
                        ¥{formatMicroToCny(tier.amountMicroCny)}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--fg-2)' }}>
                        得 {tier.totalCredits.toLocaleString()} 积分
                        {tier.bonusCredits > 0
                          ? `（含赠 ${tier.bonusCredits.toLocaleString()}）`
                          : ''}
                      </div>
                      {lockedNewcomer && (
                        <div style={{ fontSize: 11, color: 'var(--meta)' }}>
                          仅限首次在线充值购买
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {(orderKind === 'topup' ? selectedTier : selectedPlan) && (
              <div
                style={{
                  padding: '10px 13px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--surface)',
                  border: '1px solid var(--border-soft)',
                  fontSize: 12.5,
                  color: 'var(--fg-2)',
                  lineHeight: 1.6,
                }}
              >
                <div>
                  {orderKind === 'plan'
                    ? `月卡开通后直接激活 5h / 日 / 月三层滚动算力池（不重复入账永久钱包），额度耗尽自动回退永久余额零断流。`
                    : selectedTier?.highlightNote}
                </div>
                {tab === 'stripe' && (() => {
                  const selectedMicro =
                    orderKind === 'plan'
                      ? (selectedPlan?.priceMicroCny ?? 0)
                      : (selectedTier?.amountMicroCny ?? 0);
                  const stripeCurr =
                    config.providers.stripe.currency.toUpperCase();
                  const estMinor =
                    stripeCurr !== 'CNY'
                      ? estimateForeignMinor(
                          selectedMicro,
                          config.providers.stripe.fxRateMicro,
                          stripeCurr,
                        )
                      : null;
                  return (
                    <div style={{ marginTop: 4, color: 'var(--meta)' }}>
                      结算说明：下单锁定汇率（1 {stripeCurr} ={' '}
                      {(config.providers.stripe.fxRateMicro / 1_000_000).toFixed(2)}{' '}
                      CNY）
                      {estMinor !== null
                        ? `，当前预计实付 ${formatForeignMinor(estMinor, stripeCurr)}`
                        : ''}
                      ；退款或拒付按锁定汇率零汇差冲正。
                    </div>
                  );
                })()}
              </div>
            )}

            {submitError && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--danger-soft)',
                  border: '1px solid var(--danger-border)',
                  color: 'var(--danger-text)',
                  fontSize: 13,
                }}
              >
                {submitError}
              </div>
            )}

            {orderNotice && (
              <div
                style={{
                  padding: '10px 12px',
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
                <span>{orderNotice}</span>
              </div>
            )}

            {activeOrder && (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--surface-subtle)',
                  border: '1px solid var(--border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ fontSize: 13, fontWeight: 600 }}>
                    订单号：<code className="tabular">{activeOrder.order.id}</code>
                  </span>
                  <span className="pill">
                    状态：{activeOrder.order.status === 'paid' ? '已入账' : '待支付'}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
                  应付：¥{formatMicroToCny(activeOrder.order.amountMicroCny)}
                  {activeOrder.order.currency !== 'CNY'
                    ? `（锁定原币种 ${formatForeignMinor(
                        activeOrder.order.originalAmountMinor,
                        activeOrder.order.currency,
                      )}）`
                    : ''}
                  。请按精确金额付款，实付金额与订单一致后自动入账。
                </div>
                {(() => {
                  const safeCheckoutUrl = toSafePaymentHttpUrl(
                    activeOrder.checkout.checkoutUrl,
                  );
                  const safeQrCodeUrl = toSafePaymentHttpUrl(
                    activeOrder.checkout.qrCodeUrl,
                  );
                  const hadUnsafeUrl =
                    (Boolean(activeOrder.checkout.checkoutUrl) && !safeCheckoutUrl) ||
                    (Boolean(activeOrder.checkout.qrCodeUrl) && !safeQrCodeUrl);
                  return (
                    <>
                      {hadUnsafeUrl && (
                        <div style={{ fontSize: 12, color: 'var(--danger-text)' }}>
                          检测到非 http(s) 协议的支付链接，前端已安全拦截。
                        </div>
                      )}
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        {safeCheckoutUrl && (
                          <a
                            href={safeCheckoutUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn btn-primary"
                          >
                            <ExternalLink size={14} />
                            打开支付页面
                          </a>
                        )}
                        {safeQrCodeUrl && safeQrCodeUrl !== safeCheckoutUrl && (
                          <a
                            href={safeQrCodeUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn btn-secondary"
                          >
                            <QrCode size={14} />
                            打开扫码页
                          </a>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={checkingOrder}
                          onClick={() => void handleCheckActiveOrder()}
                        >
                          <RefreshCw size={14} />
                          {checkingOrder ? '核验中…' : '我已完成付款，核验入账'}
                        </button>
                      </div>
                    </>
                  );
                })()}
              </div>
            )}

            <div className="modal-footer" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={props.onClose}
              >
                {t('common.close')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={
                  submitting ||
                  (orderKind === 'plan' ? !selectedPlan : !selectedTier) ||
                  (tab === 'epay' && !isEpayEnabled) ||
                  (tab === 'stripe' && !isStripeEnabled)
                }
                onClick={() => void handleCreateOrder()}
              >
                {tab === 'epay' ? <QrCode size={14} /> : <CreditCard size={14} />}
                {submitting ? t('cashier.creatingOrder') : t('cashier.payButton')}
              </button>
            </div>
          </div>
        )}

        {tab === 'card_key' && (
          <form
            onSubmit={handleRedeemSubmit}
            style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
          >
            {config?.externalShop?.enabled &&
              toSafePaymentHttpUrl(config.externalShop.shopUrl) && (
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.5 }}>
                    <div style={{ fontWeight: 600, color: 'var(--fg)' }}>
                      {config.externalShop.shopName || '合作发卡小店'}
                    </div>
                    <div>
                      {config.externalShop.guideText ||
                        '前往小店自助购买卡密后，复制回下方输入框核销即可秒到账。'}
                    </div>
                  </div>
                  <a
                    href={toSafePaymentHttpUrl(config.externalShop.shopUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-primary btn-sm"
                  >
                    <ExternalLink size={13} />
                    去小店购卡
                  </a>
                </div>
              )}

            <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.6 }}>
              {isEn
                ? 'Supports official >=128-bit high-entropy redeem codes. Verified by SHA-256 hash only; plaintext codes are never stored.'
                : '支持站点官方发放或合作发卡渠道购入的 >=128-bit 高熵安全卡密。服务端仅校验 SHA-256 哈希，不保存明文卡密。'}
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                {t('cashier.cardKey.label')}
              </span>
              <input
                type="text"
                className="input"
                value={cardCode}
                onChange={(e) => setCardCode(e.target.value.toUpperCase())}
                placeholder={t('cashier.cardKey.placeholder')}
                maxLength={64}
              />
            </label>
            <div style={{ fontSize: 12, color: 'var(--meta)', lineHeight: 1.5 }}>
              {isEn
                ? 'Security note: repeated invalid attempts trigger a short cooldown. Code redemptions do not generate referral commissions.'
                : '安全提示：连续输错卡密将触发短时冷却限流，防止脚本暴力枚举。卡密兑换入账不产生邀请返佣。'}
            </div>
            {redeemError && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--danger-soft)',
                  border: '1px solid var(--danger-border)',
                  color: 'var(--danger-text)',
                  fontSize: 13,
                }}
              >
                {redeemError}
              </div>
            )}
            {redeemSuccess && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--success-soft)',
                  border: '1px solid var(--success-border)',
                  color: 'var(--success-text)',
                  fontSize: 13,
                }}
              >
                {redeemSuccess}
              </div>
            )}
            <div className="modal-footer" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={props.onClose}
              >
                {t('common.close')}
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={redeeming}
              >
                <KeyRound size={14} />
                {redeeming
                  ? t('cashier.cardKey.submitting')
                  : t('cashier.cardKey.submit')}
              </button>
            </div>
          </form>
        )}

        {/* Order recovery & dropped-order self-check */}
        <div
          style={{
            borderTop: '1px solid var(--border-soft)',
            paddingTop: 12,
          }}
        >
          <button
            type="button"
            className="btn btn-ghost"
            style={{ padding: '4px 6px', fontSize: 12.5, color: 'var(--accent)' }}
            onClick={() => setShowRecovery((v) => !v)}
          >
            <HelpCircle size={14} />
            {t('cashier.recovery.toggle')}
          </button>

          {showRecovery && (
            <div
              style={{
                marginTop: 10,
                padding: '12px 14px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--surface)',
                border: '1px solid var(--border-soft)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                {t('cashier.recovery.title')}
              </div>
              <form
                onSubmit={handleSelfRecoveryCheck}
                style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}
              >
                <input
                  type="text"
                  className="input"
                  style={{ flex: '1 1 220px' }}
                  value={recoveryOrderId}
                  onChange={(e) => setRecoveryOrderId(e.target.value)}
                  placeholder={t('cashier.recovery.orderIdPlaceholder')}
                />
                <button
                  type="submit"
                  className="btn btn-secondary"
                  disabled={checkingRecovery}
                >
                  <RefreshCw size={14} />
                  {checkingRecovery
                    ? t('cashier.recovery.submitting')
                    : t('cashier.recovery.submit')}
                </button>
              </form>
              {recoveryMessage && (
                <div style={{ fontSize: 12.5, color: 'var(--success-text)' }}>
                  {recoveryMessage}
                </div>
              )}
              {recoveryError && (
                <div style={{ fontSize: 12.5, color: 'var(--danger-text)' }}>
                  {recoveryError}
                </div>
              )}
              <div style={{ fontSize: 12, color: 'var(--meta)', lineHeight: 1.6 }}>
                {t('cashier.recovery.helper')}
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
