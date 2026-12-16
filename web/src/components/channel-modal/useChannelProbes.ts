import { useMemo, useState } from 'react';
import {
  api,
  type AuthType,
  type ChannelProtocol,
  type ChannelQuotaSnapshot,
  type ChannelSourceType,
  type ChannelView,
  type ConcurrencyMode,
  type DetectEngineResponse,
  type ProviderPresetId,
  type QuotaProbeType,
  type SelfHostedEngineType,
} from '../../api';
import { formatEngineLabel } from '../../utils/format';
import { type HeaderRow } from './channel-modal-constants';
import {
  buildExtraHeadersPayload,
  buildOverridesPayload,
  validateMerchantRelativeOverrides,
} from './channel-modal-submit';

export function useChannelProbes(props: {
  editing: ChannelView | null;
  merchantId?: string;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
  isMerchantPortal: boolean;
  ownerMerchantId: string;
  baseUrl: string;
  apiKey: string;
  keyPoolMode: 'single' | 'pool';
  apiKeysText: string;
  authType: AuthType;
  authHeaderName: string;
  allowPrivateTarget: boolean;
  extraHeaders: HeaderRow[];
  protocols: ChannelProtocol[];
  overridesMap: Partial<Record<ChannelProtocol | 'models', string>>;
  presetId: ProviderPresetId;
  sourceType: ChannelSourceType;
  quotaProbeType: QuotaProbeType;
  engineType: Exclude<SelfHostedEngineType, 'cloud'>;
  upstreamModel: string;
  magpiePluginAccountId?: string | null;
  setErrorMsg: (message: string) => void;
  setEngineType: (engine: Exclude<SelfHostedEngineType, 'cloud'>) => void;
  setKeepWarm: (on: boolean) => void;
  setProtocols: (protocols: ChannelProtocol[]) => void;
  setMaxContextTokensStr: (value: string) => void;
  setConcurrencyMode: (mode: ConcurrencyMode) => void;
  setMinConcStr: (value: string) => void;
  setMaxConcStr: (value: string) => void;
  setUpstreamModel: (model: string) => void;
}) {
  const {
    isMerchantPortal,
    ownerMerchantId,
    baseUrl,
    apiKey,
    keyPoolMode,
    apiKeysText,
    authType,
    authHeaderName,
    allowPrivateTarget,
    extraHeaders,
    protocols,
    overridesMap,
    presetId,
    sourceType,
    quotaProbeType,
    engineType,
    upstreamModel,
    magpiePluginAccountId,
    setErrorMsg,
    setEngineType,
    setKeepWarm,
    setProtocols,
    setMaxContextTokensStr,
    setConcurrencyMode,
    setMinConcStr,
    setMaxConcStr,
    setUpstreamModel,
  } = props;
  const [detectingEngine, setDetectingEngine] = useState(false);
  const [detectedEngineInfo, setDetectedEngineInfo] =
    useState<DetectEngineResponse | null>(null);

  const [probing, setProbing] = useState(false);
  const [probingQuota, setProbingQuota] = useState(false);
  const [probedQuota, setProbedQuota] = useState<{
    ok: boolean;
    latencyMs: number;
    quota: ChannelQuotaSnapshot | null;
    error: string;
  } | null>(null);
  const [probedModels, setProbedModels] = useState<string[]>([]);
  const [probedModelDetails, setProbedModelDetails] = useState<
    DetectEngineResponse['modelDetails']
  >([]);
  const [modelFilter, setModelFilter] = useState('');

  const clearEngineInfo = () => setDetectedEngineInfo(null);
  const clearProbeResults = () => {
    clearEngineInfo();
    setProbedModels([]);
    setProbedModelDetails([]);
    setProbedQuota(null);
    setModelFilter('');
  };

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    const list = q
      ? probedModels.filter((m) => m.toLowerCase().includes(q))
      : probedModels;
    return list.slice(0, 40);
  }, [probedModels, modelFilter]);

  const handleDetectEngine = async () => {
    const trimmedUrl = baseUrl.trim();
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      setErrorMsg('请先填写以 http:// 或 https:// 开头的 Base URL');
      return;
    }
    setDetectingEngine(true);
    setErrorMsg('');
    try {
      const firstPoolKey =
        apiKeysText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean) || '';
      const resolvedKey =
        keyPoolMode === 'pool' ? firstPoolKey : apiKey.trim();
      const detectPayload = {
        channelId: props.editing?.id,
        baseUrl: trimmedUrl,
        ...(resolvedKey ? { apiKey: resolvedKey } : {}),
        authType,
        authHeaderName: authHeaderName.trim(),
        ...(!isMerchantPortal &&
        (ownerMerchantId || 'mch_platform') === 'mch_platform' &&
        allowPrivateTarget
          ? { allowPrivateTarget: true }
          : {}),
        extraHeaders: buildExtraHeadersPayload(extraHeaders),
      };
      const res = isMerchantPortal
        ? await api.detectMyMerchantEngine(detectPayload, props.merchantId)
        : await api.detectChannelEngine(detectPayload);
      if (!res.ok) {
        setDetectedEngineInfo(null);
        props.onToast(
          res.error || '未能识别推理引擎，请检查地址与端口',
          'error',
        );
        return;
      }
      setDetectedEngineInfo(res);
      if (res.engineType && res.engineType !== 'cloud') {
        setEngineType(res.engineType);
        if (!props.editing) {
          setKeepWarm(res.engineType === 'ollama');
        }
      }
      if (
        Array.isArray(res.recommendedProtocols) &&
        res.recommendedProtocols.length > 0
      ) {
        setProtocols([...res.recommendedProtocols]);
      }
      const primaryDetail =
        res.modelDetails?.find(
          (d) => d.maxContextTokens !== null && d.maxContextTokens > 0,
        ) ?? res.modelDetails?.[0];
      if (
        primaryDetail?.maxContextTokens &&
        primaryDetail.maxContextTokens > 0
      ) {
        setMaxContextTokensStr(String(primaryDetail.maxContextTokens));
      }
      setConcurrencyMode(res.recommendedConcurrencyMode);
      if (res.recommendedMinConcurrency >= 1) {
        setMinConcStr(String(res.recommendedMinConcurrency));
      }
      if (res.recommendedMaxConcurrency >= 1) {
        setMaxConcStr(String(res.recommendedMaxConcurrency));
      }
      if (Array.isArray(res.models) && res.models.length > 0) {
        setProbedModels(res.models);
        setProbedModelDetails(res.modelDetails ?? []);
        setModelFilter('');
        if (!upstreamModel.trim()) {
          setUpstreamModel(res.models[0]!);
        }
      }
      props.onToast(
        `已识别 ${formatEngineLabel(res.engineType)}${res.engineVersion ? ` ${res.engineVersion}` : ''} (${res.latencyMs}ms)`,
        'success',
      );
    } catch (err) {
      setDetectedEngineInfo(null);
      props.onToast(
        err instanceof Error ? err.message : '引擎探测请求失败',
        'error',
      );
    } finally {
      setDetectingEngine(false);
    }
  };

  const handleProbeQuota = async () => {
    if (!isMerchantPortal && magpiePluginAccountId) {
      setProbingQuota(true);
      setErrorMsg('');
      const start = Date.now();
      try {
        const res = await api.probeMagpieAccountQuota(magpiePluginAccountId);
        const latencyMs = Date.now() - start;
        const normalized = {
          ok: Boolean(res.ok && res.quota),
          latencyMs,
          quota: res.quota ?? null,
          error:
            res.error ||
            (res.quota ? '' : '未获取到 Magpie 订阅配额（该插件可能未提供配额接口）'),
        };
        setProbedQuota(normalized);
        if (normalized.ok) {
          props.onToast(`余额探测成功 (${latencyMs}ms)`, 'success');
        } else {
          props.onToast(normalized.error, 'error');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '拉取剩余额度失败';
        setProbedQuota({
          ok: false,
          latencyMs: Date.now() - start,
          quota: null,
          error: msg,
        });
        props.onToast(msg, 'error');
      } finally {
        setProbingQuota(false);
      }
      return;
    }
    const trimmedUrl = baseUrl.trim();
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      setErrorMsg('请先填写以 http:// 或 https:// 开头的 Base URL');
      return;
    }
    setProbingQuota(true);
    setErrorMsg('');
    try {
      const poolKeys = Array.from(
        new Set(
          apiKeysText
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      );
      const probePayload: Record<string, unknown> = {
        channelId: props.editing?.id,
        baseUrl: trimmedUrl,
        authType,
        authHeaderName: authHeaderName.trim(),
        providerPreset: presetId,
        sourceType,
        quotaProbeType,
        ...(!isMerchantPortal &&
        (ownerMerchantId || 'mch_platform') === 'mch_platform' &&
        allowPrivateTarget
          ? { allowPrivateTarget: true }
          : {}),
        extraHeaders: buildExtraHeadersPayload(extraHeaders),
      };
      if (keyPoolMode === 'pool' && poolKeys.length > 0) {
        probePayload.apiKeys = poolKeys;
        probePayload.apiKey = poolKeys[0];
      } else if (apiKey.trim()) {
        probePayload.apiKey = apiKey.trim();
      }
      const res = isMerchantPortal
        ? await api.probeMyMerchantQuota(probePayload, props.merchantId)
        : await api.probeChannelQuota(probePayload);
      setProbedQuota(res);
      if (res.ok) {
        props.onToast(`余额探测成功 (${res.latencyMs}ms)`, 'success');
      } else {
        props.onToast(res.error || '未能拉取剩余额度', 'error');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '拉取剩余额度失败';
      setProbedQuota({
        ok: false,
        latencyMs: 0,
        quota: null,
        error: msg,
      });
      props.onToast(msg, 'error');
    } finally {
      setProbingQuota(false);
    }
  };

  const handleProbeModels = async () => {
    if (!isMerchantPortal && magpiePluginAccountId) {
      setProbing(true);
      setErrorMsg('');
      const start = Date.now();
      try {
        const res = await api.fetchMagpieAccountModels(magpiePluginAccountId);
        const latencyMs = Date.now() - start;
        if (!res.ok) {
          props.onToast(res.error || '拉取插件模型失败', 'error');
          setProbedModels([]);
          setProbedModelDetails([]);
        } else if (res.models.length === 0) {
          props.onToast('接口连通，但未返回可选模型列表，请手动填写', 'info');
          setProbedModels([]);
          setProbedModelDetails([]);
        } else {
          setProbedModels(res.models);
          setProbedModelDetails([]);
          setModelFilter('');
          props.onToast(
            `拉取到 ${res.models.length} 个模型 (${latencyMs}ms)`,
            'success',
          );
        }
      } catch (err) {
        props.onToast(err instanceof Error ? err.message : '拉取失败', 'error');
      } finally {
        setProbing(false);
      }
      return;
    }
    const trimmedUrl = baseUrl.trim();
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      setErrorMsg('请先填写以 http:// 或 https:// 开头的 Base URL');
      return;
    }
    const overridesPayload = buildOverridesPayload({
      protocols,
      overridesMap,
    });
    const overrideErr = validateMerchantRelativeOverrides(
      isMerchantPortal,
      overridesPayload,
    );
    if (overrideErr) {
      setErrorMsg(overrideErr);
      return;
    }
    setProbing(true);
    setErrorMsg('');
    try {
      const firstPoolKey =
        apiKeysText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean) || '';
      const probePayload = {
        channelId: props.editing?.id,
        baseUrl: trimmedUrl,
        apiKey: keyPoolMode === 'pool' ? firstPoolKey : apiKey.trim(),
        authType,
        authHeaderName: authHeaderName.trim(),
        sourceType,
        ...(!isMerchantPortal &&
        sourceType === 'self_hosted' &&
        (ownerMerchantId || 'mch_platform') === 'mch_platform' &&
        allowPrivateTarget
          ? { allowPrivateTarget: true }
          : {}),
        endpointOverrides: overridesPayload,
        extraHeaders: buildExtraHeadersPayload(extraHeaders),
      };
      const res = isMerchantPortal
        ? await api.probeMyMerchantModels(probePayload, props.merchantId)
        : await api.probeModels(probePayload);
      if (!res.ok) {
        props.onToast(res.error || `拉取失败 (${res.statusCode})`, 'error');
        setProbedModels([]);
        setProbedModelDetails([]);
      } else if (res.models.length === 0) {
        props.onToast('接口连通，但未返回可选模型列表，请手动填写', 'info');
        setProbedModels([]);
        setProbedModelDetails([]);
      } else {
        setProbedModels(res.models);
        setProbedModelDetails(res.modelDetails ?? []);
        if (
          sourceType === 'self_hosted' &&
          res.engineType &&
          res.engineType !== 'cloud' &&
          engineType === 'auto'
        ) {
          setEngineType(res.engineType);
        }
        setModelFilter('');
        props.onToast(
          `拉取到 ${res.models.length} 个模型 (${res.latencyMs}ms)`,
          'success',
        );
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '拉取失败', 'error');
    } finally {
      setProbing(false);
    }
  };

  const detectedBannerText = useMemo(() => {
    if (!detectedEngineInfo || !detectedEngineInfo.ok) return '';
    const parts: string[] = [];
    const engineLabel = formatEngineLabel(detectedEngineInfo.engineType);
    parts.push(
      detectedEngineInfo.engineVersion
        ? `${engineLabel} ${detectedEngineInfo.engineVersion}`
        : engineLabel,
    );
    if (detectedEngineInfo.metricsSupported) {
      parts.push('Metrics 已连接');
    } else if (detectedEngineInfo.totalSlots !== null) {
      parts.push(`${detectedEngineInfo.totalSlots} 槽位`);
    } else {
      parts.push('推理接口就绪');
    }
    const primaryModel =
      detectedEngineInfo.modelDetails?.find(
        (m) => m.maxContextTokens && m.maxContextTokens > 0,
      ) ?? detectedEngineInfo.modelDetails?.[0];
    if (primaryModel?.maxContextTokens) {
      parts.push(
        `${primaryModel.maxContextTokens.toLocaleString('en-US')} ctx`,
      );
    }
    parts.push(`${detectedEngineInfo.latencyMs}ms`);
    return parts.join(' · ');
  }, [detectedEngineInfo]);

  return {
    detectingEngine,
    detectedBannerText,
    probing,
    probingQuota,
    probedQuota,
    probedModels,
    probedModelDetails,
    filteredModels,
    modelFilter,
    setModelFilter,
    handleDetectEngine,
    handleProbeModels,
    handleProbeQuota,
    clearProbeResults,
    clearEngineInfo,
  };
}
