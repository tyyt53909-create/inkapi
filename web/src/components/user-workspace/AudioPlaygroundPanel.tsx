import {
  Check,
  Copy,
  Download,
  KeyRound,
  Mic,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Volume2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  api,
  buildClientSampleWavBlob,
  formatApiError,
  type ApiKeyView,
  type AsrResponseFormat,
  type CatalogModelItem,
  type SpeechOutputFormat,
} from '../../api';
import { SegmentedControl } from '../UiPrimitives';
import {
  PLAYGROUND_MODE_OPTIONS,
  type PlaygroundMode,
} from './PlaygroundArenaPanel';

export type AudioSubMode = 'tts' | 'asr';

const AUDIO_SUB_MODE_OPTIONS: Array<{ value: AudioSubMode; label: string }> = [
  { value: 'tts', label: '文字转语音 (TTS)' },
  { value: 'asr', label: '语音转文字 (ASR)' },
];

const TTS_STARTER_TEXTS = [
  '欢迎使用 Flash Studio 统一网关，每一笔调用都经由微元零和账本实时核验。',
  '清晨的阳光洒在极简木质书桌上，一切井然有序。',
  'Simplicity is about subtracting the obvious and adding the meaningful.',
];

const VOICE_PRESETS = [
  'alloy',
  'nova',
  'shimmer',
  'echo',
  'onyx',
  'fable',
] as const;

const SPEECH_FORMATS: SpeechOutputFormat[] = [
  'mp3',
  'wav',
  'opus',
  'aac',
  'flac',
];

const SPEED_PRESETS = [0.75, 1.0, 1.25, 1.5] as const;

const MAX_SPEECH_HISTORY = 10;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const ASR_FORMATS: Array<{ value: AsrResponseFormat; label: string }> = [
  { value: 'json', label: 'JSON 纯文本' },
  { value: 'verbose_json', label: '详细时间轴 JSON' },
  { value: 'text', label: '纯文本 (TXT)' },
  { value: 'srt', label: 'SRT 字幕' },
  { value: 'vtt', label: 'VTT 字幕' },
];

interface SpeechRunItem {
  id: string;
  model: string;
  voice: string;
  format: SpeechOutputFormat;
  inputPreview: string;
  charCount: number;
  byteLength: number;
  durationMs: number;
  estimatedCredits: number | null;
  objectUrl: string;
}

interface TranscriptionRunItem {
  id: string;
  model: string;
  fileName: string;
  fileBytes: number;
  format: AsrResponseFormat;
  text: string;
  language?: string;
  audioDurationSec?: number;
  durationMs: number;
}

