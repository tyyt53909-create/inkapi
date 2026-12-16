import { Activity, CheckCircle2, Eye, Upload } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ChannelSourceType, ChannelVisibility } from '../api';
import { formatBriefMs } from '../utils/format';
import { Modal, SegmentedControl } from './UiPrimitives';

type BatchFormat = 'lines' | 'csv' | 'json';
type DuplicatePolicy = 'skip' | 'suffix' | 'error';
type BusyAction = 'dry-run' | 'import' | 'test' | null;

interface BatchImportRow {
  index: number;
  name: string;
  status: 'created' | 'valid' | 'skipped' | 'error';
  channelId?: string;
  error?: string;
}

interface BatchImportResponse {
  ok: boolean;
  dryRun: boolean;
  summary: { total: number; created: number; valid: number; skipped: number; failed: number };
  results: BatchImportRow[];
}

interface BatchTestRow {
  channelId: string;
  name: string;
  status: 'passed' | 'failed' | 'not_found';
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  message: string;
  error?: string;
}

interface BatchTestResponse {
  ok: boolean;
  summary: { total: number; passed: number; failed: number };
  results: BatchTestRow[];
}

export interface BatchChannelModalProps {
  open: boolean;
  portalMode: 'operator' | 'merchant';
  existingChannelIds?: string[];
  merchantId?: string;
  onClose: () => void;
  onImported: () => void;
  onToast: (msg: string, tone?: 'ok' | 'err') => void;
}

const FORMAT_OPTIONS: Array<{ value: BatchFormat; label: string }> = [
  { value: 'lines', label: '快捷多行' },
  { value: 'csv', label: 'CSV' },
  { value: 'json', label: 'JSON' },
];

const DUPLICATE_OPTIONS: Array<{ value: DuplicatePolicy; label: string }> = [
  { value: 'skip', label: '跳过' },
  { value: 'suffix', label: '自动加后缀' },
  { value: 'error', label: '报错' },
];

const PLACEHOLDERS: Record<BatchFormat, string> = {
  lines: '名称 | https://api.example.com/v1 | sk-xxx\n备用节点 | https://api.example.com/v1 | sk-yyy',
  csv: 'name,baseUrl,apiKey,upstreamModel\n主力节点,https://api.example.com/v1,sk-xxx,gpt-4o',
  json: '[{"name":"主力节点","baseUrl":"https://api.example.com/v1","apiKey":"sk-xxx"},\n {"name":"备用节点","baseUrl":"https://api.example.com/v1","apiKey":"sk-yyy"}]',
};

