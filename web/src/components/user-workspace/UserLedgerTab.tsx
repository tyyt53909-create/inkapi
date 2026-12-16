import {
  Coins,
  CreditCard,
  Download,
  Flame,
  Gift,
  LayoutGrid,
  Receipt,
  Sparkles,
  Wallet,
} from 'lucide-react';
import { useState } from 'react';
import {
  api,
  type CreditsSettings,
  type MeWalletSummary,
  type UserLedgerItemView,
} from '../../api';
import '../../styles/user-workspace-polish.css';
import { useSingleMerchant } from '../../single-merchant';
import { formatCreditsParts, formatTimeShort } from '../../utils/format';
import { useI18n } from '../../i18n';
import { SubscriptionPlansPanel } from '../subscriptions/SubscriptionPlansPanel';
import { SavingsTransparencyCard } from './SavingsTransparencyCard';
import {
  LEDGER_KIND_OPTIONS,
  getLedgerKindMeta,
  type LedgerFilterKind,
} from './user-workspace-helpers';

type BillingViewFocus = 'all' | 'plans' | 'topup' | 'ledger';

export interface UserLedgerTabProps {
  wallet: MeWalletSummary | null;
  ledgerItems: UserLedgerItemView[];
  ledgerTotal: number;
  ledgerPage: number;
  ledgerKind: LedgerFilterKind;
  ledgerLoading: boolean;
  isMobile: boolean;
  effectiveCredits: CreditsSettings;
  unitName: string;
  onChangeKind: (kind: LedgerFilterKind) => void;
  onChangePage: (page: number) => void;
  highlightedRequestId?: string | null;
  onClearHighlightedRequest?: () => void;
  onOpenRedeemModal: () => void;
  onOpenCashier?: (opts?: {
    orderKind?: 'topup' | 'plan';
    planCode?: string;
    defaultTab?: 'epay' | 'stripe' | 'card_key';
  }) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function UserLedgerTab(props: UserLedgerTabProps) {
  const { isEn, t } = useI18n();
  const single = useSingleMerchant();
  const [viewFocus, setViewFocus] = useState<BillingViewFocus>('all');
  const {
    wallet,
    ledgerItems,
    ledgerTotal,
    ledgerPage,
    ledgerKind,
    ledgerLoading,
    isMobile,
    effectiveCredits,
    unitName,
  } = props;

  const showMerchantCard = !single || (wallet !== null && wallet.earnedCny > 0);
  const perCny = effectiveCredits.perCny || 100;

  const handleExportLedger = (format: 'csv' | 'json') => {
    const url = api.buildMyLedgerExportUrl(format, {
      kind: ledgerKind === 'all' ? undefined : ledgerKind,
    });
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    props.onToast(`已开始导出 ${format.toUpperCase()} 账单流水`, 'success');
  };

  return (
    <div className="uwp-billing-page">
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">{t('workspace.ledger.title')}</h1>
          <p className="page-subtitle">{t('workspace.ledger.subtitle')}</p>
        </div>
        <div className="header-actions">
          {wallet && wallet.spendableCny !== null && props.onOpenCashier && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => props.onOpenCashier?.()}
            >
              <CreditCard size={14} strokeWidth={2} />
              {t('workspace.ledger.openCashierBtn')}
            </button>
          )}
          {wallet && wallet.spendableCny !== null && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onOpenRedeemModal}
            >
              <Gift size={14} strokeWidth={2} />
              {isEn ? t('workspace.ledger.redeemCodeBtn') : `兑换${unitName}`}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => handleExportLedger('csv')}
            disabled={ledgerTotal === 0}
          >
            <Download size={14} strokeWidth={1.7} />
            {isEn ? 'Export CSV' : '导出 CSV'}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => handleExportLedger('json')}
            disabled={ledgerTotal === 0}
          >
            <Download size={14} strokeWidth={1.7} />
            {isEn ? 'Export JSON' : '导出 JSON'}
          </button>
        </div>
      </div>

      {wallet && (
        <div className="uwp-billing-kpis">
          <div className="uwp-billing-kpi">
            <div className="uwp-billing-kpi-top">
              <div className="stat-label">{t('pricing.tracks.walletSpendable')}</div>
              <span className="uwp-billing-kpi-icon" aria-hidden="true">
                <Wallet size={14} strokeWidth={1.8} />
              </span>
            </div>
            <div className="stat-value tabular">
              {wallet.spendableCny !== null
                ? formatCreditsParts(wallet.spendableCny, effectiveCredits)
                    .primary
                : t('common.unlimited')}
            </div>
            <div className="stat-meta tabular">
              {wallet.spendableCny !== null
                ? `${isEn ? 'Approx. ' : '参考价 '}${
                    formatCreditsParts(wallet.spendableCny, effectiveCredits)
                      .secondary
                  }`
                : isEn
                  ? 'Permanent wallet · Never expires'
                  : '永久有效 · 永不过期'}
            </div>
          </div>

          <div className="uwp-billing-kpi">
            <div className="uwp-billing-kpi-top">
              <div className="stat-label">{t('workspace.overview.spentTotal')}</div>
              <span className="uwp-billing-kpi-icon" aria-hidden="true">
                <Flame size={14} strokeWidth={1.8} />
              </span>
            </div>
            <div className="stat-value tabular">
              {formatCreditsParts(wallet.usedCostCny, effectiveCredits).primary}
            </div>
            <div className="stat-meta tabular">
              {isEn ? 'Approx. ' : '参考价 '}
              {formatCreditsParts(wallet.usedCostCny, effectiveCredits).secondary}
            </div>
          </div>

          {showMerchantCard ? (
            <div className="uwp-billing-kpi">
              <div className="uwp-billing-kpi-top">
                <div className="stat-label">
                  {isEn ? 'Merchant Earnings' : '商家收益入账'}
                </div>
                <span className="uwp-billing-kpi-icon" aria-hidden="true">
                  <Coins size={14} strokeWidth={1.8} />
                </span>
              </div>
              <div className="stat-value tabular">
                {formatCreditsParts(wallet.earnedCny, effectiveCredits).primary}
              </div>
              <div className="stat-meta tabular">
                {isEn ? 'Approx. ' : '参考价 '}
                {formatCreditsParts(wallet.earnedCny, effectiveCredits).secondary}
              </div>
            </div>
          ) : (
            <div className="uwp-billing-kpi">
              <div className="uwp-billing-kpi-top">
                <div className="stat-label">
                  {isEn ? 'Credit Exchange Rate' : '计价换算锚点'}
                </div>
                <span className="uwp-billing-kpi-icon" aria-hidden="true">
                  <Coins size={14} strokeWidth={1.8} />
                </span>
              </div>
              <div className="stat-value tabular">
                {perCny} {unitName} / ¥1
              </div>
              <div className="stat-meta">
                {isEn
                  ? 'Zero hidden multiplier · Micro-CNY ledger'
                  : '零隐藏倍率 · 6 位微元复式精确记账'}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Quick view focus bar */}
      <nav className="uwp-billing-subnav" aria-label={isEn ? 'Billing sections' : '账单分节筛选'}>
        <div className="uwp-billing-subnav-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={viewFocus === 'all'}
            className={`uwp-billing-subnav-btn ${viewFocus === 'all' ? 'is-active' : ''}`}
            onClick={() => setViewFocus('all')}
          >
            <LayoutGrid size={13} />
            {isEn ? 'All' : '全部总览'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewFocus === 'plans'}
            className={`uwp-billing-subnav-btn ${viewFocus === 'plans' ? 'is-active' : ''}`}
            onClick={() => setViewFocus('plans')}
          >
            <Sparkles size={13} />
            {isEn ? 'Monthly Plans' : 'Coding 月卡'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewFocus === 'topup'}
            className={`uwp-billing-subnav-btn ${viewFocus === 'topup' ? 'is-active' : ''}`}
            onClick={() => setViewFocus('topup')}
          >
            <Wallet size={13} />
            {isEn ? 'Top-up Packs' : '按量充值包'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewFocus === 'ledger'}
            className={`uwp-billing-subnav-btn ${viewFocus === 'ledger' ? 'is-active' : ''}`}
            onClick={() => setViewFocus('ledger')}
          >
            <Receipt size={13} />
            {isEn ? `Ledger (${ledgerTotal})` : `变动明细 (${ledgerTotal})`}
          </button>
        </div>
      </nav>

      {viewFocus !== 'ledger' && (
        <SubscriptionPlansPanel
          sectionFilter={
            viewFocus === 'plans'
              ? 'plans'
              : viewFocus === 'topup'
                ? 'topup'
                : 'all'
          }
          onSelectPlanForCheckout={(plan) =>
            props.onOpenCashier?.({ orderKind: 'plan', planCode: plan.code })
          }
          onSelectTopupTier={(tier) =>
            props.onOpenCashier?.({ orderKind: 'topup', planCode: tier.id })
          }
        />
      )}

      {viewFocus === 'all' && (
        <SavingsTransparencyCard
          effectiveCredits={effectiveCredits}
          compact={true}
        />
      )}

      {(viewFocus === 'all' || viewFocus === 'ledger') && (
        <div className="card uwp-ledger-card">
          <div className="uwp-ledger-head">
            <div className="uwp-ledger-heading">
              <span className="uwp-icon-chip" aria-hidden="true">
                <Wallet size={16} strokeWidth={1.7} />
              </span>
              <h2 className="section-title">{unitName}变动明细</h2>
              <span className="uwp-count-pill">共 {ledgerTotal} 笔</span>
            </div>
          </div>

          <div className="uwp-ledger-filterbar">
            <span className="uwp-filter-label">账目类型</span>
            <div
              className="uwp-filter-chips"
              role="radiogroup"
              aria-label="按账目类型筛选"
            >
              {LEDGER_KIND_OPTIONS.map((opt) => {
                const active = ledgerKind === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`uwp-filter-chip ${active ? 'is-active' : ''}`}
                    onClick={() => props.onChangeKind(opt.value)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            {props.highlightedRequestId && (
              <span
                className="pill pill-accent"
                style={{ gap: 6, marginLeft: 'auto' }}
              >
                关联单号：
                <span className="mono">{props.highlightedRequestId}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ minHeight: 22, padding: '0 4px' }}
                  onClick={() => props.onClearHighlightedRequest?.()}
                >
                  清除
                </button>
              </span>
            )}
          </div>

          {ledgerLoading && ledgerItems.length === 0 ? (
            <div className="uwp-ledger-state">
              <div className="skeleton" style={{ height: 96 }} />
            </div>
          ) : ledgerItems.length === 0 ? (
            <div className="empty-state uwp-ledger-state">
              <Wallet size={26} strokeWidth={1.5} color="var(--meta)" />
              <span style={{ fontWeight: 500, color: 'var(--fg-2)' }}>
                {isEn ? 'No ledger records yet' : '暂无账单流水'}
              </span>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                {isEn
                  ? 'Every top-up, plan deduction, or API charge will be recorded here.'
                  : '发起首笔模型调用、兑换积分或购买充值包后，复式账本明细将实时记录在此。'}
              </span>
            </div>
          ) : isMobile ? (
          <div className="uwp-ledger-mobile tabular">
            {ledgerItems.map((entry) => {
              const isPos = entry.amountCny > 0;
              const absParts = formatCreditsParts(
                Math.abs(entry.amountCny),
                effectiveCredits,
              );
              const { label: kindLabel, cls: kindClass } = getLedgerKindMeta(
                entry.kind,
              );
              const summaryText =
                entry.note ||
                (entry.merchantName
                  ? `商家 · ${entry.merchantName}`
                  : entry.requestModel
                    ? `调用 ${entry.requestModel}`
                    : entry.requestId || '—');
              return (
                <div key={entry.id} className="uwp-ledger-mobile-item">
                  <div className="uwp-ledger-mobile-top">
                    <span className={`pill pill-xs uwp-kind-tag ${kindClass}`}>
                      {kindLabel}
                    </span>
                    <div className="uwp-ledger-mobile-amount">
                      <span
                        className={`uwp-amount ${
                          entry.amountCny === 0
                            ? 'is-zero'
                            : isPos
                              ? 'is-pos'
                              : ''
                        }`}
                      >
                        {entry.amountCny === 0
                          ? absParts.primary
                          : `${isPos ? '+' : '-'}${absParts.primary}`}
                      </span>
                      {entry.amountCny !== 0 && (
                        <span className="uwp-amount-sub">
                          {isPos ? '+' : '-'}
                          {absParts.secondary}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="uwp-ledger-note">{summaryText}</div>
                  <div className="uwp-ledger-mobile-time">
                    {formatTimeShort(entry.createdAt)}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="uwp-ledger-table-wrap">
            <table className="uwp-ledger-table tabular">
              <thead>
                <tr>
                  <th scope="col">时间</th>
                  <th scope="col">类型</th>
                  <th scope="col">说明</th>
                  <th scope="col">变动（{unitName}）</th>
                </tr>
              </thead>
              <tbody>
                {ledgerItems.map((entry) => {
                  const isHighlighted = Boolean(
                    props.highlightedRequestId &&
                      entry.requestId === props.highlightedRequestId,
                  );
                  const isPos = entry.amountCny > 0;
                  const absParts = formatCreditsParts(
                    Math.abs(entry.amountCny),
                    effectiveCredits,
                  );
                  const { label: kindLabel, cls: kindClass } =
                    getLedgerKindMeta(entry.kind);
                  const summaryText =
                    entry.note ||
                    (entry.merchantName
                      ? `商家 · ${entry.merchantName}`
                      : entry.requestModel
                        ? `调用 ${entry.requestModel}`
                        : entry.requestId || '—');
                  return (
                    <tr
                      key={entry.id}
                      style={
                        isHighlighted
                          ? { background: 'var(--accent-bg)' }
                          : undefined
                      }
                    >
                      <td className="uwp-ledger-time">
                        {formatTimeShort(entry.createdAt)}
                      </td>
                      <td>
                        <span
                          className={`pill pill-xs uwp-kind-tag ${kindClass}`}
                        >
                          {kindLabel}
                        </span>
                      </td>
                      <td className="uwp-ledger-note">{summaryText}</td>
                      <td>
                        <span
                          className={`uwp-amount ${
                            entry.amountCny === 0
                              ? 'is-zero'
                              : isPos
                                ? 'is-pos'
                                : ''
                          }`}
                        >
                          {entry.amountCny === 0
                            ? absParts.primary
                            : `${isPos ? '+' : '-'}${absParts.primary}`}
                        </span>
                        {entry.amountCny !== 0 && (
                          <span className="uwp-amount-sub">
                            {isPos ? '+' : '-'}
                            {absParts.secondary}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {ledgerTotal > 30 && (
          <div className="ws-pagination uwp-ledger-pagination tabular">
            <span className="stat-meta" style={{ margin: 0 }}>
              共 {ledgerTotal} 条
            </span>
            <div className="flex-inline-wrap" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={ledgerPage === 0 || ledgerLoading}
                onClick={() => props.onChangePage(Math.max(0, ledgerPage - 1))}
              >
                上一页
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={(ledgerPage + 1) * 30 >= ledgerTotal || ledgerLoading}
                onClick={() => props.onChangePage(ledgerPage + 1)}
              >
                下一页
              </button>
            </div>
          </div>
        )}
      </div>
      )}
    </div>
  );
}
