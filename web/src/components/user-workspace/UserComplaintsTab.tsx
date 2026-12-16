import type { ComplaintView, CreditsSettings } from '../../api';
import { formatCreditsParts, formatTimeShort } from '../../utils/format';

export interface UserComplaintsTabProps {
  complaints: ComplaintView[];
  effectiveCredits: CreditsSettings;
}

export function UserComplaintsTab(props: UserComplaintsTabProps) {
  const { complaints, effectiveCredits } = props;
  if (complaints.length === 0) return null;

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="section-header" style={{ marginBottom: 10 }}>
        <h3 className="section-title">我的举报与退赔进度</h3>
        <span className="meta-text tabular">共 {complaints.length} 条</span>
      </div>
      <div className="table-wrap">
        <table className="data-table tabular">
          <thead>
            <tr>
              <th>提交时间</th>
              <th>请求 ID</th>
              <th>原因</th>
              <th>状态</th>
              <th>退赔入账</th>
            </tr>
          </thead>
          <tbody>
            {complaints.map((c) => {
              const statusLabel =
                c.status === 'open'
                  ? '仲裁中'
                  : c.status === 'rejected'
                    ? '已驳回'
                    : c.status === 'upheld_fraud_4x'
                      ? '实锤退一赔三'
                      : '已退原款';
              const statusCls =
                c.status === 'open'
                  ? 'pill-warn'
                  : c.status === 'rejected'
                    ? 'pill-neutral'
                    : 'pill-success';
              const totalAward = c.refundCny + c.compensationCny;
              return (
                <tr key={c.id}>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {formatTimeShort(c.createdAt)}
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {c.requestId}
                  </td>
                  <td>
                    {c.reasonCode === 'suspected_fake_model'
                      ? '疑似偷换/降智'
                      : c.reasonCode === 'garbled_or_truncated'
                        ? '乱码/截断'
                        : c.reasonCode === 'tool_call_broken'
                          ? '工具调用异常'
                          : '计费异常'}
                  </td>
                  <td>
                    <span className={`pill pill-xs ${statusCls}`}>
                      {statusLabel}
                    </span>
                  </td>
                  <td>
                    {totalAward > 0
                      ? `+${formatCreditsParts(totalAward, effectiveCredits).primary}`
                      : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