async function postBatchJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const nested =
      data?.error && typeof data.error === 'object'
        ? (data.error as Record<string, unknown>).message
        : typeof data?.error === 'string'
          ? data.error
          : undefined;
    const msg =
      (typeof nested === 'string' && nested) ||
      (typeof data?.message === 'string' && data.message) ||
      `请求失败 (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

function buildBatchEndpoint(
  portalMode: 'operator' | 'merchant',
  action: 'batch-import' | 'batch-test',
  merchantId?: string,
): string {
  const base = portalMode === 'operator' ? `/api/channels/${action}` : `/api/merchant/channels/${action}`;
  return portalMode === 'merchant' && merchantId?.trim()
    ? `${base}?merchantId=${encodeURIComponent(merchantId.trim())}`
    : base;
}

export function BatchChannelModal(props: BatchChannelModalProps) {
  const [format, setFormat] = useState<BatchFormat>('lines');
  const [rawText, setRawText] = useState('');
  const [sourceType, setSourceType] = useState<ChannelSourceType>('official_payg');
  const [visibility, setVisibility] = useState<ChannelVisibility>('public');
  const [duplicatePolicy, setDuplicatePolicy] = useState<DuplicatePolicy>('skip');
  const [upstreamModel, setUpstreamModel] = useState('');
  const [riskAcknowledged, setRiskAcknowledged] = useState(false);

  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [activeView, setActiveView] = useState<'import' | 'test' | null>(null);
  const [importRes, setImportRes] = useState<BatchImportResponse | null>(null);
  const [testRes, setTestRes] = useState<BatchTestResponse | null>(null);
  const [importedChannelIds, setImportedChannelIds] = useState<string[]>([]);

  useEffect(() => {
    if (!props.open) return;
    setErrorMsg('');
    setBusyAction(null);
    setActiveView(null);
    setImportRes(null);
    setTestRes(null);
    setImportedChannelIds([]);
  }, [props.open]);

  const existingIds = useMemo(
    () => Array.from(new Set((props.existingChannelIds ?? []).map((id) => id.trim()).filter(Boolean))).slice(0, 50),
    [props.existingChannelIds],
  );
  const testingNewlyImported = importedChannelIds.length > 0;
  const targetTestIds = testingNewlyImported ? importedChannelIds : existingIds;

  const handleRunImport = async (dryRun: boolean) => {
    setErrorMsg('');
    const trimmed = rawText.trim();
    if (!trimmed) return setErrorMsg('请先输入待导入的渠道内容');
    if (sourceType === 'subscription_relay' && !riskAcknowledged) {
      return setErrorMsg('请先勾选订阅转发风控责任确认');
    }

    setBusyAction(dryRun ? 'dry-run' : 'import');
    try {
      const url = buildBatchEndpoint(props.portalMode, 'batch-import', props.merchantId);
      const res = await postBatchJson<BatchImportResponse>(url, {
        format,
        rawText: trimmed,
        dryRun,
        onDuplicateName: duplicatePolicy,
        defaults: {
          sourceType,
          visibility,
          ...(upstreamModel.trim() ? { upstreamModel: upstreamModel.trim() } : {}),
          ...(sourceType === 'subscription_relay' ? { riskAcknowledged: true } : {}),
        },
      });
      setImportRes(res);
      setActiveView('import');

      const { total = 0, created = 0, valid = 0, skipped = 0, failed = 0 } = res.summary ?? {};
      if (dryRun) {
        const validCount = valid || (res.results ?? []).filter((r) => r.status === 'valid' || r.status === 'created').length;
        props.onToast(
          `预演完成：可导入 ${validCount}/${total}，跳过 ${skipped}，异常 ${failed}`,
          failed > 0 && validCount === 0 ? 'err' : 'ok',
        );
      } else {
        const newIds = (res.results ?? []).map((r) => r.channelId).filter((id): id is string => Boolean(id));
        setImportedChannelIds(newIds);
        if (created > 0 || newIds.length > 0) props.onImported();
        props.onToast(
          `已导入 ${created} 个渠道${skipped > 0 ? `，跳过 ${skipped}` : ''}${failed > 0 ? `，失败 ${failed}` : ''}`,
          failed > 0 && created === 0 ? 'err' : 'ok',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '批量导入失败';
      setErrorMsg(msg);
      props.onToast(msg, 'err');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBatchTest = async () => {
    if (targetTestIds.length === 0) return;
    setErrorMsg('');
    setBusyAction('test');
    try {
      const url = buildBatchEndpoint(props.portalMode, 'batch-test', props.merchantId);
      const res = await postBatchJson<BatchTestResponse>(url, { channelIds: targetTestIds });
      setTestRes(res);
      setActiveView('test');
      const { passed = 0, failed = 0 } = res.summary ?? {};
      props.onToast(`测活完成：通过 ${passed}，失败 ${failed}`, failed > 0 && passed === 0 ? 'err' : 'ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '并发测活失败';
      setErrorMsg(msg);
      props.onToast(msg, 'err');
    } finally {
      setBusyAction(null);
    }
  };

  const importRows = importRes?.results ?? [];
  const importOffset = importRows[0]?.index === 0 ? 1 : 0;
  const testRows = testRes?.results ?? [];

  const displayRows: Array<{ key: string; num: number; name: string; badge: ReactNode; detail: ReactNode }> =
    activeView === 'import' && importRes
      ? importRows.map((row) => ({
          key: `${row.index}-${row.name}`,
          num: row.index + importOffset,
          name: row.name || '未命名',
          badge:
            row.status === 'created' ? (
              <span className="pill pill-success pill-xs"><span className="pill-dot" />已导入</span>
            ) : row.status === 'valid' ? (
              <span className="pill pill-accent pill-xs">可导入</span>
            ) : row.status === 'skipped' ? (
              <span className="pill pill-warn pill-xs">已跳过</span>
            ) : (
              <span className="pill pill-danger pill-xs"><span className="pill-dot" />异常</span>
            ),
          detail: row.error ? (
            <span style={{ color: 'var(--danger)' }}>{row.error}</span>
          ) : row.channelId ? (
            <code className="mono">{row.channelId}</code>
          ) : row.status === 'skipped' ? '同名渠道已跳过' : '校验通过',
        }))
      : activeView === 'test' && testRes
        ? testRows.map((row, idx) => ({
            key: row.channelId || String(idx),
            num: idx + 1,
            name: row.name || row.channelId,
            badge: row.ok ? (
              <span className="pill pill-success pill-xs">
                <span className="pill-dot" />连通{row.statusCode ? ` · ${row.statusCode}` : ''}
              </span>
            ) : (
              <span className="pill pill-danger pill-xs">
                <span className="pill-dot" />失败{row.statusCode ? ` · ${row.statusCode}` : ''}
              </span>
            ),
            detail: (
              <>
                <span className={row.latencyMs >= 3000 ? 'latency-slow' : ''}>{formatBriefMs(row.latencyMs)}</span>
                {row.message && (
                  <span style={{ marginLeft: 6, color: row.ok ? 'var(--muted)' : 'var(--danger)' }}>· {row.message}</span>
                )}
              </>
            ),
          }))
        : [];

  const showResultPanel = (activeView === 'import' && importRes) || (activeView === 'test' && testRes);

  return (
    <Modal open={props.open} title="批量导入与并发测活" onClose={props.onClose} size="lg">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="form-label-row">
          <SegmentedControl<BatchFormat>
            value={format}
            onChange={(val) => { setFormat(val); if (errorMsg) setErrorMsg(''); }}
            ariaLabel="导入格式"
            options={FORMAT_OPTIONS}
          />
          {rawText && (
            <button type="button" className="link-inline-btn" onClick={() => { setRawText(''); setErrorMsg(''); }}>
              清空输入
            </button>
          )}
        </div>

        <textarea
          className="textarea mono"
          rows={4}
          value={rawText}
          onChange={(e) => { setRawText(e.target.value); if (errorMsg) setErrorMsg(''); }}
          placeholder={PLACEHOLDERS[format]}
          aria-label="批量渠道配置输入"
        />

        <div className="form-grid">
          <div className="form-field">
            <label className="form-label" htmlFor="batch-source-type">默认来源类型</label>
            <select
              id="batch-source-type"
              className="select"
              value={sourceType}
              onChange={(e) => {
                const next = e.target.value as ChannelSourceType;
                setSourceType(next);
                if (next !== 'subscription_relay') setRiskAcknowledged(false);
                if (errorMsg) setErrorMsg('');
              }}
            >
              <option value="official_payg">官方按量</option>
              <option value="self_hosted">自部署模型</option>
              <option value="subscription_relay">订阅转发</option>
            </select>
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="batch-visibility">默认可见范围</label>
            <select
              id="batch-visibility"
              className="select"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as ChannelVisibility)}
            >
              <option value="public">公开</option>
              <option value="team">团队白名单</option>
              <option value="invite">凭邀请码</option>
              <option value="private">私有</option>
            </select>
          </div>

          <div className="form-field">
            <label className="form-label">同名处理</label>
            <SegmentedControl<DuplicatePolicy>
              fullWidth
              value={duplicatePolicy}
              onChange={setDuplicatePolicy}
              ariaLabel="同名渠道处理策略"
              options={DUPLICATE_OPTIONS}
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="batch-upstream-model">默认上游模型（可选）</label>
            <input
              id="batch-upstream-model"
              className="input mono"
              value={upstreamModel}
              onChange={(e) => setUpstreamModel(e.target.value)}
              placeholder="如 gpt-4o 或 *"
              maxLength={80}
            />
          </div>
        </div>

        {sourceType === 'subscription_relay' && (
          <label className="risk-confirm-row" style={{ marginTop: 0 }}>
            <input
              type="checkbox"
              checked={riskAcknowledged}
              onChange={(e) => { setRiskAcknowledged(e.target.checked); if (e.target.checked && errorMsg) setErrorMsg(''); }}
            />
            <span>我已了解个人订阅号转发存在上游风控风险，相关责任自担，并启用养号护盾自动控频与异常隔离</span>
          </label>
        )}

        {errorMsg && <div className="field-error">{errorMsg}</div>}

        {importRes && testRes && (
          <div className="chip-row">
            <button type="button" className={`chip ${activeView === 'import' ? 'selected' : ''}`} style={{ height: 26, fontSize: 12 }} onClick={() => setActiveView('import')}>
              导入结果
            </button>
            <button type="button" className={`chip ${activeView === 'test' ? 'selected' : ''}`} style={{ height: 26, fontSize: 12 }} onClick={() => setActiveView('test')}>
              测活结果
            </button>
          </div>
        )}

        {showResultPanel && (
          <div>
            <div
              className="preview-box tabular"
              style={{ marginTop: 0, marginBottom: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}
            >
              <span style={{ fontWeight: 600, color: 'var(--fg)' }}>
                {activeView === 'test' ? '并发测活结果' : importRes?.dryRun ? '预演校验结果' : '批量导入结果'}
              </span>
              {activeView === 'import' && importRes ? (
                <div className="flex-inline-wrap">
                  <span className="pill pill-neutral pill-xs">共 {importRes.summary?.total ?? importRows.length}</span>
                  <span className="pill pill-success pill-xs">
                    {importRes.dryRun
                      ? `合法 ${importRes.summary?.valid ?? importRows.filter((r) => r.status === 'valid' || r.status === 'created').length}`
                      : `已导入 ${importRes.summary?.created ?? 0}`}
                  </span>
                  {(importRes.summary?.skipped ?? 0) > 0 && <span className="pill pill-warn pill-xs">跳过 {importRes.summary.skipped}</span>}
                  {(importRes.summary?.failed ?? 0) > 0 && <span className="pill pill-danger pill-xs">异常 {importRes.summary.failed}</span>}
                </div>
              ) : (
                testRes && (
                  <div className="flex-inline-wrap">
                    <span className="pill pill-neutral pill-xs">共 {testRes.summary?.total ?? testRows.length}</span>
                    <span className="pill pill-success pill-xs"><CheckCircle2 size={11} strokeWidth={2} />通过 {testRes.summary?.passed ?? 0}</span>
                    {(testRes.summary?.failed ?? 0) > 0 && <span className="pill pill-danger pill-xs">失败 {testRes.summary.failed}</span>}
                  </div>
                )
              )}
            </div>

            {displayRows.length > 0 && (
              <div className="table-wrap" style={{ maxHeight: 220, overflowY: 'auto' }}>
                <table className="data-table tabular">
                  <thead>
                    <tr>
                      <th style={{ width: 48 }}>#</th>
                      <th>渠道名称</th>
                      <th style={{ width: 118 }}>状态</th>
                      <th>延迟 / 详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayRows.map((row) => (
                      <tr key={row.key}>
                        <td style={{ color: 'var(--meta)' }}>{row.num}</td>
                        <td style={{ fontWeight: 600 }}>{row.name}</td>
                        <td>{row.badge}</td>
                        <td style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>{row.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="modal-footer" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <button
          type="button"
          className={`btn ${testingNewlyImported ? 'btn-active-soft' : 'btn-secondary'} tabular`}
          disabled={busyAction !== null || targetTestIds.length === 0}
          onClick={() => void handleBatchTest()}
        >
          {busyAction === 'test' ? <span className="spinner" /> : <Activity size={14} strokeWidth={1.75} />}
          {testingNewlyImported
            ? `一键测活新导入渠道 (${importedChannelIds.length})`
            : existingIds.length > 0
              ? `一键测活当前渠道 (${existingIds.length})`
              : '一键测活新导入渠道'}
        </button>

        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <button type="button" className="btn btn-secondary" disabled={busyAction !== null} onClick={() => void handleRunImport(true)}>
            {busyAction === 'dry-run' ? <span className="spinner" /> : <Eye size={14} strokeWidth={1.75} />}
            预演校验
          </button>
          <button type="button" className="btn btn-primary" disabled={busyAction !== null} onClick={() => void handleRunImport(false)}>
            {busyAction === 'import' ? <span className="spinner" /> : <Upload size={14} strokeWidth={1.75} />}
            确认批量导入
          </button>
        </div>
      </div>
    </Modal>
  );
}
