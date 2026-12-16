import { Play } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  type ChannelProtocol,
  type PlaygroundRunResult,
} from '../api';
import { PROTOCOL_LABEL } from '../utils/format';
import { Modal, SegmentedControl } from './UiPrimitives';

const PROTOCOL_OPTIONS: Array<{ value: ChannelProtocol; label: string }> = [
  { value: 'openai-chat', label: 'OpenAI Chat' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openai-responses', label: 'Responses' },
];

export function PlaygroundModal(props: {
  open: boolean;
  models: string[];
  defaultModel: string;
  onClose: () => void;
  onRan?: () => void;
}) {
  const [model, setModel] = useState(props.defaultModel || 'deepseek-v4.1-flash');
  const [protocol, setProtocol] = useState<ChannelProtocol>('openai-chat');
  const [prompt, setPrompt] = useState('Reply with OK only.');
  const [sessionId, setSessionId] = useState('playground-demo');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<PlaygroundRunResult | null>(null);
  const [errMsg, setErrMsg] = useState('');

  useEffect(() => {
    if (!props.open) return;
    setModel((curr) => curr || props.defaultModel || 'deepseek-v4.1-flash');
    setErrMsg('');
  }, [props.open, props.defaultModel]);

  const handleRun = async (e: FormEvent) => {
    e.preventDefault();
    if (!model.trim() || !prompt.trim()) return;
    setRunning(true);
    setErrMsg('');
    try {
      const res = await api.runPlayground({
        model: model.trim(),
        protocol,
        prompt: prompt.trim(),
        sessionId: sessionId.trim() || undefined,
      });
      setResult(res);
      props.onRan?.();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : '试跑失败');
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal open={props.open} title="路由试跑" onClose={props.onClose}>
      <form onSubmit={handleRun}>
        <div className="form-grid">
          <div className="form-field full">
            <label className="form-label">模拟客户端协议</label>
            <SegmentedControl
              options={PROTOCOL_OPTIONS}
              value={protocol}
              onChange={setProtocol}
            />
          </div>

          <div className="form-field">
            <label className="form-label">请求模型</label>
            <input
              className="input mono"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="deepseek-v4.1-flash"
              required
            />
            {props.models.length > 0 && (
              <div className="chip-row" style={{ marginTop: 4 }}>
                {props.models.slice(0, 8).map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`chip mono ${model === m ? 'selected' : ''}`}
                    style={{ height: 24, fontSize: 11 }}
                    onClick={() => setModel(m)}
                  >
                    {m}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="form-field">
            <label className="form-label">会话 ID（连点两次可测粘性）</label>
            <input
              className="input mono"
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              placeholder="留空按内容指纹"
            />
          </div>

          <div className="form-field full">
            <label className="form-label">测试消息</label>
            <input
              className="input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="输入简短测试指令"
              required
            />
          </div>
        </div>

        {errMsg && (
          <div className="field-error" style={{ marginTop: 10 }}>
            {errMsg}
          </div>
        )}

        <div className="modal-footer" style={{ marginTop: 16 }}>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={props.onClose}
            disabled={running}
          >
            关闭
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={running}
          >
            {running ? (
              <span className="spinner" />
            ) : (
              <Play size={13} strokeWidth={2} />
            )}
            发送试跑
          </button>
        </div>
      </form>

      {result && (
        <div className="playground-result">
          <div className="flex-inline-wrap" style={{ marginBottom: 10 }}>
            <span
              className={`pill ${result.ok ? 'pill-success' : 'pill-danger'}`}
            >
              <span className="pill-dot" />
              {result.ok ? `HTTP ${result.statusCode}` : `失败 (${result.statusCode})`}
            </span>
            {result.channelName && (
              <span className="pill pill-neutral">{result.channelName}</span>
            )}
            {result.stickyHit && (
              <span className="pill pill-accent">粘性命中</span>
            )}
            {result.translated && result.upstreamProtocol && (
              <span className="pill pill-neutral">
                互转 → {PROTOCOL_LABEL[result.upstreamProtocol] ?? result.upstreamProtocol}
              </span>
            )}
            {result.durationMs !== undefined && (
              <span className="stat-meta tabular" style={{ margin: 0 }}>
                {result.durationMs}ms
              </span>
            )}
          </div>

          {result.attemptTrace.length > 0 && (
            <div className="trace-list" style={{ marginBottom: 10 }}>
              {result.attemptTrace.map((hop) => (
                <div
                  key={`${hop.attempt}-${hop.channelId}`}
                  className={`trace-item ${hop.ok ? 'ok' : 'fail'}`}
                >
                  <span className="trace-step tabular">#{hop.attempt}</span>
                  <span className="trace-name">{hop.channelName}</span>
                  <span className="trace-code tabular">
                    {hop.ok ? `200 OK` : `HTTP ${hop.statusCode}`}
                  </span>
                  <span className="trace-ms tabular">{hop.latencyMs}ms</span>
                  {hop.error && (
                    <span className="trace-err mono">{hop.error}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {result.ok && result.replyPreview ? (
            <div className="code-box" style={{ padding: '10px 12px', fontSize: 12 }}>
              <pre style={{ whiteSpace: 'pre-wrap' }}>{result.replyPreview}</pre>
            </div>
          ) : result.error ? (
            <div className="log-error-box">
              <div className="log-error-text mono">{result.error}</div>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
