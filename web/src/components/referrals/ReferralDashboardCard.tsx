import { Check, Copy, Gift, ShieldCheck, Users } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatApiError } from '../../api/http';
import {
  oauthReferralApi,
  type MyReferralsResponse,
  type ReferralRewardItem,
} from '../../api/oauth-referral-api';
import { useI18n } from '../../i18n';
import { formatTimeShort } from '../../utils/format';
import '../../styles/phase2a-pricing.css';

export interface ReferralDashboardCardProps {
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
  initialData?: MyReferralsResponse | null;
}

function formatMicroCnyToCredits(microCny: number, unitLabel: string): string {
  const credits = microCny / 10_000;
  return `${credits.toLocaleString('en-US', {
    minimumFractionDigits: credits % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })} ${unitLabel}`;
}

function formatMicroCnyToYuan(microCny: number): string {
  return `¥${(microCny / 1_000_000).toFixed(2)}`;
}

function renderRewardStatusPill(
  status: ReferralRewardItem['status'],
  isEn: boolean,
) {
  switch (status) {
    case 'settled':
      return (
        <span className="pill pill-success pill-xs">
          {isEn ? 'Settled' : '已解冻入账'}
        </span>
      );
    case 'reversed':
      return (
        <span className="pill pill-danger pill-xs">
          {isEn ? 'Reversed' : '已逆向冲正'}
        </span>
      );
    case 'canceled':
      return (
        <span className="pill pill-neutral pill-xs">
          {isEn ? 'Canceled' : '已作废'}
        </span>
      );
    default:
      return (
        <span className="pill pill-warn pill-xs">
          {isEn ? 'Pending Unlock' : '冻结期中'}
        </span>
      );
  }
}

