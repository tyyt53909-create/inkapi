import { buildUpstreamHeaders, buildUpstreamUrl } from '../upstream.js';
import {
  readResponseTextLimited,
  upstreamRequest,
} from '../upstream-fetch.js';
import {
  extractOpenAiModelsList,
  parseLlamaCppSlots,
  parseOllamaPsPayload,
  parseOpenMetricsForEngine,
  recommendedMaxForEngine,
  stripTrailingV1,
  toPositiveInt,
} from './metrics-parsers.js';
import {
  DEFAULT_PROBE_MAX_BYTES,
  DEFAULT_PROBE_TIMEOUT_MS,
  METRICS_PROBE_MAX_BYTES,
  type DetectSelfHostedEngineOptions,
  type DetectSelfHostedEngineResult,
  type DetectSelfHostedEngineSpec,
  type DetectedModelDetail,
  type EngineTelemetrySample,
  type HttpProbeOutcome,
  type OllamaTagsProbeResult,
  type ProbeHttpTransport,
  type ResolvedSelfHostedEngineType,
} from './types.js';

export async function fetchProbeEndpoint(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBytes: number,
  fetchImpl: ProbeHttpTransport | undefined,
  expectJson: boolean,
  allowPrivateNetwork = false,
): Promise<HttpProbeOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = fetchImpl
      ? await fetchImpl(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
          redirect: 'manual',
        })
      : await upstreamRequest(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
          allowPrivateNetwork,
          redirectMode: 'manual',
        });
    const text = await readResponseTextLimited(resp, maxBytes);
    let json: unknown = null;
    if (expectJson && text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return {
      ok: resp.ok,
      status: resp.status,
      text,
      json,
      networkError: '',
      timedOut: false,
    };
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
    return {
      ok: false,
      status: 0,
      text: '',
      json: null,
      networkError: err instanceof Error ? err.message : 'Network error',
      timedOut: isAbort,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildProbeAuthHeaders(
  spec: Pick<
    DetectSelfHostedEngineSpec,
    'baseUrl' | 'apiKey' | 'authType' | 'authHeaderName' | 'extraHeaders'
  >,
  accept = 'application/json, text/plain;q=0.9, */*;q=0.8',
): Record<string, string> {
  const headers = buildUpstreamHeaders(
    {
      baseUrl: spec.baseUrl,
      apiKey: spec.apiKey ?? '',
      authType: spec.authType ?? 'bearer',
      authHeaderName: spec.authHeaderName ?? '',
      extraHeaders: spec.extraHeaders ?? {},
    },
    'models',
  );
  headers.accept = accept;
  return headers;
}

export async function probeOllamaTagsAndPs(
  spec: Pick<
    DetectSelfHostedEngineSpec,
    'baseUrl' | 'apiKey' | 'authType' | 'authHeaderName' | 'extraHeaders'
  >,
  opts?: DetectSelfHostedEngineOptions,
): Promise<OllamaTagsProbeResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? DEFAULT_PROBE_MAX_BYTES;
  const allowPrivateNetwork = opts?.allowPrivateNetwork === true;
  const fetchImpl = opts?.fetchImpl;
  const root = stripTrailingV1(spec.baseUrl);
  const headers = buildProbeAuthHeaders(spec, 'application/json');

  const [tagsOutcome, psOutcome] = await Promise.all([
    fetchProbeEndpoint(
      `${root}/api/tags`,
      headers,
      timeoutMs,
      maxBytes,
      fetchImpl,
      true,
      allowPrivateNetwork,
    ),
    fetchProbeEndpoint(
      `${root}/api/ps`,
      headers,
      timeoutMs,
      maxBytes,
      fetchImpl,
      true,
      allowPrivateNetwork,
    ),
  ]);

  if (
    !tagsOutcome.ok ||
    !tagsOutcome.json ||
    typeof tagsOutcome.json !== 'object' ||
    !Array.isArray((tagsOutcome.json as { models?: unknown[] }).models)
  ) {
    return { ok: false, models: [], modelDetails: [] };
  }

  const psModels = psOutcome.ok ? parseOllamaPsPayload(psOutcome.json) : [];
  const psByName = new Map(psModels.map((m) => [m.name, m]));
  const rawTags = (tagsOutcome.json as { models: unknown[] }).models;

  const detailsById = new Map<string, DetectedModelDetail>();
  for (const item of rawTags) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : typeof obj.model === 'string' && obj.model.trim()
          ? obj.model.trim()
          : '';
    if (!id) continue;
    const details =
      obj.details && typeof obj.details === 'object'
        ? (obj.details as Record<string, unknown>)
        : {};
    const ps = psByName.get(id);
    detailsById.set(id, {
      id,
      maxContextTokens: ps?.contextLength ?? toPositiveInt(obj.context_length),
      quantization:
        typeof details.quantization_level === 'string' &&
        details.quantization_level.trim()
          ? details.quantization_level.trim()
          : null,
      parameterSize:
        typeof details.parameter_size === 'string' &&
        details.parameter_size.trim()
          ? details.parameter_size.trim()
          : null,
      loadedInVram: psOutcome.ok ? (ps ? ps.loadedInVram : false) : null,
    });
  }

  for (const ps of psModels) {
    if (!detailsById.has(ps.name)) {
      detailsById.set(ps.name, {
        id: ps.name,
        maxContextTokens: ps.contextLength,
        quantization: null,
        parameterSize: null,
        loadedInVram: ps.loadedInVram,
      });
    }
  }

  const models = Array.from(detailsById.keys()).sort((a, b) =>
    a.localeCompare(b),
  );
  return {
    ok: true,
    models,
    modelDetails: models.map((id) => detailsById.get(id)!),
  };
}