function fmtCredits(val: number): string {
  if (!Number.isFinite(val) || Math.abs(val) < 0.00005) return '0';
  if (val < 0.01) return String(Number(val.toFixed(4)));
  if (val < 100) return String(Math.round(val * 100) / 100);
  return (Math.round(val * 10) / 10).toLocaleString('zh-CN', {
    maximumFractionDigits: 1,
  });
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AudioPlaygroundPanel(props: {
  initialSubMode: AudioSubMode;
  onSubModeChange: (sub: AudioSubMode) => void;
  onModeChange: (mode: PlaygroundMode) => void;
  speechModelIds: string[];
  selectedSpeechModel: string;
  onSelectSpeechModel: (id: string) => void;
  asrModelIds: string[];
  selectedAsrModel: string;
  onSelectAsrModel: (id: string) => void;
  enabledKeys: ApiKeyView[];
  selectedKeyId: string;
  onSelectKeyId: (id: string) => void;
  creatingKey: boolean;
  onQuickMintKey: () => void;
  catalog: CatalogModelItem[];
  unitName: string;
  isMobile: boolean;
  onReloadBase: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const {
    initialSubMode,
    speechModelIds,
    selectedSpeechModel,
    asrModelIds,
    selectedAsrModel,
    enabledKeys,
    selectedKeyId,
    creatingKey,
    catalog,
    unitName,
    isMobile,
    onToast,
  } = props;

  const [subMode, setSubMode] = useState<AudioSubMode>(initialSubMode);
  useEffect(() => {
    setSubMode(initialSubMode);
  }, [initialSubMode]);

  // TTS State
  const [customSpeechModel, setCustomSpeechModel] = useState('tts-1');
  const [speechText, setSpeechText] = useState(TTS_STARTER_TEXTS[0]!);
  const [voice, setVoice] = useState('alloy');
  const [speechFormat, setSpeechFormat] = useState<SpeechOutputFormat>('mp3');
  const [speed, setSpeed] = useState<number>(1.0);
  const [ttsRunning, setTtsRunning] = useState(false);
  const [ttsError, setTtsError] = useState('');
  const [speechRuns, setSpeechRuns] = useState<SpeechRunItem[]>([]);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());

  // ASR State
  const [customAsrModel, setCustomAsrModel] = useState('whisper-1');
  const [selectedFile, setSelectedFile] = useState<{
    blob: Blob;
    name: string;
  } | null>(null);
  const [asrLanguage, setAsrLanguage] = useState('');
  const [asrFormat, setAsrFormat] = useState<AsrResponseFormat>('json');
  const [asrPrompt, setAsrPrompt] = useState('');
  const [asrRunning, setAsrRunning] = useState(false);
  const [asrError, setAsrError] = useState('');
  const [asrResult, setAsrResult] = useState<TranscriptionRunItem | null>(null);
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const asrAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const urls = objectUrlsRef.current;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      ttsAbortRef.current?.abort();
      asrAbortRef.current?.abort();
      for (const u of urls) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
      urls.clear();
    };
  }, []);

  const stopAll = () => {
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    asrAbortRef.current?.abort();
    asrAbortRef.current = null;
    setTtsRunning(false);
    setAsrRunning(false);
  };

  const clearSpeechRuns = () => {
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    setTtsRunning(false);
    for (const r of speechRuns) {
      try {
        URL.revokeObjectURL(r.objectUrl);
      } catch {
        // ignore
      }
      objectUrlsRef.current.delete(r.objectUrl);
    }
    setSpeechRuns([]);
    setTtsError('');
  };

  const effectiveSpeechModel =
    speechModelIds.length > 0 ? selectedSpeechModel : customSpeechModel.trim();
  const effectiveAsrModel =
    asrModelIds.length > 0 ? selectedAsrModel : customAsrModel.trim();

  const charCount = Array.from(speechText).length;

  const handleSynthesize = async () => {
    if (ttsRunning) return;
    if (!selectedKeyId) {
      onToast('请先选择或一键生成用于试玩的子 Key', 'info');
      return;
    }
    if (!effectiveSpeechModel) {
      onToast('请选择或输入语音合成模型 ID', 'info');
      return;
    }
    const trimmedInput = speechText.trim();
    if (!trimmedInput) {
      onToast('请输入需要合成语音的文本', 'info');
      return;
    }
    if (charCount > 4096) {
      onToast('单次合成文本不能超过 4096 个字符', 'error');
      return;
    }

    ttsAbortRef.current?.abort();
    const controller = new AbortController();
    ttsAbortRef.current = controller;
    setTtsRunning(true);
    setTtsError('');

    try {
      const res = await api.playgroundSynthesizeSpeech(
        {
          keyId: selectedKeyId,
          model: effectiveSpeechModel,
          input: trimmedInput,
          voice: voice.trim() || 'alloy',
          responseFormat: speechFormat,
          speed,
        },
        controller.signal,
      );
      if (!mountedRef.current || controller.signal.aborted) return;

      const objUrl = URL.createObjectURL(res.blob);
      objectUrlsRef.current.add(objUrl);

      const catItem = catalog.find((m) => m.id === effectiveSpeechModel);
      const estCredits = catItem
        ? (Array.from(trimmedInput).length * catItem.inputPerMCredits) /
            1_000_000 +
          (catItem.perRequestCredits ?? 0)
        : null;

      setSpeechRuns((prev) => {
        const next = [
          {
            id: `tts_${Date.now().toString(36)}`,
            model: effectiveSpeechModel,
            voice: voice.trim() || 'alloy',
            format: speechFormat,
            inputPreview:
              trimmedInput.length > 90
                ? `${trimmedInput.slice(0, 90)}…`
                : trimmedInput,
            charCount: Array.from(trimmedInput).length,
            byteLength: res.byteLength,
            durationMs: res.durationMs,
            estimatedCredits: estCredits,
            objectUrl: objUrl,
          },
          ...prev,
        ];
        if (next.length > MAX_SPEECH_HISTORY) {
          for (const evicted of next.slice(MAX_SPEECH_HISTORY)) {
            try {
              URL.revokeObjectURL(evicted.objectUrl);
            } catch {
              // ignore
            }
            objectUrlsRef.current.delete(evicted.objectUrl);
          }
          return next.slice(0, MAX_SPEECH_HISTORY);
        }
        return next;
      });
      props.onReloadBase();
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setTtsError(formatApiError(err, '语音合成失败'));
    } finally {
      if (mountedRef.current && ttsAbortRef.current === controller) {
        setTtsRunning(false);
        ttsAbortRef.current = null;
      }
    }
  };

  const handleUseSampleWav = () => {
    const sampleBlob = buildClientSampleWavBlob(600, 440);
    setSelectedFile({
      blob: sampleBlob,
      name: 'flash-studio-sample-16k.wav',
    });
    setAsrError('');
    onToast('已载入内置 16kHz 测试音频样本', 'info');
  };

  const handleTranscribe = async () => {
    if (asrRunning) return;
    if (!selectedKeyId) {
      onToast('请先选择或一键生成用于试玩的子 Key', 'info');
      return;
    }
    if (!effectiveAsrModel) {
      onToast('请选择或输入语音转写模型 ID', 'info');
      return;
    }
    if (!selectedFile) {
      onToast('请先上传音频文件或点击「填入测试样本」', 'info');
      return;
    }

    asrAbortRef.current?.abort();
    const controller = new AbortController();
    asrAbortRef.current = controller;
    setAsrRunning(true);
    setAsrError('');

    try {
      const res = await api.playgroundTranscribeAudio(
        {
          keyId: selectedKeyId,
          model: effectiveAsrModel,
          file: selectedFile.blob,
          fileName: selectedFile.name,
          language: asrLanguage || undefined,
          prompt: asrPrompt.trim() || undefined,
          responseFormat: asrFormat,
        },
        controller.signal,
      );
      if (!mountedRef.current || controller.signal.aborted) return;
      setAsrResult({
        id: `asr_${Date.now().toString(36)}`,
        model: effectiveAsrModel,
        fileName: selectedFile.name,
        fileBytes: selectedFile.blob.size,
        format: asrFormat,
        text: res.text,
        language: res.language,
        audioDurationSec: res.durationSec,
        durationMs: res.durationMs,
      });
      props.onReloadBase();
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setAsrError(formatApiError(err, '语音转写失败'));
    } finally {
      if (mountedRef.current && asrAbortRef.current === controller) {
        setAsrRunning(false);
        asrAbortRef.current = null;
      }
    }
  };

  const copyTranscript = async () => {
    if (!asrResult?.text) return;
    try {
      await navigator.clipboard.writeText(asrResult.text);
      setCopiedTranscript(true);
      onToast('转写文本已复制', 'success');
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedTranscript(false);
      }, 1600);
    } catch {
      onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const btnMinH = isMobile ? 44 : 34;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div
        className="ws-filter-bar"
        style={{ marginBottom: 0, alignItems: 'center' }}
      >
        <div
          className="flex-inline-wrap"
          style={{ gap: 8, maxWidth: '100%', minWidth: 0 }}
        >
          <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
            <SegmentedControl
              options={PLAYGROUND_MODE_OPTIONS}
              value="audio"
              onChange={(nextMode) => {
                if (nextMode !== 'audio') {
                  stopAll();
                  props.onModeChange(nextMode);
                }
              }}
              ariaLabel="试玩模式切换"
            />
          </div>
          {enabledKeys.length === 0 ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ minHeight: btnMinH }}
              onClick={props.onQuickMintKey}
              disabled={creatingKey}
            >
              <KeyRound size={13} strokeWidth={1.7} />
              {creatingKey ? '生成中…' : '一键生成试玩 Key'}
            </button>
          ) : (
            <select
              className="select"
              style={{ width: 'auto', minWidth: 148, minHeight: btnMinH }}
              value={selectedKeyId}
              onChange={(e) => props.onSelectKeyId(e.target.value)}
              aria-label="选择试玩子 Key"
            >
              {enabledKeys.map((k) => (
                <option key={k.id} value={k.id}>
                  Key: {k.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <SegmentedControl
            options={AUDIO_SUB_MODE_OPTIONS}
            value={subMode}
            onChange={(next) => {
              setSubMode(next);
              props.onSubModeChange(next);
            }}
            ariaLabel="语音试玩子模式"
          />
          {subMode === 'tts' && speechRuns.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ minHeight: btnMinH }}
              onClick={clearSpeechRuns}
            >
              <Trash2 size={13} strokeWidth={1.65} />
              清空音频
            </button>
          )}
        </div>
      </div>

      {subMode === 'tts' ? (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: isMobile
              ? 'minmax(0, 1fr)'
              : 'minmax(280px, 360px) minmax(0, 1fr)',
            gap: 16,
            alignItems: 'start',
          }}
        >
          <div
            style={{
              padding: 16,
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-soft)',
              background: 'var(--surface-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div className="form-field">
              <label className="form-label" htmlFor="pg-tts-model">
                语音合成模型
              </label>
              {speechModelIds.length > 0 ? (
                <select
                  id="pg-tts-model"
                  className="select mono"
                  style={{ minHeight: btnMinH }}
                  value={selectedSpeechModel}
                  onChange={(e) => props.onSelectSpeechModel(e.target.value)}
                >
                  {speechModelIds.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="pg-tts-model"
                  className="input mono"
                  value={customSpeechModel}
                  onChange={(e) => setCustomSpeechModel(e.target.value)}
                  placeholder="例如：tts-1 或 FunAudioLLM/CosyVoice2-0.5B"
                />
              )}
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="pg-tts-voice">
                音色 Voice
              </label>
              <input
                id="pg-tts-voice"
                className="input mono"
                value={voice}
                onChange={(e) => setVoice(e.target.value)}
                placeholder="alloy / alex / FunAudioLLM..."
                maxLength={64}
              />
              <div className="chip-row" style={{ marginTop: 4 }}>
                {VOICE_PRESETS.map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`chip mono ${voice === v ? 'selected' : ''}`}
                    style={{ minHeight: isMobile ? 38 : 26, fontSize: 11.5 }}
                    onClick={() => setVoice(v)}
                  >
                    {v}
                  </button>
                ))}
              </div>
            </div>

            <div className="form-grid" style={{ gap: 10 }}>
              <div className="form-field">
                <label className="form-label" htmlFor="pg-tts-format">
                  输出格式
                </label>
                <select
                  id="pg-tts-format"
                  className="select mono"
                  style={{ minHeight: btnMinH }}
                  value={speechFormat}
                  onChange={(e) =>
                    setSpeechFormat(e.target.value as SpeechOutputFormat)
                  }
                >
                  {SPEECH_FORMATS.map((fmt) => (
                    <option key={fmt} value={fmt}>
                      {fmt.toUpperCase()}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="pg-tts-speed">
                  语速倍率
                </label>
                <select
                  id="pg-tts-speed"
                  className="select tabular"
                  style={{ minHeight: btnMinH }}
                  value={String(speed)}
                  onChange={(e) => setSpeed(Number(e.target.value))}
                >
                  {SPEED_PRESETS.map((sp) => (
                    <option key={sp} value={String(sp)}>
                      {sp.toFixed(2)}x
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="form-field">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <label className="form-label" htmlFor="pg-tts-input">
                  合成文本
                </label>
                <span
                  className="tabular"
                  style={{
                    fontSize: 11.5,
                    color: charCount > 4096 ? 'var(--danger)' : 'var(--meta)',
                  }}
                >
                  {charCount} / 4096 字
                </span>
              </div>
              <textarea
                id="pg-tts-input"
                className="textarea"
                rows={4}
                value={speechText}
                onChange={(e) => setSpeechText(e.target.value)}
                placeholder="输入需要朗读的文字…"
              />
              <div className="chip-row" style={{ marginTop: 4 }}>
                {TTS_STARTER_TEXTS.map((sample, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="chip"
                    style={{ minHeight: isMobile ? 38 : 26, fontSize: 11.5 }}
                    onClick={() => setSpeechText(sample)}
                  >
                    示例 {idx + 1}
                  </button>
                ))}
              </div>
            </div>

            {ttsError && <div className="field-error">{ttsError}</div>}

            <div style={{ display: 'flex', gap: 8 }}>
              {ttsRunning ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ width: '100%', minHeight: btnMinH }}
                  onClick={stopAll}
                >
                  <Square size={13} strokeWidth={2} />
                  停止合成
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: '100%', minHeight: btnMinH }}
                  onClick={() => void handleSynthesize()}
                >
                  <Volume2 size={15} strokeWidth={1.8} />
                  生成语音
                </button>
              )}
            </div>
          </div>

          <div
            style={{
              minHeight: 280,
              padding: 16,
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-soft)',
              background: 'var(--bg)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            {speechRuns.length === 0 ? (
              <div
                className="empty-state"
                style={{ padding: '56px 16px', margin: 'auto 0' }}
              >
                <Volume2 size={28} strokeWidth={1.5} color="var(--meta)" />
                <span>选择音色并输入文本，生成的音频可在线试听或下载</span>
              </div>
            ) : (
              speechRuns.map((run) => (
                <div
                  key={run.id}
                  style={{
                    padding: 14,
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--border-soft)',
                    background: 'var(--surface-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div
                    className="flex-inline-wrap"
                    style={{ justifyContent: 'space-between', gap: 8 }}
                  >
                    <div className="flex-inline-wrap" style={{ gap: 6 }}>
                      <span className="mono" style={{ fontWeight: 600, fontSize: 13 }}>
                        {run.model}
                      </span>
                      <span className="pill pill-neutral pill-xs mono">
                        {run.voice}
                      </span>
                      <span className="pill pill-neutral pill-xs mono">
                        {run.format.toUpperCase()}
                      </span>
                    </div>
                    <a
                      href={run.objectUrl}
                      download={`speech-${run.id}.${run.format}`}
                      className="btn btn-secondary btn-sm"
                      style={{ minHeight: isMobile ? 40 : 28 }}
                    >
                      <Download size={13} strokeWidth={1.7} />
                      下载
                    </a>
                  </div>

                  <div style={{ fontSize: 13, color: 'var(--fg-2)' }}>
                    {run.inputPreview}
                  </div>

                  {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                  <audio
                    controls
                    preload="metadata"
                    src={run.objectUrl}
                    style={{ width: '100%', height: 38 }}
                  />

                  <div
                    className="tabular"
                    style={{ fontSize: 11.5, color: 'var(--meta)' }}
                  >
                    耗时 {run.durationMs}ms · {fmtBytes(run.byteLength)} ·{' '}
                    {run.charCount} 字
                    {run.estimatedCredits !== null &&
                      ` · 约 ${fmtCredits(run.estimatedCredits)} ${unitName}`}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: isMobile
              ? 'minmax(0, 1fr)'
              : 'minmax(280px, 360px) minmax(0, 1fr)',
            gap: 16,
            alignItems: 'start',
          }}
        >
          <div
            style={{
              padding: 16,
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-soft)',
              background: 'var(--surface-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div className="form-field">
              <label className="form-label" htmlFor="pg-asr-model">
                语音转写模型
              </label>
              {asrModelIds.length > 0 ? (
                <select
                  id="pg-asr-model"
                  className="select mono"
                  style={{ minHeight: btnMinH }}
                  value={selectedAsrModel}
                  onChange={(e) => props.onSelectAsrModel(e.target.value)}
                >
                  {asrModelIds.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="pg-asr-model"
                  className="input mono"
                  value={customAsrModel}
                  onChange={(e) => setCustomAsrModel(e.target.value)}
                  placeholder="例如：whisper-1 或 FunAudioLLM/SenseVoiceSmall"
                />
              )}
            </div>

            <div className="form-field">
              <label className="form-label">音频文件（最大 25 MB）</label>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,video/mp4,video/webm,.mp3,.wav,.m4a,.ogg,.flac,.webm"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.currentTarget.value = '';
                  if (!f) return;
                  if (f.size > MAX_UPLOAD_BYTES) {
                    setAsrError('所选音频文件超过 25 MB 上限，请压缩后再试');
                    onToast('音频文件不能超过 25 MB', 'error');
                    return;
                  }
                  setSelectedFile({ blob: f, name: f.name });
                  setAsrError('');
                }}
              />
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ minHeight: btnMinH }}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={13} strokeWidth={1.7} />
                  选择本地音频
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ minHeight: btnMinH }}
                  onClick={handleUseSampleWav}
                >
                  <Sparkles size={13} strokeWidth={1.7} />
                  填入测试样本
                </button>
              </div>
              {selectedFile && (
                <div
                  className="tabular"
                  style={{
                    marginTop: 6,
                    fontSize: 12,
                    color: 'var(--fg-2)',
                    wordBreak: 'break-all',
                  }}
                >
                  已选：{selectedFile.name}（{fmtBytes(selectedFile.blob.size)}）
                </div>
              )}
            </div>

            <div className="form-grid" style={{ gap: 10 }}>
              <div className="form-field">
                <label className="form-label" htmlFor="pg-asr-lang">
                  音频语言
                </label>
                <select
                  id="pg-asr-lang"
                  className="select"
                  style={{ minHeight: btnMinH }}
                  value={asrLanguage}
                  onChange={(e) => setAsrLanguage(e.target.value)}
                >
                  <option value="">自动识别</option>
                  <option value="zh">中文 (zh)</option>
                  <option value="en">英文 (en)</option>
                  <option value="ja">日文 (ja)</option>
                </select>
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="pg-asr-format">
                  返回格式
                </label>
                <select
                  id="pg-asr-format"
                  className="select"
                  style={{ minHeight: btnMinH }}
                  value={asrFormat}
                  onChange={(e) =>
                    setAsrFormat(e.target.value as AsrResponseFormat)
                  }
                >
                  {ASR_FORMATS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="pg-asr-prompt">
                上下文术语提示（可选）
              </label>
              <input
                id="pg-asr-prompt"
                className="input"
                value={asrPrompt}
                onChange={(e) => setAsrPrompt(e.target.value)}
                placeholder="例如：专有名词 Flash Studio、微元账本"
                maxLength={400}
              />
            </div>

            {asrError && <div className="field-error">{asrError}</div>}

            <div>
              {asrRunning ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ width: '100%', minHeight: btnMinH }}
                  onClick={stopAll}
                >
                  <Square size={13} strokeWidth={2} />
                  停止转写
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: '100%', minHeight: btnMinH }}
                  onClick={() => void handleTranscribe()}
                >
                  <Mic size={15} strokeWidth={1.8} />
                  开始转写
                </button>
              )}
            </div>
          </div>

          <div
            style={{
              minHeight: 280,
              padding: 16,
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-soft)',
              background: 'var(--bg)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            {!asrResult ? (
              <div
                className="empty-state"
                style={{ padding: '56px 16px', margin: 'auto 0' }}
              >
                <Mic size={28} strokeWidth={1.5} color="var(--meta)" />
                <span>上传音频或载入测试样本，即可输出文字或字幕时间轴</span>
              </div>
            ) : (
              <>
                <div
                  className="flex-inline-wrap"
                  style={{ justifyContent: 'space-between', gap: 8 }}
                >
                  <div className="flex-inline-wrap" style={{ gap: 6 }}>
                    <span className="mono" style={{ fontWeight: 600, fontSize: 13 }}>
                      {asrResult.model}
                    </span>
                    <span className="pill pill-neutral pill-xs mono">
                      {asrResult.format.toUpperCase()}
                    </span>
                    {asrResult.language && (
                      <span className="pill pill-neutral pill-xs mono">
                        {asrResult.language}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ minHeight: isMobile ? 40 : 28 }}
                    onClick={() => void copyTranscript()}
                  >
                    {copiedTranscript ? (
                      <Check size={13} strokeWidth={2} color="var(--success)" />
                    ) : (
                      <Copy size={13} strokeWidth={1.7} />
                    )}
                    复制结果
                  </button>
                </div>

                <pre
                  style={{
                    margin: 0,
                    padding: 14,
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--surface-subtle)',
                    border: '1px solid var(--border-soft)',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    fontFamily:
                      asrResult.format === 'srt' || asrResult.format === 'vtt'
                        ? 'var(--font-mono)'
                        : 'var(--font-sans)',
                    fontSize: 13.5,
                    lineHeight: 1.65,
                    color: 'var(--fg)',
                  }}
                >
                  {asrResult.text || '（未检测到有效语音内容）'}
                </pre>

                <div
                  className="tabular"
                  style={{ fontSize: 11.5, color: 'var(--meta)' }}
                >
                  耗时 {asrResult.durationMs}ms · {asrResult.fileName}（
                  {fmtBytes(asrResult.fileBytes)}）
                  {asrResult.audioDurationSec !== undefined &&
                    ` · 音频时长 ${asrResult.audioDurationSec.toFixed(1)}s`}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
