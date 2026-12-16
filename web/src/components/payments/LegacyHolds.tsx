import { useEffect, useState } from 'react';
import { operatorApi } from '../../api/operator-api';
import { useI18n } from '../../i18n';

type Holds = Awaited<ReturnType<typeof operatorApi.getLegacyHolds>>;
const money = new Intl.NumberFormat('zh-CN', {
  style: 'currency', currency: 'CNY', maximumFractionDigits: 6,
});

export function LegacyHolds() {
  const { isEn } = useI18n();
  const [data, setData] = useState<Holds>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    operatorApi.getLegacyHolds().then(
      (report) => { if (active) setData(report); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, []);

  if (failed) {
    return <div role="alert" className="field-error">
      {isEn ? 'Unable to load historical holds.' : '历史冻结记录加载失败，请刷新重试。'}
    </div>;
  }
  if (!data || Object.values(data).every(rows => !rows.length)) return null;
  const labels = isEn
    ? { pending: 'Pending', frozen: 'Frozen', pending_review: 'Pending review', approved_processing: 'Processing' }
    : { pending: '待结算', frozen: '冻结', pending_review: '待审核', approved_processing: '处理中' };

  return (
    <details className="card" style={{ padding: 16 }}>
      <summary style={{ cursor: 'pointer' }}>
        {isEn ? 'Historical holds · Read only' : '历史待结算与冻结记录 · 只读'}
      </summary>
      <p className="meta-text">
        {isEn ? 'Amounts may overlap. No automatic releases or payouts.'
          : '同一笔款项可能同时出现在账户和明细中，请勿累加。系统不会自动解冻或打款。'}
      </p>
      <ul className="tabular" style={{ overflowWrap: 'anywhere', lineHeight: 1.8 }}>
        {data.settlements.map(row => (
          <li key={`s-${row.merchantId}-${row.status}`}>
            {row.merchantId} · {labels[row.status]} ({row.entries}) · {money.format(row.amountMicroCny / 1e6)}
          </li>
        ))}
        {data.wallets.map(row => (
          <li key={`w-${row.memberId}`}>
            {row.memberId} · {isEn ? 'Locked' : '账户冻结'} {money.format(row.lockedCny)}
            {' · '}{isEn ? 'Withdrawal hold' : '提现冻结'} {money.format(row.withdrawalLockedCny)}
          </li>
        ))}
        {data.deposits.map(row => (
          <li key={`d-${row.merchantId}`}>
            {row.merchantId} · {isEn ? 'Deposit' : '保证金'} {money.format(row.depositCny)}
          </li>
        ))}
        {data.withdrawals.map(row => (
          <li key={`r-${row.id}`}>
            {row.merchantId} · {row.id} · {labels[row.status]} · {money.format(row.amountMicroCny / 1e6)}
          </li>
        ))}
      </ul>
    </details>
  );
}