export function ReferralDashboardCard(props: ReferralDashboardCardProps) {
  const { isEn, t } = useI18n();
  const unitLabel = t('common.creditsUnit');
  const [data, setData] = useState<MyReferralsResponse | null>(
    props.initialData ?? null,
  );
  const [loading, setLoading] = useState(!props.initialData);
  const [copied, setCopied] = useState(false);
  const [bindCode, setBindCode] = useState('');
  const [binding, setBinding] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await oauthReferralApi.getMyReferrals();
      setData(res);
    } catch {
      // Non-blocking
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (props.initialData) return;
    void loadData();
  }, [props.initialData, loadData]);

  const origin =
    typeof window !== 'undefined' && window.location
      ? window.location.origin
      : 'https://flash.studio';
  const inviteUrl = data ? `${origin}${data.invitePath}` : '';

  const handleCopyInvite = async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      props.onToast('已复制专属邀请链接', 'success');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      props.onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleBindReferrer = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = bindCode.trim();
    if (!cleaned) return;
    setBinding(true);
    try {
      await oauthReferralApi.bindReferralCode(cleaned);
      setBindCode('');
      props.onToast('邀请人绑定成功', 'success');
      await loadData();
    } catch (err) {
      props.onToast(formatApiError(err, '绑定邀请码失败'), 'error');
    } finally {
      setBinding(false);
    }
  };

  return (
    <div className="card">
      <div className="section-header" style={{ marginBottom: 8 }}>
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <Gift size={16} strokeWidth={1.7} color="var(--muted)" />
          <h2 className="section-title">{t('workspace.referral.title')}</h2>
        </div>
        <span className="pill pill-accent pill-xs">
          {isEn ? '8% Paid Credits · Non-Withdrawable' : '实付 8% 返佣 · 仅限站内消费'}
        </span>
      </div>

      <p
        style={{
          margin: '0 0 14px',
          fontSize: 12.5,
          lineHeight: 1.55,
          color: 'var(--muted)',
        }}
      >
        {t('workspace.referral.subtitle')}
      </p>

      {loading || !data ? (
        <div className="skeleton" style={{ height: 140 }} />
      ) : (
        <>
          <div className="p2a-ref-kpis">
            <div className="p2a-ref-kpi">
              <div className="p2a-ref-kpi-label">
                {t('workspace.referral.invitedCount')}
              </div>
              <div className="p2a-ref-kpi-val">
                <Users
                  size={14}
                  strokeWidth={1.8}
                  style={{ verticalAlign: '-2px', marginRight: 5 }}
                />
                {data.referredUserCount} {isEn ? '' : '人'}
              </div>
            </div>
            <div className="p2a-ref-kpi">
              <div className="p2a-ref-kpi-label">
                {isEn ? 'Pending Unlock' : '冻结中返佣'}
              </div>
              <div className="p2a-ref-kpi-val">
                {formatMicroCnyToCredits(data.pendingMicroCny, unitLabel)}
              </div>
            </div>
            <div className="p2a-ref-kpi">
              <div className="p2a-ref-kpi-label">
                {isEn ? 'Settled Credits' : '已解冻入账'}
              </div>
              <div className="p2a-ref-kpi-val" style={{ color: 'var(--success)' }}>
                {formatMicroCnyToCredits(data.settledMicroCny, unitLabel)}
              </div>
            </div>
            <div className="p2a-ref-kpi">
              <div className="p2a-ref-kpi-label">
                {t('workspace.referral.totalReward')}
              </div>
              <div className="p2a-ref-kpi-val">
                {formatMicroCnyToYuan(data.totalEarnedMicroCny)}
              </div>
            </div>
          </div>

          <div
            className="input-row stack-mobile"
            style={{ marginBottom: 14 }}
          >
            <input
              className="input mono"
              type="text"
              readOnly
              value={inviteUrl}
              aria-label={t('workspace.referral.myLinkLabel')}
            />
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleCopyInvite()}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied
                ? t('common.copied')
                : `${t('workspace.referral.copyLinkBtn')} (${data.referralCode})`}
            </button>
          </div>

          {!data.referrerUserId ? (
            <form
              onSubmit={(e) => void handleBindReferrer(e)}
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--border-soft)',
                background: 'var(--surface-subtle)',
                marginBottom: 14,
              }}
            >
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: 'var(--fg-2)',
                  marginBottom: 8,
                }}
              >
                {isEn
                  ? 'Link a Referrer Code (one-time before first paid order)'
                  : '补绑邀请码（仅限首笔付费前一次性绑定，不可更改）'}
              </div>
              <div className="input-row stack-mobile">
                <input
                  className="input mono"
                  type="text"
                  value={bindCode}
                  onChange={(e) => setBindCode(e.target.value.toUpperCase())}
                  placeholder={
                    isEn ? 'Enter friend referral code (e.g. FS8K2M9P4Q)' : '输入好友的邀请码（如 FS8K2M9P4Q）'
                  }
                  maxLength={32}
                />
                <button
                  type="submit"
                  className="btn btn-secondary"
                  disabled={binding || !bindCode.trim()}
                >
                  {binding && <span className="spinner" />}
                  {isEn ? 'Bind Code' : '绑定邀请人'}
                </button>
              </div>
            </form>
          ) : (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                color: 'var(--muted)',
                marginBottom: 14,
              }}
            >
              <ShieldCheck size={14} color="var(--success)" />
              <span>
                {isEn
                  ? 'Referrer linked (permanently locked)'
                  : '已绑定邀请关系（一次性锁定，不可篡改）'}
              </span>
            </div>
          )}

          {data.rewards.length > 0 && (
            <div className="p2a-table-wrap">
              <table className="p2a-table">
                <thead>
                  <tr>
                    <th>{isEn ? 'Order ID' : '来源订单'}</th>
                    <th>{isEn ? 'Provider' : '支付通道'}</th>
                    <th>{isEn ? 'Paid Base' : '实付基数'}</th>
                    <th>{isEn ? 'Reward (8%)' : '返佣金额（8%）'}</th>
                    <th>{isEn ? 'Unlock Time' : '解冻时间'}</th>
                    <th>{t('common.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rewards.map((item) => (
                    <tr key={item.id}>
                      <td className="mono">{item.sourceOrderId}</td>
                      <td>
                        {item.provider === 'stripe'
                          ? 'Stripe'
                          : isEn
                            ? 'EPay'
                            : '易支付'}
                      </td>
                      <td>{formatMicroCnyToYuan(item.paidMicroCny)}</td>
                      <td>
                        <strong>
                          {formatMicroCnyToCredits(item.rewardMicroCny, unitLabel)}
                        </strong>
                      </td>
                      <td className="mono">{formatTimeShort(item.unlockAt)}</td>
                      <td>{renderRewardStatusPill(item.status, isEn)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
