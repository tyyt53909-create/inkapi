import {
  Activity,
  AlertCircle,
  CheckCircle2,
  X,
} from 'lucide-react';
import { useState } from 'react';
import {
  ApiError,
  api,
  formatApiError,
  type KeyConnectivityTestResult,
} from '../api';
import { matchErrorGuideFromSummary } from '../content/phase1-ux-presets';

export function KeyConnectivityTestButton(props: {
  keyId: string;
  keyName?: string;
  mode?: 'user' | 'operator';
  variant?: 'button' | 'icon';
  onToast?: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { keyId, keyName, mode = 'user', variant = 'button', onToast } = props;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<KeyConnectivityTestResult | null>(null);

  const runTest = async () => {
    if (testing || !keyId) return;
    setTesting(true);
    setResult(null);
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      const res =
        mode === 'operator'
          ? await api.testOperatorKey(keyId)
          : await api.testUserKey(keyId);
      const elapsed = Math.max(
        1,
        Math.round(
          (typeof performance !== 'undefined' ? performance.now() : Date.now()) -
            started,
        ),
      );
      const normalized: KeyConnectivityTestResult = {
        ...res,
        latencyMs: res.latencyMs ?? res.ttftMs ?? elapsed,
        modelCount:
          res.modelCount ??
          (Array.isArray(res.models) ? res.models.length : undefined),
      };
      setResult(normalized);
      if (normalized.ok) {
        const modelInfo =
          typeof normalized.modelCount === 'number'
            ? ` · 可用 ${normalized.modelCount} 个模型`
            : '';
        onToast?.(
          `${keyName ? `「${keyName}」` : '子 Key '}连通性测试通过（${normalized.latencyMs}ms${modelInfo}）`,
          'success',
        );
      } else {
        const guide =
          normalized.errorGuide ??
          matchErrorGuideFromSummary(normalized.error, normalized.statusCode);
        onToast?.(
          guide?.title || normalized.error || '连通性测试未通过',
          'error',
        );
      }
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      const msg = formatApiError(
        err,
        '连通性测试失败',
        '后端连通性测试接口暂未就绪（404），可先复制命令在终端测试或前往试玩台验活',
      );
      const guide =
        status === 404
          ? {
              code: 'endpoint_not_ready',
              title: '后端测活接口暂未启用',
              explanation:
                '当前环境尚未开启 /test 探活接口，你可以直接前往「模型与试玩」发一句消息，或复制一键接入命令在终端验证。',
              actions: [],
            }
          : matchErrorGuideFromSummary(msg, status);
      setResult({
        ok: false,
        statusCode: status,
        error: msg,
        errorGuide: guide,
      });
      onToast?.(msg, 'error');
    } finally {
      setTesting(false);
    }
  };

  const latencyLabel =
    result?.latencyMs !== undefined && result.latencyMs !== null
      ? `${result.latencyMs}ms`
      : null;

  return (
    <span className="p1-keytest-inline">
      {variant === 'icon' ? (
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={() => void runTest()}
          disabled={testing}
          title="一键测试连通性"
          aria-label={`测试 ${keyName || '子 Key'} 连通性`}
        >
          {testing ? (
            <span className="spinner" />
          ) : (
            <Activity size={15} strokeWidth={1.7} />
          )}
        </button>
      ) : (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void runTest()}
          disabled={testing}
        >
          {testing ? (
            <span className="spinner" />
          ) : (
            <Activity size={13} strokeWidth={1.8} />
          )}
          {testing ? '测试中…' : '测试连通性'}
        </button>
      )}

      {result && (
        <span
          className={`pill pill-xs tabular ${result.ok ? 'pill-success' : 'pill-danger'}`}
          title={
            result.ok
              ? result.message || '子 Key 鉴权与模型路由畅通'
              : result.errorGuide?.explanation || result.error || '测试未通过'
          }
        >
          {result.ok ? (
            <CheckCircle2 size={11} strokeWidth={2.2} />
          ) : (
            <AlertCircle size={11} strokeWidth={2.2} />
          )}
          {result.ok ? (
            <span>
              畅通
              {latencyLabel ? ` · ${latencyLabel}` : ''}
              {typeof result.modelCount === 'number'
                ? ` · ${result.modelCount} 模型`
                : ''}
            </span>
          ) : (
            <span>{result.errorGuide?.title || '未通过'}</span>
          )}
          <button
            type="button"
            onClick={() => setResult(null)}
            aria-label="关闭测试结果"
            style={{
              appearance: 'none',
              border: 'none',
              background: 'transparent',
              padding: 0,
              marginLeft: 2,
              display: 'inline-flex',
              color: 'inherit',
              cursor: 'pointer',
            }}
          >
            <X size={11} strokeWidth={2} />
          </button>
        </span>
      )}
    </span>
  );
}