export async function detectSelfHostedEngine(
  spec: DetectSelfHostedEngineSpec,
  opts?: DetectSelfHostedEngineOptions,
): Promise<DetectSelfHostedEngineResult> {
  const startedAt = Date.now();
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? DEFAULT_PROBE_MAX_BYTES;
  const allowPrivateNetwork = opts?.allowPrivateNetwork === true;
  const fetchImpl = opts?.fetchImpl;

  const root = stripTrailingV1(spec.baseUrl);
  if (!root) {
    return {
      ok: false,
      engineType: 'openai-compatible',
      engineVersion: null,
      metricsSupported: false,
      latencyMs: 0,
      totalSlots: null,
      recommendedMinConcurrency: 1,
      recommendedMaxConcurrency: 8,
      recommendedConcurrencyMode: 'auto',
      recommendedProtocols: ['openai-chat'],
      models: [],
      modelDetails: [],
      telemetrySample: null,
      error: '无效的 Base URL',
    };
  }

  const modelsUrl = buildUpstreamUrl(
    {
      baseUrl: spec.baseUrl,
      endpointOverrides: spec.endpointOverrides ?? {},
    },
    'models',
  );
  const jsonHeaders = buildProbeAuthHeaders(spec, 'application/json');
  const textHeaders = buildProbeAuthHeaders(
    spec,
    'text/plain; version=0.0.4, text/plain, */*',
  );

  const [
    propsRes,
    sglangModelInfoRes,
    ollamaVersionRes,
    vllmVersionRes,
    modelsRes,
    metricsRes,
  ] = await Promise.all([
    fetchProbeEndpoint(
      `${root}/props`,
      jsonHeaders,
      timeoutMs,
      maxBytes,
      fetchImpl,
      true,
      allowPrivateNetwork,
    ),
    fetchProbeEndpoint(
      `${root}/get_model_info`,
      jsonHeaders,
      timeoutMs,
      maxBytes,
      fetchImpl,
      true,
      allowPrivateNetwork,
    ),
    fetchProbeEndpoint(
      `${root}/api/version`,
      jsonHeaders,
      timeoutMs,
      maxBytes,
      fetchImpl,
      true,
      allowPrivateNetwork,
    ),
    fetchProbeEndpoint(
      `${root}/version`,
      jsonHeaders,
      timeoutMs,
      maxBytes,
      fetchImpl,
      true,
      allowPrivateNetwork,
    ),
    fetchProbeEndpoint(
      modelsUrl,
      jsonHeaders,
      timeoutMs,
      maxBytes,
      fetchImpl,
      true,
      allowPrivateNetwork,
    ),
    fetchProbeEndpoint(
      `${root}/metrics`,
      textHeaders,
      timeoutMs,
      METRICS_PROBE_MAX_BYTES,
      fetchImpl,
      false,
      allowPrivateNetwork,
    ),
  ]);

  const parsedModels = modelsRes.ok
    ? extractOpenAiModelsList(modelsRes.json)
    : {
        models: [] as string[],
        detailsById: new Map<string, DetectedModelDetail>(),
        hasVllmSignature: false,
        hasOllamaSignature: false,
      };

  const parsedMetrics = metricsRes.ok
    ? parseOpenMetricsForEngine(metricsRes.text, spec.engineHint)
    : null;
  const metricsSupported = Boolean(
    metricsRes.ok && parsedMetrics && parsedMetrics.matchedMetricsCount > 0,
  );

  const propsObj =
    propsRes.ok && propsRes.json && typeof propsRes.json === 'object'
      ? (propsRes.json as Record<string, unknown>)
      : null;
  const isLlamaCpp = Boolean(
    propsObj &&
      ('total_slots' in propsObj || 'default_generation_settings' in propsObj),
  );

  let sglangObj =
    sglangModelInfoRes.ok &&
    sglangModelInfoRes.json &&
    typeof sglangModelInfoRes.json === 'object'
      ? (sglangModelInfoRes.json as Record<string, unknown>)
      : null;

  if (
    !isLlamaCpp &&
    !sglangObj &&
    (spec.engineHint === 'sglang' || parsedMetrics?.detectedEngine === 'sglang')
  ) {
    const serverInfoRes = await fetchProbeEndpoint(
      `${root}/get_server_info`,
      jsonHeaders,
      timeoutMs,
      maxBytes,
      fetchImpl,
      true,
      allowPrivateNetwork,
    );
    if (
      serverInfoRes.ok &&
      serverInfoRes.json &&
      typeof serverInfoRes.json === 'object'
    ) {
      sglangObj = serverInfoRes.json as Record<string, unknown>;
    }
  }
  const isSglang = Boolean(
    sglangObj &&
      ('model_path' in sglangObj ||
        'context_length' in sglangObj ||
        'max_total_num_tokens' in sglangObj ||
        'tokenizer_path' in sglangObj ||
        'served_model_names' in sglangObj),
  );

  const ollamaVersionObj =
    ollamaVersionRes.ok &&
    ollamaVersionRes.json &&
    typeof ollamaVersionRes.json === 'object'
      ? (ollamaVersionRes.json as Record<string, unknown>)
      : null;
  const ollamaVersion =
    ollamaVersionObj && typeof ollamaVersionObj.version === 'string'
      ? ollamaVersionObj.version.trim()
      : null;

  let ollamaTags: OllamaTagsProbeResult | null = null;
  if (!isLlamaCpp && !isSglang && ollamaVersion) {
    ollamaTags = await probeOllamaTagsAndPs(spec, {
      timeoutMs,
      maxBytes,
      allowPrivateNetwork,
      fetchImpl,
    });
  }
  const isOllama = Boolean(ollamaVersion && ollamaTags?.ok);

  const vllmVersionObj =
    vllmVersionRes.ok &&
    vllmVersionRes.json &&
    typeof vllmVersionRes.json === 'object'
      ? (vllmVersionRes.json as Record<string, unknown>)
      : null;
  const vllmVersion =
    vllmVersionObj && typeof vllmVersionObj.version === 'string'
      ? vllmVersionObj.version.trim()
      : null;
  const isVllm = Boolean(
    vllmVersion ||
      parsedModels.hasVllmSignature ||
      parsedMetrics?.detectedEngine === 'vllm',
  );

  let engineType: ResolvedSelfHostedEngineType = 'openai-compatible';
  let engineVersion: string | null = null;
  let totalSlots: number | null = null;
  let telemetrySample: EngineTelemetrySample | null = null;
  const detailsById = new Map<string, DetectedModelDetail>(
    parsedModels.detailsById,
  );

  let anyEndpointSucceeded =
    isLlamaCpp || isSglang || isOllama || isVllm || modelsRes.ok;

  if (isLlamaCpp && propsObj) {
    engineType = 'llamacpp';
    totalSlots = toPositiveInt(propsObj.total_slots);
    engineVersion =
      typeof propsObj.build_info === 'string' && propsObj.build_info.trim()
        ? propsObj.build_info.trim()
        : null;
    const defaultGen =
      propsObj.default_generation_settings &&
      typeof propsObj.default_generation_settings === 'object'
        ? (propsObj.default_generation_settings as Record<string, unknown>)
        : null;
    const nCtx =
      toPositiveInt(defaultGen?.n_ctx) ?? toPositiveInt(propsObj.n_ctx);

    if (detailsById.size === 0) {
      const fallbackModel =
        (typeof propsObj.model_alias === 'string' &&
          propsObj.model_alias.trim()) ||
        (typeof defaultGen?.model === 'string' && defaultGen.model.trim()) ||
        '';
      if (fallbackModel) {
        detailsById.set(fallbackModel, {
          id: fallbackModel,
          maxContextTokens: nCtx,
          quantization: null,
          parameterSize: null,
          loadedInVram: true,
        });
      }
    } else if (nCtx !== null) {
      for (const detail of detailsById.values()) {
        if (detail.maxContextTokens === null) {
          detail.maxContextTokens = nCtx;
        }
      }
    }

    if (metricsSupported && parsedMetrics) {
      telemetrySample = {
        runningReqs: parsedMetrics.runningReqs,
        waitingReqs: parsedMetrics.waitingReqs,
        kvCacheUsageRatio: parsedMetrics.kvCacheUsageRatio,
      };
    } else {
      const slotsRes = await fetchProbeEndpoint(
        `${root}/slots`,
        jsonHeaders,
        timeoutMs,
        maxBytes,
        fetchImpl,
        true,
        allowPrivateNetwork,
      );
      if (slotsRes.ok) {
        const parsedSlots = parseLlamaCppSlots(slotsRes.json);
        if (parsedSlots) {
          if (totalSlots === null && parsedSlots.totalSlots > 0) {
            totalSlots = parsedSlots.totalSlots;
          }
          telemetrySample = {
            runningReqs: parsedSlots.runningReqs,
            waitingReqs: 0,
            kvCacheUsageRatio: null,
          };
        }
      }
    }
  } else if (isSglang && sglangObj) {
    engineType = 'sglang';
    engineVersion =
      typeof sglangObj.version === 'string' && sglangObj.version.trim()
        ? sglangObj.version.trim()
        : null;
    const contextLen =
      toPositiveInt(sglangObj.context_length) ??
      toPositiveInt(sglangObj.max_total_num_tokens);

    if (detailsById.size === 0) {
      const servedNames = Array.isArray(sglangObj.served_model_names)
        ? sglangObj.served_model_names
            .map((v) => (typeof v === 'string' ? v.trim() : ''))
            .filter(Boolean)
        : [];
      const fallbackNames =
        servedNames.length > 0
          ? servedNames
          : typeof sglangObj.model_path === 'string' &&
              sglangObj.model_path.trim()
            ? [sglangObj.model_path.trim()]
            : [];
      for (const id of fallbackNames) {
        detailsById.set(id, {
          id,
          maxContextTokens: contextLen,
          quantization: null,
          parameterSize: null,
          loadedInVram: true,
        });
      }
    } else if (contextLen !== null) {
      for (const detail of detailsById.values()) {
        if (detail.maxContextTokens === null) {
          detail.maxContextTokens = contextLen;
        }
      }
    }

    if (metricsSupported && parsedMetrics) {
      const sglMetrics = parseOpenMetricsForEngine(metricsRes.text, 'sglang');
      telemetrySample = {
        runningReqs: sglMetrics.runningReqs,
        waitingReqs: sglMetrics.waitingReqs,
        kvCacheUsageRatio: sglMetrics.kvCacheUsageRatio,
      };
    }
  } else if (isOllama && ollamaTags) {
    engineType = 'ollama';
    engineVersion = ollamaVersion;
    for (const detail of ollamaTags.modelDetails) {
      const existing = detailsById.get(detail.id);
      detailsById.set(detail.id, {
        id: detail.id,
        maxContextTokens:
          detail.maxContextTokens ?? existing?.maxContextTokens ?? null,
        quantization: detail.quantization ?? existing?.quantization ?? null,
        parameterSize: detail.parameterSize ?? existing?.parameterSize ?? null,
        loadedInVram: detail.loadedInVram ?? existing?.loadedInVram ?? null,
      });
    }
  } else if (isVllm) {
    engineType = 'vllm';
    engineVersion = vllmVersion;
    for (const detail of detailsById.values()) {
      if (detail.loadedInVram === null) {
        detail.loadedInVram = true;
      }
    }
    if (metricsSupported && parsedMetrics) {
      const vllmMetrics = parseOpenMetricsForEngine(metricsRes.text, 'vllm');
      telemetrySample = {
        runningReqs: vllmMetrics.runningReqs,
        waitingReqs: vllmMetrics.waitingReqs,
        kvCacheUsageRatio: vllmMetrics.kvCacheUsageRatio,
      };
    }
  } else if (modelsRes.ok) {
    engineType = 'openai-compatible';
    if (metricsSupported && parsedMetrics) {
      telemetrySample = {
        runningReqs: parsedMetrics.runningReqs,
        waitingReqs: parsedMetrics.waitingReqs,
        kvCacheUsageRatio: parsedMetrics.kvCacheUsageRatio,
      };
    }
  } else {
    const healthRes = await fetchProbeEndpoint(
      `${root}/health`,
      jsonHeaders,
      timeoutMs,
      maxBytes,
      fetchImpl,
      false,
      allowPrivateNetwork,
    );
    if (healthRes.ok) {
      anyEndpointSucceeded = true;
      engineType = 'openai-compatible';
    }
  }

  const latencyMs = Math.max(0, Date.now() - startedAt);

  if (!anyEndpointSucceeded) {
    const firstErr =
      modelsRes.networkError ||
      (modelsRes.status > 0 ? `HTTP ${modelsRes.status}` : '') ||
      propsRes.networkError ||
      ollamaVersionRes.networkError ||
      vllmVersionRes.networkError ||
      '无法连接到推理引擎';
    return {
      ok: false,
      engineType: 'openai-compatible',
      engineVersion: null,
      metricsSupported: false,
      latencyMs,
      totalSlots: null,
      recommendedMinConcurrency: 1,
      recommendedMaxConcurrency: 8,
      recommendedConcurrencyMode: 'auto',
      recommendedProtocols: ['openai-chat'],
      models: [],
      modelDetails: [],
      telemetrySample: null,
      error: firstErr,
    };
  }

  const models = Array.from(detailsById.keys()).sort((a, b) =>
    a.localeCompare(b),
  );
  const modelDetails = models.map((id) => detailsById.get(id)!);
  const recommendedMaxConcurrency = recommendedMaxForEngine(
    engineType,
    totalSlots,
  );

  return {
    ok: true,
    engineType,
    engineVersion,
    metricsSupported,
    latencyMs,
    totalSlots,
    recommendedMinConcurrency: 1,
    recommendedMaxConcurrency,
    recommendedConcurrencyMode: 'auto',
    recommendedProtocols: ['openai-chat'],
    models,
    modelDetails,
    telemetrySample,
    error: '',
  };
}
