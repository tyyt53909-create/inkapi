import {
  Ban,
  Calculator,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  Image as ImageIcon,
  Layers,
  Receipt,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  resolveSafeGeneratedImageSrc,
  formatApiError,
  formatTimeShort,
  type MeMediaCatalogItem,
  type MeMediaQuoteResponse,
  type MeMediaTaskView,
} from '../../api';
import { SegmentedControl } from '../UiPrimitives';

const STARTER_PROMPTS = [
  '极简主义建筑摄影：清晨阳光穿过清水混凝土几何天井，干净留白',
  '浅米色纸张桌面俯拍，银色笔记本与陶瓷杯，自然柔和光影',
  '东方水墨留白远山薄雾，细腻宣纸纹理',
];

const OPERATION_OPTIONS: Array<{
  value: 'image_generate' | 'image_edit';
  label: string;
}> = [
  { value: 'image_generate', label: '文生图' },
  { value: 'image_edit', label: '图像编辑' },
];

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `idem_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  }
  return `idem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function fmtCreditsMicro(raw: string | number | undefined): string {
  if (raw === undefined || raw === null || raw === '') return '0';
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) return '—';
  return (value / 10_000).toLocaleString('zh-CN', { maximumFractionDigits: 4 });
}

function taskStatusMeta(task: MeMediaTaskView): {
  label: string;
  cls: string;
} {
  if (task.status === 'completed') {
    return { label: '已完成', cls: 'pill-success' };
  }
  if (task.status === 'failed') {
    return { label: '已失败', cls: 'pill-danger' };
  }
  if (task.status === 'cancelled') {
    return { label: '已取消', cls: 'pill-neutral' };
  }
  if (task.phase === 'reconciling') {
    return { label: '核对中', cls: 'pill-warn' };
  }
  if (task.phase === 'queued') {
    return { label: '排队中', cls: 'pill-accent' };
  }
  if (task.phase === 'collecting' || task.phase === 'settling') {
    return { label: '收图中', cls: 'pill-accent' };
  }
  return { label: '生成中', cls: 'pill-accent' };
}

function billingStatusMeta(status: MeMediaTaskView['billing']['status']): {
  label: string;
  cls: string;
} {
  switch (status) {
    case 'settled':
      return { label: '已扣费', cls: 'pill-success' };
    case 'released':
      return { label: '已解冻', cls: 'pill-neutral' };
    case 'reconciling':
      return { label: '待核账', cls: 'pill-warn' };
    default:
      return { label: '已冻结', cls: 'pill-accent' };
  }
}

