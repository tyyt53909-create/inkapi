import { useState } from 'react';
import { AlertTriangle, Play, Square } from 'lucide-react';
import { requestJson } from '../api/http';

export interface CalibrationPreviewView {
  canRunHardCapped: boolean;
  reason: string;
  poolKey: string;
  model: string;
  budgetUnit: string;
  budgetLimit: number;
  perRequestUpperBound: number;
  maxRequests: number;
  maxTokensPerRequest: number;
  estimatedMaxSpend: number;
  maxExecutableRequestsByBudget: number;
  activePoolJobId: string | null;
}

export interface CalibrationJobView {
  id: string;
  status: string;
  stopReason: string;
  budgetUnit: string;
  budgetLimit: number;
  budgetSpent: number;
  remainingBudget: number;
  completedRequests: number;
  maxRequests: number;
  operatorCostMicroCny: number;
  totalTokens: number;
}

export function ChannelCalibrationPanel(props: {
  channelId: string;
  defaultModel: string;
  initialPreview?: CalibrationPreviewView | null;
  initialJob?: CalibrationJobView | null;
  onFinished?: () => void;
}) {
  const [model, setModel] = useState(props.defaultModel || 'gpt-4o-mini');
  const [budgetUnit, setBudgetUnit] = useState<'tokens' | 'credits' | 'requests'>('tokens');
  const [budgetLimit, setBudgetLimit] = useState('2000');
  const [maxRequests, setMaxRequests] = useState('3');
  const [maxTokensPerRequest, setMaxTokensPerRequest] = useState('256');
  const [preview, setPreview] = useState<CalibrationPreviewView | null>(
    props.initialPreview ?? null,
  );
  const [activeJob, setActiveJob] = useState<CalibrationJobView | null>(
    props.initialJob ?? null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handlePreview = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await requestJson<{ preview: CalibrationPreviewView }>(
        `/api/channels/${encodeURIComponent(props.channelId)}/calibration/preview`,
        {
          method: 'POST',
          body: JSON.stringify({
            model: model.trim(),
            budgetUnit,
            budgetLimit: Number(budgetLimit),
            maxRequests: Number(maxRequests),
            maxTokensPerRequest: Number(maxTokensPerRequest),
          }),
        },
      );
      setPreview(res.preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : '预检失败');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmStart = async () => {
    if (!preview?.canRunHardCapped) return;
    setBusy(true);
    setError('');
    try {
      const res = await requestJson<{ job: CalibrationJobView }>(
        `/api/channels/${encodeURIComponent(props.channelId)}/calibration/start`,
        {
          method: 'POST',
          body: JSON.stringify({
            model: preview.model,
            budgetUnit: preview.budgetUnit,
            budgetLimit: preview.budgetLimit,
            perRequestUpperBound: preview.perRequestUpperBound,
            maxRequests: preview.maxRequests,
            maxTokensPerRequest: preview.maxTokensPerRequest,
            confirmed: true,
          }),
        },
      );
      setActiveJob(res.job);
      props.onFinished?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动校准失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!activeJob) return;
    setBusy(true);
    setError('');
    try {
      const res = await requestJson<{ job: CalibrationJobView }>(
        `/api/channels/${encodeURIComponent(props.channelId)}/calibration/${encodeURIComponent(activeJob.id)}/cancel`,
        { method: 'POST' },
      );
      setActiveJob(res.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : '取消失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="运营端受控手动校准"
      style={{
        padding: '12px 14px',
        borderRadius: 10,
        background: '#faf5ea',
        border: '1px solid #e4d5b7',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 600, color: '#5c461c' }}>
        受控手动校准（仅运营可用 · 默认仅自然采样）
      </div>
      <div style={{ fontSize: 11, color: '#7a6c54' }}>
        仅在样本不足时按共享额度池串行运行；测试消耗单独记为运营成本，不扣用户资产、不计入自然消耗速率。
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
          gap: 8,
        }}
      >
        <label style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 4 }}>
          目标模型
          <input
            className="input"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="model-id"
          />
        </label>
        <label style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 4 }}>
          预算单位
          <select
            className="input"
            value={budgetUnit}
            onChange={(e) =>
              setBudgetUnit(e.target.value as 'tokens' | 'credits' | 'requests')
            }
          >
            <option value="tokens">Token（可硬封顶）</option>
            <option value="credits">积分（可硬封顶）</option>
            <option value="requests">请求次数（可硬封顶）</option>
          </select>
        </label>
        <label style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 4 }}>
          预算硬上限
          <input
            className="input tabular"
            type="number"
            min={1}
            value={budgetLimit}
            onChange={(e) => setBudgetLimit(e.target.value)}
          />
        </label>
        <label style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 4 }}>
          单次输出上限
          <input
            className="input tabular"
            type="number"
            min={1}
            value={maxTokensPerRequest}
            onChange={(e) => setMaxTokensPerRequest(e.target.value)}
          />
        </label>
        <label style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 4 }}>
          最高次数
          <input
            className="input tabular"
            type="number"
            min={1}
            max={20}
            value={maxRequests}
            onChange={(e) => setMaxRequests(e.target.value)}
          />
        </label>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void handlePreview()}
          disabled={busy}
        >
          预估消耗与硬上限
        </button>
        {preview?.canRunHardCapped && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleConfirmStart()}
            disabled={busy}
          >
            <Play size={12} />
            明确确认并启动校准
          </button>
        )}
        {activeJob &&
          (activeJob.status === 'running' ||
            activeJob.status === 'pending_reconcile') && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleCancel()}
              disabled={busy}
            >
              <Square size={12} />
              取消校准
            </button>
          )}
      </div>

      {preview && (
        <div
          className="tabular"
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            background: preview.canRunHardCapped ? '#fffdf8' : '#fdf0ee',
            border: preview.canRunHardCapped
              ? '1px solid #e4dccb'
              : '1px solid #ebc5be',
            fontSize: 11,
            fontFamily: 'monospace',
          }}
        >
          {preview.canRunHardCapped ? (
            <>
              预计最多发起 {preview.maxExecutableRequestsByBudget} 次（单次最坏上界{' '}
              {preview.perRequestUpperBound} {preview.budgetUnit}，预计最高消耗{' '}
              {preview.estimatedMaxSpend} / {preview.budgetLimit} {preview.budgetUnit}）
            </>
          ) : (
            <span style={{ color: '#963b2d', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <AlertTriangle size={12} />
              {preview.reason}
            </span>
          )}
        </div>
      )}

      {activeJob && (
        <div
          className="tabular"
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            background: '#fffdf8',
            border: '1px solid #e4dccb',
            fontSize: 11,
            fontFamily: 'monospace',
          }}
        >
          任务 {activeJob.id} · 状态：{activeJob.status} · 已执行{' '}
          {activeJob.completedRequests}/{activeJob.maxRequests} 次 · 已耗{' '}
          {activeJob.budgetSpent}/{activeJob.budgetLimit} {activeJob.budgetUnit}
          {activeJob.stopReason ? ` · ${activeJob.stopReason}` : ''}
        </div>
      )}

      {error && (
        <div style={{ fontSize: 11, color: '#963b2d' }}>{error}</div>
      )}
    </section>
  );
}
