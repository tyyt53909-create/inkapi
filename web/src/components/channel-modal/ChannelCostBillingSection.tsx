import { AlertTriangle, Calculator, RefreshCw, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { requestJson } from '../../api/http';

export interface ChannelCostBillingPanelProps {
  channelId: string | null;
  baseUrl: string;
  apiKey: string;
  providerPreset: string;
}

interface DetectedCapabilitiesResponse {
  detected: {
    providerKind: string;
    supportedSources: string[];
    recommendedSource: string;
    canAutoSell: boolean;
    purchaseUnitName: string;
    suggestedPurchaseFxCnyPerUnit: number;
    asyncLookupPath: string;
    notes: string[];
  };
  saleCreditsPerCny: number;
}

interface ChannelCostConfigResponse {
  status: string;
  saleCreditsPerCny: number;
  impliedGrossMarginPct: number;
  config: {
    preferredSource: string | null;
    manualOverride: boolean;
    purchaseCnyAmount: number | null;
    purchaseUpstreamUnits: number | null;
    purchaseUnitName: string;
    purchaseFxCnyPerUnit: number;
    saleMultiplier: number;
    targetGrossMarginPct: number | null;
    independentPricing: boolean;
    fixedMonthlyCostCny: number | null;
    priceVersion: number;
  };
}

const SOURCE_LABELS: Record<string, string> = {
  response_actual: '响应实扣（最高优先）',
  async_generation_lookup: '请求 ID 异步查账',
  synced_price_table: '同步价表按量试算',
  manual_base_multiplier: '手动基础价 × 倍率',
  independent_price: '独立定价（不叠加倍率）',
  fixed_cost: '固定成本（月付/自部署）',
  unpriced: '未定价（禁止自动售卖）',
};

export function ChannelCostBillingSection({
  channelId,
  baseUrl,
  apiKey,
  providerPreset,
}: ChannelCostBillingPanelProps) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const [status, setStatus] = useState('unconfigured');
  const [saleCreditsPerCny, setSaleCreditsPerCny] = useState(100);
  const [preferredSource, setPreferredSource] = useState<string>('');
  const [purchaseCnyAmount, setPurchaseCnyAmount] = useState<string>('');
  const [purchaseUpstreamUnits, setPurchaseUpstreamUnits] = useState<string>('');
  const [purchaseUnitName, setPurchaseUnitName] = useState<string>('USD');
  const [purchaseFx, setPurchaseFx] = useState<string>('7.2');
  const [saleMultiplier, setSaleMultiplier] = useState<string>('1.5');
  const [targetMarginPct, setTargetMarginPct] = useState<string>('33.33');
  const [independentPricing, setIndependentPricing] = useState(false);
  const [fixedMonthlyCostCny, setFixedMonthlyCostCny] = useState<string>('');
  const [detectedNotes, setDetectedNotes] = useState<string[]>([]);
  const [supportedSources, setSupportedSources] = useState<string[]>([]);

  useEffect(() => {
    if (!channelId) return;
    let active = true;
    setLoading(true);
    requestJson<ChannelCostConfigResponse>(
      `/api/channels/${encodeURIComponent(channelId)}/cost-billing`,
    )
      .then((res) => {
        if (!active) return;
        setStatus(res.status);
        setSaleCreditsPerCny(res.saleCreditsPerCny);
        setPreferredSource(res.config.preferredSource ?? '');
        setPurchaseCnyAmount(
          res.config.purchaseCnyAmount != null
            ? String(res.config.purchaseCnyAmount)
            : '',
        );
        setPurchaseUpstreamUnits(
          res.config.purchaseUpstreamUnits != null
            ? String(res.config.purchaseUpstreamUnits)
            : '',
        );
        setPurchaseUnitName(res.config.purchaseUnitName || 'USD');
        setPurchaseFx(String(res.config.purchaseFxCnyPerUnit ?? 7.2));
        setSaleMultiplier(String(res.config.saleMultiplier ?? 1));
        setTargetMarginPct(String(res.impliedGrossMarginPct ?? 0));
        setIndependentPricing(Boolean(res.config.independentPricing));
        setFixedMonthlyCostCny(
          res.config.fixedMonthlyCostCny != null
            ? String(res.config.fixedMonthlyCostCny)
            : '',
        );
      })
      .catch(() => {
        // Ignore on newly created unsaved channels
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [channelId]);

  const handleMultiplierChange = (val: string) => {
    setSaleMultiplier(val);
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      const m = Math.round(((num - 1) / num) * 10000) / 100;
      setTargetMarginPct(String(Math.max(0, m)));
    }
  };

  const handleMarginChange = (val: string) => {
    setTargetMarginPct(val);
    const num = Number(val);
    if (Number.isFinite(num) && num >= 0 && num < 99.5) {
      const mult = Math.round((1 / (1 - num / 100)) * 10000) / 10000;
      setSaleMultiplier(String(mult));
    }
  };

  const handleDetect = async () => {
    setDetecting(true);
    setError('');
    setMessage('');
    try {
      const res = await requestJson<DetectedCapabilitiesResponse>(
        '/api/channels/detect-cost-capabilities',
        {
          method: 'POST',
          body: JSON.stringify({
            ...(channelId ? { channelId } : {}),
            baseUrl: baseUrl.trim(),
            apiKey: apiKey.trim(),
            providerPreset,
          }),
        },
      );
      setSupportedSources(res.detected.supportedSources);
      setPreferredSource(res.detected.recommendedSource);
      setPurchaseUnitName(res.detected.purchaseUnitName);
      setPurchaseFx(String(res.detected.suggestedPurchaseFxCnyPerUnit));
      setSaleCreditsPerCny(res.saleCreditsPerCny);
      setDetectedNotes(res.detected.notes);
      setStatus(res.detected.canAutoSell ? 'priced' : 'unpriced');
      setMessage('已完成渠道计费能力识别（仅试算，不改变现有用户扣费）');
    } catch (err) {
      setError(err instanceof Error ? err.message : '能力识别失败');
    } finally {
      setDetecting(false);
    }
  };

  const handleSave = async () => {
    if (!channelId) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const cnyAmt = purchaseCnyAmount.trim() ? Number(purchaseCnyAmount) : null;
      const upUnits = purchaseUpstreamUnits.trim()
        ? Number(purchaseUpstreamUnits)
        : null;
      const fxVal = purchaseFx.trim() ? Number(purchaseFx) : null;
      const multVal = Number(saleMultiplier);
      const marginVal = targetMarginPct.trim() ? Number(targetMarginPct) : null;
      const fixedVal = fixedMonthlyCostCny.trim()
        ? Number(fixedMonthlyCostCny)
        : null;

      await requestJson(`/api/channels/${encodeURIComponent(channelId)}/cost-billing`, {
        method: 'PUT',
        body: JSON.stringify({
          preferredSource: preferredSource || null,
          manualOverride: Boolean(preferredSource),
          purchaseCnyAmount: cnyAmt && cnyAmt > 0 ? cnyAmt : null,
          purchaseUpstreamUnits: upUnits && upUnits > 0 ? upUnits : null,
          purchaseUnitName: purchaseUnitName.trim() || 'USD',
          purchaseFxCnyPerUnit: fxVal && fxVal > 0 ? fxVal : null,
          saleMultiplier: Number.isFinite(multVal) && multVal > 0 ? multVal : 1,
          targetGrossMarginPct:
            marginVal !== null && Number.isFinite(marginVal) && marginVal >= 0 && marginVal < 99
              ? marginVal
              : null,
          independentPricing,
          fixedMonthlyCostCny:
            fixedVal !== null && Number.isFinite(fixedVal) && fixedVal >= 0
              ? fixedVal
              : null,
        }),
      });
      setMessage('渠道成本与试算配置已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const effectiveFx =
    Number(purchaseCnyAmount) > 0 && Number(purchaseUpstreamUnits) > 0
      ? Number(purchaseCnyAmount) / Number(purchaseUpstreamUnits)
      : Number(purchaseFx) > 0
        ? Number(purchaseFx)
        : 7.2;
  const effectiveMult = independentPricing
    ? 1
    : Number(saleMultiplier) > 0
      ? Number(saleMultiplier)
      : 1;
  const sampleCreditsPerUnit =
    Math.round(effectiveFx * effectiveMult * saleCreditsPerCny * 10000) / 10000;

  return (
    <div
      className="card"
      style={{ padding: 14, marginTop: 12, border: '1px solid var(--border)' }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Calculator size={15} strokeWidth={1.8} />
          <strong style={{ fontSize: 13.5 }}>渠道成本自动识别与试算定价（M3 影子核算）</strong>
          <span
            className={`pill pill-xs ${
              status === 'unpriced' || status === 'paused_anomaly'
                ? 'pill-danger'
                : status === 'priced'
                  ? 'pill-success'
                  : 'pill-neutral'
            }`}
          >
            {status === 'unpriced'
              ? '未定价 · 禁止自动售卖'
              : status === 'paused_anomaly'
                ? '异常涨价已暂停'
                : status === 'throttled'
                  ? '成本异常限流中'
                  : status === 'priced'
                    ? '已配置计费来源'
                    : '待识别'}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleDetect()}
            disabled={detecting || !baseUrl.trim()}
          >
            <RefreshCw size={12} className={detecting ? 'icon-spin' : ''} />
            识别计费能力
          </button>
          {channelId && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleSave()}
              disabled={saving || loading}
            >
              <ShieldCheck size={12} />
              保存计费配置
            </button>
          )}
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
          gap: 10,
        }}
      >
        <label style={{ fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>计费来源（优先级可人工指定）</div>
          <select
            className="input"
            value={preferredSource}
            onChange={(e) => setPreferredSource(e.target.value)}
          >
            <option value="">自动按优先级选择</option>
            {Object.entries(SOURCE_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>

        <label style={{ fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>上游计费单位</div>
          <input
            className="input mono"
            value={purchaseUnitName}
            onChange={(e) => setPurchaseUnitName(e.target.value)}
            placeholder="USD / CNY / QUOTA_UNIT"
          />
        </label>

        <label style={{ fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>采购实付（元，可选）</div>
          <input
            className="input mono"
            type="number"
            step="0.01"
            value={purchaseCnyAmount}
            onChange={(e) => setPurchaseCnyAmount(e.target.value)}
            placeholder="如 100"
          />
        </label>

        <label style={{ fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>所得上游额度（可选）</div>
          <input
            className="input mono"
            type="number"
            step="1"
            value={purchaseUpstreamUnits}
            onChange={(e) => setPurchaseUpstreamUnits(e.target.value)}
            placeholder="如 10000"
          />
        </label>

        <label style={{ fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>折算汇率（元/上游单位）</div>
          <input
            className="input mono"
            type="number"
            step="0.0001"
            value={purchaseFx}
            onChange={(e) => setPurchaseFx(e.target.value)}
            placeholder="如 7.2 或 0.01"
          />
        </label>

        <label style={{ fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>销售倍率</div>
          <input
            className="input mono"
            type="number"
            step="0.05"
            disabled={independentPricing}
            value={independentPricing ? '1' : saleMultiplier}
            onChange={(e) => handleMultiplierChange(e.target.value)}
          />
        </label>

        <label style={{ fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>目标毛利率（% 反算倍率）</div>
          <input
            className="input mono"
            type="number"
            step="0.5"
            disabled={independentPricing}
            value={independentPricing ? '0' : targetMarginPct}
            onChange={(e) => handleMarginChange(e.target.value)}
          />
        </label>

        <label style={{ fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>月固定成本（元，独立归集）</div>
          <input
            className="input mono"
            type="number"
            step="1"
            value={fixedMonthlyCostCny}
            onChange={(e) => setFixedMonthlyCostCny(e.target.value)}
            placeholder="自部署/月卡可填"
          />
        </label>
      </div>

      <div
        style={{
          marginTop: 10,
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          fontSize: 12,
        }}
      >
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <input
            type="checkbox"
            checked={independentPricing}
            onChange={(e) => setIndependentPricing(e.target.checked)}
          />
          启用独立定价（不再叠加销售倍率）
        </label>
        <div className="mono" style={{ color: 'var(--fg-2)' }}>
          当前试算换算：1 {purchaseUnitName || '单位'} = ¥{effectiveFx.toFixed(4)} ×{' '}
          {effectiveMult.toFixed(2)}× × {saleCreditsPerCny} 销售积分/元 ={' '}
          <strong>{sampleCreditsPerUnit} 积分</strong>
        </div>
      </div>

      {supportedSources.length > 0 && (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--muted)' }}>
          可用来源：{supportedSources.map((s) => SOURCE_LABELS[s] ?? s).join(' / ')}
        </div>
      )}
      {detectedNotes.map((n, i) => (
        <div
          key={i}
          style={{
            marginTop: 6,
            fontSize: 12,
            color: status === 'unpriced' ? 'var(--danger)' : 'var(--fg-2)',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          {status === 'unpriced' && <AlertTriangle size={13} />}
          <span>{n}</span>
        </div>
      ))}
      {message && (
        <div style={{ marginTop: 6, fontSize: 12, color: 'var(--success-text)' }}>
          {message}
        </div>
      )}
      {error && (
        <div style={{ marginTop: 6, fontSize: 12, color: 'var(--danger)' }}>
          {error}
        </div>
      )}
    </div>
  );
}