export function MediaImageStudioPanel(props: {
  fallbackImageModels: string[];
  selectedImageModel: string;
  onSelectImageModel: (id: string) => void;
  selectedKeyId: string;
  unitName: string;
  isMobile: boolean;
  onReloadBase: () => void;
  onViewLedgerForRequest?: (requestId: string) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const {
    fallbackImageModels,
    selectedImageModel,
    onSelectImageModel,
    selectedKeyId,
    unitName,
    isMobile,
    onReloadBase,
    onViewLedgerForRequest,
    onToast,
  } = props;

  const btnMinH = isMobile ? 44 : 36;

  const [operation, setOperation] = useState<'image_generate' | 'image_edit'>(
    'image_generate',
  );
  const [prompt, setPrompt] = useState('');
  const [size, setSize] = useState('1024x1024');
  const [quality, setQuality] = useState('standard');
  const [count, setCount] = useState(1);

  // Edit uploads
  const [uploadImages, setUploadImages] = useState<File[]>([]);
  const [uploadPreviewUrls, setUploadPreviewUrls] = useState<string[]>([]);
  const [maskFile, setMaskFile] = useState<File | null>(null);
  const [maskPreviewUrl, setMaskPreviewUrl] = useState<string | null>(null);

  // Catalog & Quote
  const [catalogItems, setCatalogItems] = useState<MeMediaCatalogItem[]>([]);
  const [asyncEnabled, setAsyncEnabled] = useState(true);
  const [catalogKey, setCatalogKey] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [reload, setReload] = useState(0);
  const [syncResult, setSyncResult] = useState<{ keyId: string; images: string[] } | null>(null);
  const syncImages = syncResult?.keyId === selectedKeyId ? syncResult.images : [];
  const [preview, setPreview] = useState<{
    draft: string;
    quote: MeMediaQuoteResponse;
  } | null>(null);
  const catalogReady = Boolean(selectedKeyId) && catalogKey === selectedKeyId;
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState('');

  // Fixed per-operation Idempotency-Key (reused across retries until form changes!)
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    createIdempotencyKey(),
  );
  const lastDraftSigRef = useRef<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [canRetrySameKey, setCanRetrySameKey] = useState(false);

  // Persistent task history & visibility-aware polling
  const [tasks, setTasks] = useState<MeMediaTaskView[]>([]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [refetchingId, setRefetchingId] = useState<string | null>(null);
  const prevProcessingCountRef = useRef(0);

  // Load media catalog (zero upstream calls)
  useEffect(() => {
    let current = true;
    setCatalogKey(null);
    setCatalogError('');
    setSyncResult(null);
    void api.getMeMediaCatalog(selectedKeyId || undefined).then((res) => {
      if (!current) return;
      setCatalogItems(res.asyncTasksEnabled ? res.items : []);
      setAsyncEnabled(res.asyncTasksEnabled);
      if (!res.asyncTasksEnabled) setCanRetrySameKey(false);
      if (!res.asyncTasksEnabled) setOperation('image_generate');
      setCatalogKey(selectedKeyId);
    }).catch((err) => {
      if (current) setCatalogError(formatApiError(err, '暂时无法加载图片模型'));
    });
    return () => { current = false; };
  }, [selectedKeyId, reload]);

  const opCatalogItems = useMemo(
    () => catalogItems.filter((item) => item.operation === operation),
    [catalogItems, operation],
  );

  const modelOptions = useMemo(() => {
    const fromCatalog = opCatalogItems.map((i) => i.model);
    if (fromCatalog.length > 0) return Array.from(new Set(fromCatalog));
    return fallbackImageModels;
  }, [opCatalogItems, fallbackImageModels]);

  // Keep selectedImageModel aligned with available options for chosen operation
  useEffect(() => {
    if (modelOptions.length === 0) return;
    if (!selectedImageModel || !modelOptions.includes(selectedImageModel)) {
      onSelectImageModel(modelOptions[0]!);
    }
  }, [modelOptions, selectedImageModel, onSelectImageModel]);

  const activeCatalogItem = useMemo(
    () =>
      opCatalogItems.find((i) => i.model === selectedImageModel.trim()) ?? null,
    [opCatalogItems, selectedImageModel],
  );

  const sizeOptions = useMemo(
    () =>
      activeCatalogItem && activeCatalogItem.allowedSizes.length > 0
        ? activeCatalogItem.allowedSizes
        : ['1024x1024', '1024x1792', '1792x1024', '512x512'],
    [activeCatalogItem],
  );
  const qualityOptions = useMemo(
    () =>
      activeCatalogItem && activeCatalogItem.allowedQualities.length > 0
        ? activeCatalogItem.allowedQualities
        : ['standard', 'hd'],
    [activeCatalogItem],
  );
  const maxBatchN = activeCatalogItem?.maxBatchN ?? 4;

  useEffect(() => {
    if (sizeOptions.length > 0 && !sizeOptions.includes(size)) {
      setSize(activeCatalogItem?.defaultSize ?? sizeOptions[0]!);
    }
  }, [sizeOptions, size, activeCatalogItem]);

  useEffect(() => {
    if (qualityOptions.length > 0 && !qualityOptions.includes(quality)) {
      setQuality(activeCatalogItem?.defaultQuality ?? qualityOptions[0]!);
    }
  }, [qualityOptions, quality, activeCatalogItem]);

  useEffect(() => {
    if (count > maxBatchN) setCount(maxBatchN);
  }, [count, maxBatchN]);

  // Rotate Idempotency-Key ONLY when user edits form inputs — NEVER on network retry!
  const draftSignature = useMemo(() => {
    const imgSig = uploadImages
      .map((f) => `${f.name}:${f.size}:${f.lastModified}`)
      .join(',');
    const maskSig = maskFile
      ? `${maskFile.name}:${maskFile.size}:${maskFile.lastModified}`
      : '';
    return `${selectedKeyId}|${operation}|${selectedImageModel}|${prompt}|${size}|${quality}|${count}|${imgSig}|${maskSig}`;
  }, [
    selectedKeyId,
    operation,
    selectedImageModel,
    prompt,
    size,
    quality,
    count,
    uploadImages,
    maskFile,
  ]);

  useEffect(() => {
    if (lastDraftSigRef.current && lastDraftSigRef.current !== draftSignature) {
      setIdempotencyKey(createIdempotencyKey());
      setCanRetrySameKey(false);
      setSubmitError('');
    }
    lastDraftSigRef.current = draftSignature;
  }, [draftSignature]);

  // Manage local ObjectURLs cleanly
  useEffect(() => {
    const urls = uploadImages.map((f) => URL.createObjectURL(f));
    setUploadPreviewUrls(urls);
    return () => {
      for (const u of urls) URL.revokeObjectURL(u);
    };
  }, [uploadImages]);

  useEffect(() => {
    if (!maskFile) {
      setMaskPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(maskFile);
    setMaskPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [maskFile]);

  // Real-time quote via /api/me/media/quote (zero upstream calls)
  const quote = preview?.draft === draftSignature ? preview.quote : null;
  useEffect(() => {
    let current = true;
    setPreview(null);
    setQuoteError('');
    setQuoteLoading(false);
    const model = selectedImageModel.trim();
    if (!catalogReady || !asyncEnabled || !model) return;
    setQuoteLoading(true);
    const timer = setTimeout(() => {
      void api.quoteMeMedia({
        keyId: selectedKeyId,
        operation,
        model,
        prompt: prompt.trim() || 'quote preview',
        n: count,
        size,
        quality,
        inputImageCount:
          operation === 'image_edit' ? Math.max(1, uploadImages.length) : 0,
        hasMask: operation === 'image_edit' && Boolean(maskFile),
      }).then((res) => {
        if (!current) return;
        if (!res.asyncTasksEnabled) {
          setReload((n) => n + 1);
          return;
        }
        setPreview({ draft: draftSignature, quote: res });
      }).catch((err) => {
        if (current) setQuoteError(formatApiError(err, '当前规格暂不可报价'));
      }).finally(() => {
        if (current) setQuoteLoading(false);
      });
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [
    asyncEnabled, catalogReady, draftSignature, selectedKeyId, selectedImageModel,
    operation, prompt, count, size, quality, uploadImages.length, maskFile, reload,
  ]);

  // Persistent task list loader
  const refreshTasks = useCallback(
    async (silent = false) => {
      if (!silent) setTasksLoading(true);
      try {
        const res = await api.listMeMediaTasks({ limit: 30 });
        setTasks(res.items);
        const nowProcessing = res.items.filter(
          (t) => t.status === 'processing',
        ).length;
        if (prevProcessingCountRef.current > 0 && nowProcessing < prevProcessingCountRef.current) {
          onReloadBase();
        }
        prevProcessingCountRef.current = nowProcessing;
      } catch {
        // Non-fatal on background poll
      } finally {
        if (!silent) setTasksLoading(false);
      }
    },
    [onReloadBase],
  );

  useEffect(() => {
    void refreshTasks(false);
  }, [refreshTasks]);

  const hasActiveTasks = useMemo(
    () => tasks.some((t) => t.status === 'processing'),
    [tasks],
  );

  // Smart polling: ONLY when non-terminal tasks exist AND page is visible; sync immediately on return!
  useEffect(() => {
    if (typeof document === 'undefined') return;
    let timer: ReturnType<typeof setInterval> | null = null;

    const startIfVisible = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (!hasActiveTasks) return;
      if (document.visibilityState !== 'visible') return;
      timer = setInterval(() => {
        if (document.visibilityState === 'visible') {
          void refreshTasks(true);
        }
      }, 2_000);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refreshTasks(true);
        startIfVisible();
      } else if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    startIfVisible();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      if (timer) clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [hasActiveTasks, refreshTasks]);

  const readyToSubmit = catalogReady && !submitting &&
    modelOptions.includes(selectedImageModel) &&
    sizeOptions.includes(size) && qualityOptions.includes(quality) &&
    count <= maxBatchN &&
    (asyncEnabled
      ? quote?.ok && /^\d+$/.test(quote.reserved_credits_micro) && !quoteLoading
      : operation === 'image_generate');

  const handleSubmit = async () => {
    if (!readyToSubmit) return;
    const cleanModel = selectedImageModel.trim();
    const cleanPrompt = prompt.trim();
    if (!selectedKeyId) {
      onToast('请先选择或创建一把计费子 Key', 'info');
      return;
    }
    if (!cleanModel) {
      onToast('请选择图片模型', 'info');
      return;
    }
    if (!cleanPrompt) {
      onToast('请输入画面描述提示词', 'info');
      return;
    }
    if (operation === 'image_edit' && uploadImages.length === 0) {
      onToast('图像编辑需先上传至少 1 张底图', 'info');
      return;
    }

    setSubmitting(true);
    setSubmitError('');
    try {
      if (!asyncEnabled) {
        setSyncResult(null);
        const result = await api.playgroundGenerateImages({
          keyId: selectedKeyId,
          model: cleanModel,
          prompt: cleanPrompt,
          n: count,
          size,
          quality: quality === 'hd' ? 'hd' : 'standard',
        });
        onReloadBase();
        const images = (result.data ?? []).map(resolveSafeGeneratedImageSrc)
          .filter((src): src is string => src !== null);
        setSyncResult({ keyId: selectedKeyId, images });
        if (!images.length) setSubmitError('未收到可安全显示的图片，请先核对账单。');
        return;
      }
      if (!quote) return;
      const created = await api.submitMeMediaTask({
        maxCreditsMicro: quote.reserved_credits_micro,
        keyId: selectedKeyId,
        operation,
        model: cleanModel,
        prompt: cleanPrompt,
        n: count,
        size,
        quality,
        idempotencyKey,
        images: operation === 'image_edit' ? uploadImages : undefined,
        mask: operation === 'image_edit' ? maskFile : null,
      });
      setCanRetrySameKey(false);
      setTasks((prev) => {
        const filtered = prev.filter((t) => t.task_id !== created.task_id);
        return [created, ...filtered];
      });
      prevProcessingCountRef.current += 1;
      onReloadBase();
      onToast('任务已提交并冻结预算', 'success');
      // Rotate key ONLY after accepted 202 so a fresh submission gets a new key
      setIdempotencyKey(createIdempotencyKey());
    } catch (err) {
      if (lastDraftSigRef.current !== draftSignature) return;
      const priceChanged = err instanceof ApiError && err.code === 'max_credits_exceeded';
      if (priceChanged) {
        setPreview(null);
        setReload((n) => n + 1);
      }
      const msg = priceChanged
        ? '报价已变化，请核对最新冻结额度后再提交。'
        : formatApiError(err, asyncEnabled ? '任务提交失败' : '生成失败，请先核对账单。');
      setSubmitError(msg);
      setCanRetrySameKey(asyncEnabled && !priceChanged);
      onToast(msg, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelTask = async (taskId: string) => {
    setCancellingId(taskId);
    try {
      const updated = await api.cancelMeMediaTask(taskId);
      setTasks((prev) =>
        prev.map((t) => (t.task_id === taskId ? updated : t)),
      );
      onReloadBase();
      onToast(
        updated.status === 'cancelled'
          ? '任务已取消并释放冻结额度'
          : '已发出取消请求',
        'info',
      );
    } catch (err) {
      onToast(formatApiError(err, '取消任务失败'), 'error');
    } finally {
      setCancellingId(null);
    }
  };

  const handleRefetchTask = async (taskId: string) => {
    setRefetchingId(taskId);
    try {
      const fresh = await api.getMeMediaTask(taskId);
      setTasks((prev) => prev.map((t) => (t.task_id === taskId ? fresh : t)));
      onToast('已刷新任务状态与取件链接', 'success');
    } catch (err) {
      onToast(formatApiError(err, '刷新失败'), 'error');
    } finally {
      setRefetchingId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Mode switch & status notice */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        {asyncEnabled ? (
          <SegmentedControl
            options={OPERATION_OPTIONS}
            value={operation}
            onChange={setOperation}
            ariaLabel="切换文生图或图像编辑"
          />
        ) : (
          <span className="hint">同步试玩 · 请留在本页等候成图，历史任务仍可取件</span>
        )}
        {catalogError && <span className="field-error">{catalogError}</span>}
        {(catalogError || quoteError || !asyncEnabled) && (
          <button type="button" className="btn btn-ghost" disabled={submitting}
            onClick={() => setReload((n) => n + 1)}>刷新模型与报价</button>
        )}
      </div>

      {/* Spec controls */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: isMobile ? '1fr' : '1.4fr 0.8fr 0.7fr 0.8fr',
          gap: 10,
          alignItems: 'end',
        }}
      >
        <div className="form-field" style={{ margin: 0 }}>
          <label className="form-label">图片模型</label>
          {modelOptions.length > 0 ? (
            <select
              className="select mono"
              style={{ height: btnMinH, fontSize: 12.5 }}
              value={selectedImageModel}
              onChange={(e) => onSelectImageModel(e.target.value)}
              aria-label="选择图片模型"
            >
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="input mono"
              style={{ height: btnMinH, fontSize: 12.5 }}
              value={selectedImageModel}
              onChange={(e) => onSelectImageModel(e.target.value)}
              placeholder="flux-pro-1.1"
              aria-label="输入图片模型"
            />
          )}
        </div>

        <div className="form-field" style={{ margin: 0 }}>
          <label className="form-label">画幅尺寸</label>
          <select
            className="select mono"
            style={{ height: btnMinH, fontSize: 12.5 }}
            value={size}
            onChange={(e) => setSize(e.target.value)}
            aria-label="选择画幅尺寸"
          >
            {sizeOptions.map((sz) => (
              <option key={sz} value={sz}>
                {sz}
              </option>
            ))}
          </select>
        </div>

        <div className="form-field" style={{ margin: 0 }}>
          <label className="form-label">张数</label>
          <select
            className="select tabular"
            style={{ height: btnMinH, fontSize: 12.5 }}
            value={count}
            onChange={(e) => setCount(Number(e.target.value))}
            aria-label="选择生成张数"
          >
            {Array.from({ length: Math.max(1, maxBatchN) }, (_, i) => i + 1).map(
              (nVal) => (
                <option key={nVal} value={nVal}>
                  {nVal} 张
                </option>
              ),
            )}
          </select>
        </div>

        <div className="form-field" style={{ margin: 0 }}>
          <label className="form-label">画质</label>
          <select
            className="select"
            style={{ height: btnMinH, fontSize: 12.5 }}
            value={quality}
            onChange={(e) => setQuality(e.target.value)}
            aria-label="选择画质档位"
          >
            {qualityOptions.map((q) => (
              <option key={q} value={q}>
                {q}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Edit image & optional mask upload area */}
      {operation === 'image_edit' && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr',
            gap: 10,
          }}
        >
          <div
            style={{
              padding: 12,
              borderRadius: 'var(--radius-md)',
              border: '1px dashed var(--border)',
              background: 'var(--surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>参考底图（PNG/JPEG/WebP）</span>
              <label
                className="btn btn-secondary btn-sm"
                style={{ cursor: 'pointer', minHeight: isMobile ? 40 : 30 }}
              >
                <Upload size={12} strokeWidth={1.7} />
                选择底图
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  style={{ display: 'none' }}
                  aria-label="上传编辑底图"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []).slice(
                      0,
                      activeCatalogItem?.maxInputImages ?? 4,
                    );
                    if (files.length > 0) setUploadImages(files);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
            {uploadPreviewUrls.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {uploadPreviewUrls.map((url, idx) => (
                  <div
                    key={url}
                    style={{
                      position: 'relative',
                      width: 64,
                      height: 64,
                      borderRadius: 8,
                      overflow: 'hidden',
                      border: '1px solid var(--border-soft)',
                    }}
                  >
                    <img
                      src={url}
                      alt={`底图 ${idx + 1}`}
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                    />
                    <button
                      type="button"
                      aria-label={`移除底图 ${idx + 1}`}
                      onClick={() =>
                        setUploadImages((prev) => prev.filter((_, i) => i !== idx))
                      }
                      style={{
                        position: 'absolute',
                        top: 2,
                        right: 2,
                        width: 20,
                        height: 20,
                        borderRadius: 999,
                        border: 'none',
                        background: 'rgba(20,20,23,0.72)',
                        color: '#fff',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                      }}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <span style={{ fontSize: 12, color: 'var(--meta)' }}>
                原始文件名不会透传上游
              </span>
            )}
          </div>

          <div
            style={{
              padding: 12,
              borderRadius: 'var(--radius-md)',
              border: '1px dashed var(--border)',
              background: 'var(--surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                透明遮罩 Mask
                {activeCatalogItem?.maskRequired ? '（必填）' : '（可选）'}
              </span>
              <label
                className="btn btn-secondary btn-sm"
                style={{ cursor: 'pointer', minHeight: isMobile ? 40 : 30 }}
              >
                <Layers size={12} strokeWidth={1.7} />
                选择遮罩
                <input
                  type="file"
                  accept="image/png,image/webp"
                  style={{ display: 'none' }}
                  aria-label="上传透明遮罩"
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    if (file) setMaskFile(file);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
            {maskPreviewUrl ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <img
                  src={maskPreviewUrl}
                  alt="遮罩预览"
                  style={{
                    width: 64,
                    height: 64,
                    borderRadius: 8,
                    objectFit: 'cover',
                    border: '1px solid var(--border-soft)',
                  }}
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setMaskFile(null)}
                >
                  移除遮罩
                </button>
              </div>
            ) : (
              <span style={{ fontSize: 12, color: 'var(--meta)' }}>
                PNG/WebP 需包含透明通道（Alpha）
              </span>
            )}
          </div>
        </div>
      )}

      {/* Prompt + Live Quote + Submit */}
      <div
        style={{
          padding: isMobile ? 12 : 14,
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border-soft)',
          background: 'var(--surface)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <textarea
          className="input"
          rows={3}
          style={{
            resize: 'vertical',
            minHeight: 74,
            background: 'var(--bg)',
            lineHeight: 1.55,
          }}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={
            operation === 'image_edit'
              ? '描述希望修改的区域与视觉效果…'
              : '描述画面主体、构图、光线与质感…'
          }
          aria-label="图片提示词"
        />

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {STARTER_PROMPTS.map((tpl, idx) => (
              <button
                key={idx}
                type="button"
                className="chip"
                style={{ minHeight: isMobile ? 40 : 28, fontSize: 12 }}
                onClick={() => setPrompt(tpl)}
              >
                示例 {idx + 1}
              </button>
            ))}
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 10,
            }}
            className="tabular"
          >
            {quoteLoading ? (
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                实时报价中…
              </span>
            ) : quote ? (
              <span
                data-testid="media-live-quote"
                style={{ fontSize: 12.5, color: 'var(--fg-2)' }}
              >
                <Calculator
                  size={12}
                  strokeWidth={1.7}
                  style={{ verticalAlign: -2, marginRight: 4 }}
                />
                预估冻结{' '}
                <strong>
                  {fmtCreditsMicro(quote.reserved_credits_micro)} {quote.unit_name}
                </strong>
              </span>
            ) : quoteError ? (
              <span style={{ fontSize: 12, color: 'var(--danger-text)' }}>
                {quoteError}
              </span>
            ) : null}

            <button
              type="button"
              className="btn btn-primary"
              style={{ minHeight: btnMinH }}
              disabled={
                !readyToSubmit ||
                !prompt.trim() ||
                !selectedImageModel.trim() ||
                (operation === 'image_edit' && uploadImages.length === 0)
              }
              onClick={() => void handleSubmit()}
            >
              {submitting ? (
                <span className="spinner" />
              ) : canRetrySameKey ? (
                <RotateCcw size={14} strokeWidth={1.7} />
              ) : (
                <Sparkles size={14} strokeWidth={1.7} />
              )}
              {!asyncEnabled ? '开始生成' : canRetrySameKey ? '原键重试提交' : '提交异步任务'}
            </button>
          </div>
        </div>
      </div>

      {submitError && <div className="field-error">{submitError}</div>}

      {syncImages.length > 0 && (
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fit, minmax(220px, 1fr))' }}>
          {syncImages.map((src, i) => (
            <img key={i} src={src} alt={`生成结果 ${i + 1}`} referrerPolicy="no-referrer"
              style={{ width: '100%', borderRadius: 12 }} />
          ))}
        </div>
      )}

      {/* Task History */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>
            任务历史与成图（{tasks.length}）
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ minHeight: isMobile ? 40 : 30 }}
            onClick={() => void refreshTasks(false)}
          >
            <RefreshCw size={13} strokeWidth={1.7} />
            刷新
          </button>
        </div>

        {tasksLoading && tasks.length === 0 ? (
          <div className="skeleton" style={{ height: 110, borderRadius: 12 }} />
        ) : tasks.length === 0 ? (
          <div
            className="empty-state"
            style={{
              padding: '32px 16px',
              borderRadius: 'var(--radius-md)',
              border: '1px dashed var(--border-soft)',
            }}
          >
            <ImageIcon size={26} strokeWidth={1.5} color="var(--meta)" />
            <span>提交任务后可随时离开页面，回来自动同步进度与账单</span>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {tasks.map((task) => {
              const stMeta = taskStatusMeta(task);
              const billMeta = billingStatusMeta(task.billing.status);
              const assets = task.result?.data ?? [];
              return (
                <div
                  key={task.task_id}
                  data-testid={`media-task-${task.task_id}`}
                  style={{
                    padding: isMobile ? 12 : 16,
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--border-soft)',
                    background: 'var(--bg)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <span className="pill pill-neutral pill-xs mono">
                        {task.model}
                      </span>
                      <span className="pill pill-xs">
                        {task.operation === 'image_edit' ? '编辑' : '文生图'}
                      </span>
                      <span className={`pill pill-xs ${stMeta.cls}`}>
                        {task.status === 'completed' ? (
                          <CheckCircle2 size={11} strokeWidth={1.8} />
                        ) : task.status === 'failed' ? (
                          <XCircle size={11} strokeWidth={1.8} />
                        ) : (
                          <Clock size={11} strokeWidth={1.8} />
                        )}
                        {stMeta.label}
                      </span>
                      <span className={`pill pill-xs ${billMeta.cls}`}>
                        {billMeta.label}
                      </span>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 12,
                        color: 'var(--muted)',
                      }}
                      className="tabular"
                    >
                      <span>
                        {task.billing.status === 'settled' &&
                        task.billing.settled_credits_micro !== undefined
                          ? `实扣 ${fmtCreditsMicro(task.billing.settled_credits_micro)} ${unitName}`
                          : task.billing.status === 'released'
                            ? `已解冻 ${fmtCreditsMicro(task.billing.released_credits_micro ?? task.billing.reserved_credits_micro)} ${unitName}`
                            : `冻结 ${fmtCreditsMicro(task.billing.reserved_credits_micro)} ${unitName}`}
                      </span>
                      <span>{formatTimeShort(task.created_at)}</span>
                    </div>
                  </div>

                  {task.error && (
                    <div style={{ fontSize: 12.5, color: 'var(--danger-text)' }}>
                      {task.error.message}
                    </div>
                  )}

                  {assets.length > 0 && (
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: isMobile
                          ? '1fr'
                          : 'repeat(auto-fill, minmax(190px, 1fr))',
                        gap: 10,
                      }}
                    >
                      {assets.map((asset) => {
                        const previewSrc = asset.download_path || asset.url;
                        const dlHref = asset.download_path
                          ? `${asset.download_path}?download=1`
                          : asset.url;
                        return (
                          <div
                            key={asset.asset_id}
                            style={{
                              borderRadius: 10,
                              border: '1px solid var(--border-soft)',
                              background: 'var(--surface)',
                              overflow: 'hidden',
                            }}
                          >
                            {asset.expired || !previewSrc ? (
                              <div
                                className="empty-state"
                                style={{ padding: '28px 10px', fontSize: 12 }}
                              >
                                <span>文件已过期回收</span>
                              </div>
                            ) : (
                              <img
                                src={previewSrc}
                                alt={`结果 #${asset.index + 1}`}
                                referrerPolicy="no-referrer"
                                loading="lazy"
                                style={{
                                  width: '100%',
                                  aspectRatio: '1 / 1',
                                  objectFit: 'cover',
                                  display: 'block',
                                }}
                              />
                            )}
                            <div
                              style={{
                                padding: '8px 10px',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 6,
                                fontSize: 11.5,
                              }}
                              className="tabular"
                            >
                              <span style={{ color: 'var(--meta)' }}>
                                {asset.width && asset.height
                                  ? `${asset.width}×${asset.height}`
                                  : `#${asset.index + 1}`}
                              </span>
                              {!asset.expired && dlHref && (
                                <div style={{ display: 'flex', gap: 4 }}>
                                  <a
                                    href={dlHref}
                                    download={`${asset.asset_id}.png`}
                                    className="btn btn-ghost btn-sm"
                                    style={{ minHeight: isMobile ? 40 : 28, padding: '0 8px' }}
                                  >
                                    <Download size={12} strokeWidth={1.7} />
                                    下载
                                  </a>
                                  {asset.url && (
                                    <a
                                      href={asset.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="btn btn-ghost btn-sm"
                                      style={{ minHeight: isMobile ? 40 : 28, padding: '0 6px' }}
                                      aria-label="新窗口打开临时链接"
                                    >
                                      <ExternalLink size={12} strokeWidth={1.7} />
                                    </a>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Row actions: Cancel / Re-fetch / View correlated bill */}
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      paddingTop: 4,
                      borderTop: '1px solid var(--border-soft)',
                    }}
                  >
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                      {task.request_id}
                    </span>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {task.status === 'processing' && !task.cancel_requested && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          style={{ minHeight: isMobile ? 40 : 28 }}
                          disabled={cancellingId === task.task_id}
                          onClick={() => void handleCancelTask(task.task_id)}
                        >
                          <Ban size={12} strokeWidth={1.7} />
                          取消任务
                        </button>
                      )}
                      {task.status === 'completed' && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ minHeight: isMobile ? 40 : 28 }}
                          disabled={refetchingId === task.task_id}
                          onClick={() => void handleRefetchTask(task.task_id)}
                        >
                          <RefreshCw size={12} strokeWidth={1.7} />
                          重新取件
                        </button>
                      )}
                      {onViewLedgerForRequest && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ minHeight: isMobile ? 40 : 28 }}
                          onClick={() => onViewLedgerForRequest(task.request_id)}
                        >
                          <Receipt size={12} strokeWidth={1.7} />
                          查看账单
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
