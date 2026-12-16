import type { Hono } from 'hono';
import type { z } from 'zod';
import { cleanChannelApiKeys } from '../../core/key-pool-and-ip.js';
import type {
  AuthType,
  ChannelProtocol,
  ProviderPresetId,
  QuotaProbeType,
} from '../../core/presets.js';
import {
  probeChannelQuotaOnce,
  resolveEffectiveQuotaProbeType,
} from '../../core/usage-poller.js';
import {
  isPassthroughChannel,
  resolveChannelUpstreamModel,
} from '../../core/router.js';
import type { ChannelRuntimeSnapshot, RuntimeState } from '../../core/runtime-state.js';
import {
  detectSelfHostedEngine,
  probeOllamaTagsAndPs,
  type DetectedModelDetail,
  type ResolvedSelfHostedEngineType,
} from '../../core/self-hosted-poller.js';
import {
  canChannelEnablePrivateTarget,
  shouldAllowPrivateNetworkForChannel,
  validateMerchantEndpointOverrides,
  validateUpstreamBaseUrlWithDns,
} from '../../core/ssrf.js';
import {
  buildChannelCustomHealthProbeUrl,
  buildUpstreamHeaders,
  buildUpstreamUrl,
  matchesHealthProbeExpectedStatus,
} from '../../core/upstream.js';
import {
  readResponseTextLimited,
  upstreamRequest,
} from '../../core/upstream-fetch.js';
import {
  buildMultipartAudioBody,
  createSilentWavBuffer,
  isValidSynthesizedAudioPayload,
} from '../../protocols/audio-handler.js';
import type { MagpiePluginManager } from '../../core/magpie-plugins/index.js';
import type { ChannelRecord } from '../../db/repositories.js';
import { PLATFORM_MERCHANT_ID, type FlashDatabase } from '../../db/sqlite.js';
import {
  allowPrivateNetworkForContext,
  cleanExtraHeaders,
  cleanOverrides,
  detectEngineSchema,
  isSameOriginUrl,
  probeModelsSchema,
  probeQuotaSchema,
  unquarantineSchema,
  type ChannelsRouteDeps,
} from './schemas.js';

function chooseTestProtocol(channel: ChannelRecord): ChannelProtocol {
  if (channel.protocols.includes('openai-chat')) return 'openai-chat';
  if (channel.protocols.includes('anthropic')) return 'anthropic';
  if (channel.protocols.includes('openai-responses')) return 'openai-responses';
  if (channel.protocols.includes('gemini')) return 'gemini';
  if (channel.protocols.includes('openai-embeddings')) {
    return 'openai-embeddings';
  }
  if (channel.protocols.includes('openai-rerank')) {
    return 'openai-rerank';
  }
  if (channel.protocols.includes('openai-images')) {
    return 'openai-images';
  }
  if (channel.protocols.includes('openai-audio-speech')) {
    return 'openai-audio-speech';
  }
  if (channel.protocols.includes('openai-audio-transcriptions')) {
    return 'openai-audio-transcriptions';
  }
  return 'openai-chat';
}

function buildMinimalTestBody(
  protocol: ChannelProtocol,
  model: string,
): Record<string, unknown> {
  if (protocol === 'gemini') {
    return {
      contents: [{ role: 'user', parts: [{ text: 'Reply with OK only.' }] }],
      generationConfig: { maxOutputTokens: 16 },
    };
  }
  if (protocol === 'openai-embeddings') {
    return {
      model,
      input: 'ping',
    };
  }
  if (protocol === 'openai-rerank') {
    return {
      model,
      query: 'ping',
      documents: ['pong'],
      top_n: 1,
    };
  }
  if (protocol === 'openai-images') {
    return {
      model,
      prompt: 'minimal dot',
      n: 1,
      size: '256x256',
    };
  }
  if (protocol === 'openai-audio-speech') {
    return {
      model,
      input: 'ok',
      voice: 'alloy',
    };
  }
  if (protocol === 'anthropic') {
    return {
      model,
      max_tokens: 12,
      stream: false,
      messages: [{ role: 'user', content: 'Reply with OK only.' }],
    };
  }
  if (protocol === 'openai-responses') {
    return {
      model,
      max_output_tokens: 16,
      stream: false,
      input: 'Reply with OK only.',
    };
  }
  return {
    model,
    max_tokens: 12,
    stream: false,
    messages: [{ role: 'user', content: 'Reply with OK only.' }],
  };
}

function extractTestPreview(
  protocol: ChannelProtocol,
  data: unknown,
): string {
  if (!data || typeof data !== 'object') return '';
  const obj = data as Record<string, unknown>;
  if (protocol === 'gemini') {
    const candidates = obj.candidates;
    if (Array.isArray(candidates) && candidates.length > 0) {
      const content = (candidates[0] as Record<string, unknown>)?.content as
        | Record<string, unknown>
        | undefined;
      const parts = content?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (
            p &&
            typeof p === 'object' &&
            typeof (p as Record<string, unknown>).text === 'string'
          ) {
            return String((p as Record<string, unknown>).text).slice(0, 120);
          }
        }
      }
    }
    return '';
  }
  if (protocol === 'openai-embeddings') {
    const items = obj.data;
    if (Array.isArray(items) && items.length > 0) {
      const emb = (items[0] as Record<string, unknown>)?.embedding;
      if (Array.isArray(emb)) {
        return `embedding (${emb.length} dims)`;
      }
      if (typeof emb === 'string' && emb) {
        return 'embedding (base64)';
      }
    }
    return '';
  }
  if (protocol === 'openai-rerank') {
    const results = obj.results ?? obj.data;
    if (Array.isArray(results)) {
      return `rerank (${results.length} results)`;
    }
    return '';
  }
  if (protocol === 'openai-images') {
    const items = obj.data;
    if (Array.isArray(items) && items.length > 0) {
      return `images (${items.length} generated)`;
    }
    return '';
  }
  if (protocol === 'openai-audio-transcriptions') {
    if (typeof obj.text === 'string') {
      return obj.text.slice(0, 120) || 'transcription ok';
    }
    return 'transcription ok';
  }
  if (protocol === 'anthropic') {
    const content = obj.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (
          block &&
          typeof block === 'object' &&
          (block as Record<string, unknown>).type === 'text' &&
          typeof (block as Record<string, unknown>).text === 'string'
        ) {
          return String((block as Record<string, unknown>).text).slice(0, 120);
        }
      }
    }
  } else if (protocol === 'openai-responses') {
    if (typeof obj.output_text === 'string') {
      return obj.output_text.slice(0, 120);
    }
    const output = obj.output;
    if (Array.isArray(output)) {
      for (const item of output) {
        const content = (item as Record<string, unknown>)?.content;
        if (Array.isArray(content)) {
          for (const part of content) {
            if (typeof (part as Record<string, unknown>)?.text === 'string') {
              return String((part as Record<string, unknown>).text).slice(
                0,
                120,
              );
            }
          }
        }
      }
    }
  } else {
    const choices = obj.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      const msg = (choices[0] as Record<string, unknown>)?.message as
        | Record<string, unknown>
        | undefined;
      if (typeof msg?.content === 'string') {
        return msg.content.slice(0, 120);
      }
      if (typeof msg?.reasoning_content === 'string') {
        return msg.reasoning_content.slice(0, 120);
      }
    }
  }
  return '';
}

export async function runChannelInferenceTestHelper(params: {
  db?: FlashDatabase;
  runtime: RuntimeState;
  channel: ChannelRecord;
  explicitModel?: string;
  allowPrivateNetwork: boolean;
  magpiePlugins?: MagpiePluginManager;
}): Promise<{
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  protocol: ChannelProtocol;
  url: string;
  model: string;
  preview: string;
  error: string;
}> {
  const { db, runtime, channel } = params;
  const allowPrivateNetwork = params.allowPrivateNetwork === true;
  const explicitModel = params.explicitModel ?? '';
  const protocol = chooseTestProtocol(channel);
  const customProbePath = channel.healthProbePath?.trim() ?? '';
  const customExpectedSpec = channel.healthProbeExpectedStatus?.trim() ?? '';

  // When a non-quarantined channel configures a custom health probe and no explicit model was requested,
  // execute the same-origin GET health probe instead of firing a synthetic inference request.
  // Quarantined channels MUST still pass real inference verification to prevent self-unquarantine bypass.
  if (
    !explicitModel &&
    channel.healthStatus !== 'quarantined' &&
    Boolean(customProbePath || customExpectedSpec)
  ) {
    const probeUrl = customProbePath
      ? buildChannelCustomHealthProbeUrl(channel.baseUrl, customProbePath)
      : buildUpstreamUrl(channel, 'models');
    if (
      (channel.ownerMerchantId || PLATFORM_MERCHANT_ID) !== PLATFORM_MERCHANT_ID
    ) {
      const overrideErr = validateMerchantEndpointOverrides(
        channel.endpointOverrides,
      );
      if (overrideErr) {
        return {
          ok: false,
          statusCode: 400,
          latencyMs: 0,
          protocol,
          url: probeUrl,
          model: channel.upstreamModel || '*',
          preview: '',
          error: overrideErr,
        };
      }
    }
    const baseCheck = await validateUpstreamBaseUrlWithDns(channel.baseUrl, {
      allowPrivateNetwork,
    });
    const probeCheck = baseCheck.ok
      ? await validateUpstreamBaseUrlWithDns(probeUrl, {
          allowPrivateNetwork,
          allowQuery: true,
        })
      : baseCheck;
    if (!probeCheck.ok) {
      return {
        ok: false,
        statusCode: 400,
        latencyMs: 0,
        protocol,
        url: probeUrl,
        model: channel.upstreamModel || '*',
        preview: '',
        error: probeCheck.message,
      };
    }

    const headers = buildUpstreamHeaders(channel, 'models');
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const resp = await upstreamRequest(probeUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
        allowPrivateNetwork,
        redirectMode: 'manual',
      });
      const latencyMs = Date.now() - start;
      const bodyText = await readResponseTextLimited(resp, 65_536);
      const matched = matchesHealthProbeExpectedStatus(
        resp.status,
        customExpectedSpec,
        true,
      );
      if (!matched) {
        const errMsg =
          bodyText.slice(0, 240) ||
          `HTTP ${resp.status} 未命中期望状态码 (${customExpectedSpec || '2xx'})`;
        runtime.setChannelProbeStatus(channel.id, {
          ok: false,
          latencyMs,
          message: `自定义探活失败 (HTTP ${resp.status})`,
        });
        return {
          ok: false,
          statusCode: resp.status,
          latencyMs,
          protocol,
          url: probeUrl,
          model: channel.upstreamModel || '*',
          preview: '',
          error: errMsg,
        };
      }
      runtime.markSuccess(channel.id);
      runtime.setChannelProbeStatus(channel.id, {
        ok: true,
        latencyMs,
        message: `自定义探活正常 (${latencyMs}ms)`,
      });
      return {
        ok: true,
        statusCode: resp.status,
        latencyMs,
        protocol,
        url: probeUrl,
        model: channel.upstreamModel || '*',
        preview: bodyText.slice(0, 120) || `HTTP ${resp.status}`,
        error: '',
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const errMsg = err instanceof Error ? err.message : '自定义探活请求失败';
      runtime.setChannelProbeStatus(channel.id, {
        ok: false,
        latencyMs,
        message: errMsg,
      });
      return {
        ok: false,
        statusCode: 0,
        latencyMs,
        protocol,
        url: probeUrl,
        model: channel.upstreamModel || '*',
        preview: '',
        error: errMsg,
      };
    } finally {
      clearTimeout(timer);
    }
  }
  const fallbackPublicModel =
    db?.getSystemSettings().publicModelId || 'deepseek-v4.1-flash';

  let testModel: string;
  if (explicitModel) {
    testModel = explicitModel;
  } else if (isPassthroughChannel(channel)) {
    const mappedTarget = Object.values(channel.modelMap ?? {}).find(
      (v) => typeof v === 'string' && v.trim().length > 0,
    );
    const concretePattern = (channel.modelPatterns ?? []).find(
      (p) => p.trim().length > 0 && !p.includes('*'),
    );
    testModel =
      mappedTarget?.trim() ||
      concretePattern?.trim() ||
      resolveChannelUpstreamModel(channel, fallbackPublicModel);
  } else {
    testModel = resolveChannelUpstreamModel(channel, fallbackPublicModel);
  }

  const url = buildUpstreamUrl(
    channel,
    protocol,
    protocol === 'gemini' ? { model: testModel, stream: false } : undefined,
  );
  if ((channel.ownerMerchantId || PLATFORM_MERCHANT_ID) !== PLATFORM_MERCHANT_ID) {
    const overrideErr = validateMerchantEndpointOverrides(
      channel.endpointOverrides,
    );
    if (overrideErr) {
      return {
        ok: false,
        statusCode: 400,
        latencyMs: 0,
        protocol,
        url,
        model: testModel,
        preview: '',
        error: overrideErr,
      };
    }
  }
  const isNativeMagpieChannel = Boolean(
    params.magpiePlugins?.getNativeAccountForChannel(channel.id),
  );
  const skipVirtualPluginDns =
    isNativeMagpieChannel &&
    channel.baseUrl.startsWith('https://magpie-plugin.local/');
  if (!skipVirtualPluginDns) {
    const urlCheck = await validateUpstreamBaseUrlWithDns(channel.baseUrl, {
      allowPrivateNetwork,
    });
    const finalUrlCheck = urlCheck.ok
      ? await validateUpstreamBaseUrlWithDns(url, {
          allowPrivateNetwork,
          allowQuery: true,
        })
      : urlCheck;
    if (!finalUrlCheck.ok) {
      return {
        ok: false,
        statusCode: 400,
        latencyMs: 0,
        protocol,
        url,
        model: testModel,
        preview: '',
        error: finalUrlCheck.message,
      };
    }
  }
  const headers = buildUpstreamHeaders(channel, protocol, {
    'x-opencode-session': `ses_probe_${channel.id}`,
  });
  let reqBody: string | Buffer;
  if (protocol === 'openai-audio-transcriptions') {
    const mp = buildMultipartAudioBody({
      fileBuffer: createSilentWavBuffer(160),
      fileName: 'probe.wav',
      model: testModel,
    });
    headers['content-type'] = mp.contentType;
    headers.accept = 'application/json';
    reqBody = mp.body;
  } else {
    if (protocol === 'openai-audio-speech') {
      headers.accept = 'audio/*, application/octet-stream, application/json';
    }
    reqBody = JSON.stringify(buildMinimalTestBody(protocol, testModel));
  }

  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);

  try {
    const nativeResp =
      isNativeMagpieChannel && typeof reqBody === 'string' && params.magpiePlugins
        ? await params.magpiePlugins.dispatchNativeChannelRequest(channel.id, {
            url,
            method: 'POST',
            headers,
            body: reqBody,
            signal: controller.signal,
            sessionId: `ses_probe_${channel.id}`,
            protocol,
          })
        : null;
    const resp =
      nativeResp ??
      (await upstreamRequest(url, {
        method: 'POST',
        headers,
        body: reqBody,
        signal: controller.signal,
        allowPrivateNetwork,
        redirectMode: 'manual',
      }));
    const latencyMs = Date.now() - start;

    if (protocol === 'openai-audio-speech' && resp.ok) {
      const ab = await resp.arrayBuffer();
      const audioBuf = Buffer.from(ab.slice(0, 2 * 1024 * 1024));
      if (
        !isValidSynthesizedAudioPayload(
          resp.headers.get('content-type'),
          audioBuf,
          'mp3',
        )
      ) {
        const badPreview = audioBuf.subarray(0, 200).toString('utf8').trim();
        runtime.setChannelProbeStatus(channel.id, {
          ok: false,
          latencyMs,
          message: '手动测活失败（返回空或非音频内容）',
        });
        return {
          ok: false,
          statusCode: 502,
          latencyMs,
          protocol,
          url,
          model: testModel,
          preview: '',
          error: badPreview || 'Upstream returned empty or non-audio payload',
        };
      }
      runtime.markSuccess(channel.id);
      runtime.setChannelProbeStatus(channel.id, {
        ok: true,
        latencyMs,
        message: `测活正常 (${latencyMs}ms)`,
      });
      return {
        ok: true,
        statusCode: resp.status,
        latencyMs,
        protocol,
        url,
        model: testModel,
        preview: `audio speech synthesized (${audioBuf.byteLength} bytes)`,
        error: '',
      };
    }

    const text = await readResponseTextLimited(
      resp,
      resp.ok ? 2 * 1024 * 1024 : 65_536,
    );

    if (!resp.ok) {
      const errMsg = text.slice(0, 300) || `HTTP ${resp.status}`;
      runtime.setChannelProbeStatus(channel.id, {
        ok: false,
        latencyMs,
        message: `手动测活失败 (HTTP ${resp.status})`,
      });
      return {
        ok: false,
        statusCode: resp.status,
        latencyMs,
        protocol,
        url,
        model: testModel,
        preview: '',
        error: errMsg,
      };
    }

    let preview = '';
    if (protocol === 'openai-audio-speech') {
      preview = 'audio speech synthesized';
    } else {
      try {
        preview = extractTestPreview(protocol, JSON.parse(text));
      } catch {
        preview = text.slice(0, 120);
      }
    }

    runtime.markSuccess(channel.id);
    runtime.setChannelProbeStatus(channel.id, {
      ok: true,
      latencyMs,
      message: `测活正常 (${latencyMs}ms)`,
    });

    return {
      ok: true,
      statusCode: resp.status,
      latencyMs,
      protocol,
      url,
      model: testModel,
      preview,
      error: '',
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const errMsg = err instanceof Error ? err.message : '测活请求失败';
    runtime.setChannelProbeStatus(channel.id, {
      ok: false,
      latencyMs,
      message: errMsg,
    });
    return {
      ok: false,
      statusCode: 0,
      latencyMs,
      protocol,
      url,
      model: testModel,
      preview: '',
      error: errMsg,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeProbeModelsHelper(params: {
  parsed: z.infer<typeof probeModelsSchema>;
  existingChannel?: ChannelRecord;
  urlCheckUrl: URL;
  allowPrivateNetwork?: boolean;
}): Promise<Record<string, unknown>> {
  const { parsed, existingChannel, urlCheckUrl, allowPrivateNetwork = false } =
    params;
  let apiKey = parsed.apiKey.trim();
  const sameOriginExisting =
    existingChannel && isSameOriginUrl(parsed.baseUrl, existingChannel.baseUrl)
      ? existingChannel
      : undefined;
  if (!apiKey && sameOriginExisting) {
    apiKey = sameOriginExisting.apiKey;
  }

  const effectiveSourceType =
    parsed.sourceType ?? sameOriginExisting?.sourceType ?? 'official_payg';

  const cleanedOverrides = cleanOverrides(parsed.endpointOverrides);
  const cleanedHeaders = cleanExtraHeaders(parsed.extraHeaders);

  const url = buildUpstreamUrl(
    {
      baseUrl: parsed.baseUrl,
      endpointOverrides: cleanedOverrides,
    },
    'models',
  );
  const finalUrlCheck = await validateUpstreamBaseUrlWithDns(url, {
    allowPrivateNetwork,
    allowQuery: true,
  });
  if (!finalUrlCheck.ok) {
    return {
      ok: false,
      statusCode: 400,
      validationFailed: true,
      latencyMs: 0,
      url,
      models: [],
      error: finalUrlCheck.message,
    };
  }
  const headers = buildUpstreamHeaders(
    {
      baseUrl: parsed.baseUrl,
      apiKey,
      authType: parsed.authType as AuthType,
      authHeaderName: parsed.authHeaderName,
      extraHeaders: cleanedHeaders,
      sourceType: effectiveSourceType,
      protectionPolicy: sameOriginExisting?.protectionPolicy,
    },
    'models',
  );

  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  const tryMergeOllamaTags = async (
    existingModels: string[],
    existingDetails: Map<string, DetectedModelDetail>,
  ): Promise<{
    matched: boolean;
    models: string[];
    modelDetails: DetectedModelDetail[];
  }> => {
    const ollamaRes = await probeOllamaTagsAndPs(
      {
        baseUrl: parsed.baseUrl,
        apiKey,
        authType: parsed.authType as AuthType,
        authHeaderName: parsed.authHeaderName,
        extraHeaders: cleanedHeaders,
      },
      { timeoutMs: 3_000, allowPrivateNetwork },
    );
    if (!ollamaRes.ok) {
      return {
        matched: false,
        models: existingModels,
        modelDetails: Array.from(existingDetails.values()),
      };
    }
    const mergedDetails = new Map<string, DetectedModelDetail>(existingDetails);
    for (const detail of ollamaRes.modelDetails) {
      const prev = mergedDetails.get(detail.id);
      mergedDetails.set(detail.id, {
        id: detail.id,
        maxContextTokens:
          detail.maxContextTokens ?? prev?.maxContextTokens ?? null,
        quantization: detail.quantization ?? prev?.quantization ?? null,
        parameterSize: detail.parameterSize ?? prev?.parameterSize ?? null,
        loadedInVram: detail.loadedInVram ?? prev?.loadedInVram ?? null,
      });
    }
    const mergedModels = Array.from(
      new Set([...existingModels, ...ollamaRes.models]),
    ).sort((a, b) => {
      const aFlash = a.toLowerCase().includes('flash') ? 0 : 1;
      const bFlash = b.toLowerCase().includes('flash') ? 0 : 1;
      if (aFlash !== bFlash) return aFlash - bFlash;
      return a.localeCompare(b);
    });
    return {
      matched: true,
      models: mergedModels,
      modelDetails: mergedModels.map(
        (id) =>
          mergedDetails.get(id) ?? {
            id,
            maxContextTokens: null,
            quantization: null,
            parameterSize: null,
            loadedInVram: null,
          },
      ),
    };
  };

  const looksLikeOllamaOrSelfHosted =
    urlCheckUrl.port === '11434' ||
    existingChannel?.engineType === 'ollama' ||
    existingChannel?.providerPreset === 'ollama' ||
    existingChannel?.sourceType === 'self_hosted';

  try {
    const resp = await upstreamRequest(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
      allowPrivateNetwork,
      redirectMode: 'manual',
    });
    const latencyMs = Date.now() - start;
    const text = await readResponseTextLimited(
      resp,
      resp.ok ? 2 * 1024 * 1024 : 65_536,
    );

    if (!resp.ok) {
      const ollamaFallback = await tryMergeOllamaTags([], new Map());
      if (ollamaFallback.matched) {
        return {
          ok: true,
          statusCode: 200,
          latencyMs: Date.now() - start,
          url,
          models: ollamaFallback.models,
          engineType: 'ollama' as ResolvedSelfHostedEngineType,
          modelDetails: ollamaFallback.modelDetails,
        };
      }
      return {
        ok: false,
        statusCode: resp.status,
        latencyMs,
        url,
        models: [],
        error: text.slice(0, 240) || `HTTP ${resp.status}`,
      };
    }

    let models: string[] = [];
    const detailsById = new Map<string, DetectedModelDetail>();
    let detectedEngine: ResolvedSelfHostedEngineType | undefined;
    let hasLibraryOwner = false;

    try {
      const json = JSON.parse(text) as unknown;
      const items: unknown[] =
        json &&
        typeof json === 'object' &&
        Array.isArray((json as { data?: unknown[] }).data)
          ? (json as { data: unknown[] }).data
          : json &&
              typeof json === 'object' &&
              Array.isArray((json as { models?: unknown[] }).models)
            ? (json as { models: unknown[] }).models
            : Array.isArray(json)
              ? json
              : [];

      for (const item of items) {
        if (typeof item === 'string' && item.trim()) {
          const id = item.trim();
          models.push(id);
          if (!detailsById.has(id)) {
            detailsById.set(id, {
              id,
              maxContextTokens: null,
              quantization: null,
              parameterSize: null,
              loadedInVram: null,
            });
          }
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const rawId =
          typeof obj.id === 'string' && obj.id.trim()
            ? obj.id.trim()
            : typeof obj.name === 'string' && obj.name.trim()
              ? obj.name.trim().replace(/^models\//i, '')
              : '';
        const id = rawId;
        if (!id) continue;
        const ownedBy =
          typeof obj.owned_by === 'string'
            ? obj.owned_by.trim().toLowerCase()
            : '';
        if (ownedBy === 'vllm') detectedEngine = 'vllm';
        if (ownedBy === 'library') hasLibraryOwner = true;
        const maxModelLen =
          typeof obj.max_model_len === 'number' &&
          Number.isFinite(obj.max_model_len) &&
          obj.max_model_len > 0
            ? Math.round(obj.max_model_len)
            : null;
        if (maxModelLen !== null) detectedEngine = 'vllm';
        const contextLen =
          maxModelLen ??
          (typeof obj.context_length === 'number' &&
          Number.isFinite(obj.context_length) &&
          obj.context_length > 0
            ? Math.round(obj.context_length)
            : null);
        models.push(id);
        detailsById.set(id, {
          id,
          maxContextTokens: contextLen,
          quantization: null,
          parameterSize: null,
          loadedInVram: null,
        });
      }
    } catch {
      // Non-JSON response
    }

    models = Array.from(new Set(models)).sort((a, b) => {
      const aFlash = a.toLowerCase().includes('flash') ? 0 : 1;
      const bFlash = b.toLowerCase().includes('flash') ? 0 : 1;
      if (aFlash !== bFlash) return aFlash - bFlash;
      return a.localeCompare(b);
    });

    let modelDetails: DetectedModelDetail[] = models.map(
      (id) =>
        detailsById.get(id) ?? {
          id,
          maxContextTokens: null,
          quantization: null,
          parameterSize: null,
          loadedInVram: null,
        },
    );

    if (
      models.length === 0 ||
      hasLibraryOwner ||
      looksLikeOllamaOrSelfHosted
    ) {
      const ollamaMerged = await tryMergeOllamaTags(models, detailsById);
      if (ollamaMerged.matched) {
        models = ollamaMerged.models;
        modelDetails = ollamaMerged.modelDetails;
        detectedEngine = 'ollama';
      }
    }

    return {
      ok: true,
      statusCode: resp.status,
      latencyMs,
      url,
      models,
      ...(detectedEngine ? { engineType: detectedEngine } : {}),
      modelDetails,
    };
  } catch (err) {
    const ollamaFallback = await tryMergeOllamaTags([], new Map());
    if (ollamaFallback.matched) {
      return {
        ok: true,
        statusCode: 200,
        latencyMs: Date.now() - start,
        url,
        models: ollamaFallback.models,
        engineType: 'ollama' as ResolvedSelfHostedEngineType,
        modelDetails: ollamaFallback.modelDetails,
      };
    }
    return {
      ok: false,
      statusCode: 0,
      latencyMs: Date.now() - start,
      url,
      models: [],
      error: err instanceof Error ? err.message : '拉取模型失败',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeProbeQuotaHelper(params: {
  parsed: z.infer<typeof probeQuotaSchema>;
  existingChannel?: ChannelRecord;
  urlCheckUrl: URL;
  allowPrivateNetwork: boolean;
  usdToCnyRate: number;
}) {
  const start = Date.now();
  const { parsed, existingChannel, urlCheckUrl, allowPrivateNetwork, usdToCnyRate } = params;

  let resolvedKeys: string[] = [];
  if (Array.isArray(parsed.apiKeys) && parsed.apiKeys.length > 0) {
    resolvedKeys = cleanChannelApiKeys(parsed.apiKeys);
  } else if (parsed.apiKey.trim()) {
    resolvedKeys = cleanChannelApiKeys([parsed.apiKey]);
  } else if (
    existingChannel &&
    isSameOriginUrl(parsed.baseUrl, existingChannel.baseUrl)
  ) {
    resolvedKeys =
      existingChannel.apiKeys && existingChannel.apiKeys.length > 0
        ? [...existingChannel.apiKeys]
        : existingChannel.apiKey
          ? [existingChannel.apiKey]
          : [];
  }

  if (parsed.authType !== 'none' && resolvedKeys.length === 0) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      quota: null,
      error: '请先输入上游 API Key（或保留原地址使用已保存的密钥）',
    };
  }

  const probeSpec = {
    id: existingChannel?.id ?? 'probe_preview',
    providerPreset: (parsed.providerPreset ??
      existingChannel?.providerPreset ??
      'custom') as ProviderPresetId,
    baseUrl: urlCheckUrl.toString().replace(/\/+$/, ''),
    apiKey: resolvedKeys[0] ?? '',
    apiKeys: resolvedKeys,
    authType: parsed.authType as AuthType,
    authHeaderName: parsed.authHeaderName,
    extraHeaders: cleanExtraHeaders(parsed.extraHeaders),
    sourceType: parsed.sourceType ?? existingChannel?.sourceType,
    ownerMerchantId: existingChannel?.ownerMerchantId ?? PLATFORM_MERCHANT_ID,
    allowPrivateTarget: allowPrivateNetwork,
    quotaProbeType: parsed.quotaProbeType as QuotaProbeType,
  };

  const effectiveProbe = resolveEffectiveQuotaProbeType(probeSpec, 'manual');
  if (!effectiveProbe) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      quota: null,
      error: '当前探针类型已设为关闭，请选择余额探针方式后再测额',
    };
  }

  const { snapshot } = await probeChannelQuotaOnce(
    probeSpec,
    effectiveProbe,
    usdToCnyRate,
  );
  return {
    ok: !snapshot.error,
    latencyMs: Date.now() - start,
    quota: snapshot,
    error: snapshot.error,
  };
}

export function registerChannelProbeRoutes(
  router: Hono,
  deps: ChannelsRouteDeps,
  buildSnapshot: (ch: ChannelRecord, now?: number) => ChannelRuntimeSnapshot,
): void {
  const runChannelInferenceTest = (
    channel: ChannelRecord,
    explicitModel = '',
    allowPrivateNetwork = false,
  ) =>
    runChannelInferenceTestHelper({
      db: deps.db,
      runtime: deps.runtime,
      channel,
      explicitModel,
      allowPrivateNetwork,
      magpiePlugins: deps.magpiePlugins,
    });

  router.post('/detect-engine', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = detectEngineSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const existing = parsed.data.channelId
      ? deps.repo.getChannelById(parsed.data.channelId)
      : undefined;
    const requestedAllowPrivate =
      parsed.data.allowPrivateTarget ?? existing?.allowPrivateTarget ?? false;
    if (
      requestedAllowPrivate &&
      (!allowPrivateNetworkForContext(c) ||
        (existing &&
          !canChannelEnablePrivateTarget({
            ownerMerchantId: existing.ownerMerchantId,
            sourceType: existing.sourceType,
          })))
    ) {
      return c.json(
        {
          error: 'invalid_request',
          message:
            '仅平台自营（mch_platform）的自建引擎（self_hosted）渠道允许开启内网目标访问',
        },
        400,
      );
    }
    const allowPrivateNetwork = Boolean(requestedAllowPrivate);

    const urlCheck = await validateUpstreamBaseUrlWithDns(parsed.data.baseUrl, {
      allowPrivateNetwork,
    });
    if (!urlCheck.ok) {
      return c.json(
        { error: 'invalid_request', message: urlCheck.message },
        400,
      );
    }

    let apiKey = parsed.data.apiKey.trim();
    if (
      !apiKey &&
      existing &&
      isSameOriginUrl(parsed.data.baseUrl, existing.baseUrl)
    ) {
      apiKey = existing.apiKey;
    }

    const result = await detectSelfHostedEngine(
      {
        baseUrl: parsed.data.baseUrl,
        apiKey,
        authType: parsed.data.authType as AuthType,
        authHeaderName: parsed.data.authHeaderName,
        extraHeaders: cleanExtraHeaders(parsed.data.extraHeaders),
      },
      { allowPrivateNetwork },
    );

    return c.json(result, 200);
  });

  router.post('/probe-models', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = probeModelsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const existingChannel = parsed.data.channelId
      ? deps.repo.getChannelById(parsed.data.channelId)
      : undefined;
    const effectiveOwnerMerchantId =
      existingChannel?.ownerMerchantId ?? PLATFORM_MERCHANT_ID;
    const effectiveSourceType =
      parsed.data.sourceType ?? existingChannel?.sourceType ?? 'official_payg';
    const requestedAllowPrivate =
      parsed.data.allowPrivateTarget ??
      existingChannel?.allowPrivateTarget ??
      false;
    if (
      requestedAllowPrivate &&
      (!allowPrivateNetworkForContext(c) ||
        !canChannelEnablePrivateTarget({
          ownerMerchantId: effectiveOwnerMerchantId,
          sourceType: effectiveSourceType,
        }))
    ) {
      return c.json(
        {
          error: 'invalid_request',
          message:
            '仅平台自营（mch_platform）的自建引擎（self_hosted）渠道允许开启内网目标访问',
        },
        400,
      );
    }
    if (effectiveOwnerMerchantId !== PLATFORM_MERCHANT_ID) {
      const overrideErr = validateMerchantEndpointOverrides(
        parsed.data.endpointOverrides,
      );
      if (overrideErr) {
        return c.json(
          { error: 'invalid_request', message: overrideErr },
          400,
        );
      }
    }

    const allowPrivateNetwork = Boolean(requestedAllowPrivate);
    const urlCheck = await validateUpstreamBaseUrlWithDns(parsed.data.baseUrl, {
      allowPrivateNetwork,
    });
    if (!urlCheck.ok) {
      return c.json(
        { error: 'invalid_request', message: urlCheck.message },
        400,
      );
    }

    const result = await executeProbeModelsHelper({
      parsed: parsed.data,
      existingChannel,
      urlCheckUrl: urlCheck.url,
      allowPrivateNetwork,
    });
    if (result.validationFailed) {
      return c.json(
        {
          error: 'invalid_request',
          message: String(result.error || '请求 URL 无效'),
        },
        400,
      );
    }
    return c.json(result, 200);
  });

  router.post('/probe-quota', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = probeQuotaSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const existingChannel = parsed.data.channelId
      ? deps.repo.getChannelById(parsed.data.channelId)
      : undefined;
    const effectiveOwnerMerchantId =
      existingChannel?.ownerMerchantId ?? PLATFORM_MERCHANT_ID;
    const effectiveSourceType =
      parsed.data.sourceType ?? existingChannel?.sourceType ?? 'official_payg';
    const requestedAllowPrivate =
      parsed.data.allowPrivateTarget ??
      existingChannel?.allowPrivateTarget ??
      false;
    if (
      requestedAllowPrivate &&
      (!allowPrivateNetworkForContext(c) ||
        !canChannelEnablePrivateTarget({
          ownerMerchantId: effectiveOwnerMerchantId,
          sourceType: effectiveSourceType,
        }))
    ) {
      return c.json(
        {
          error: 'invalid_request',
          message:
            '仅平台自营（mch_platform）的自建引擎（self_hosted）渠道允许开启内网目标访问',
        },
        400,
      );
    }

    const allowPrivateNetwork = Boolean(requestedAllowPrivate);
    const urlCheck = await validateUpstreamBaseUrlWithDns(parsed.data.baseUrl, {
      allowPrivateNetwork,
    });
    if (!urlCheck.ok) {
      return c.json(
        { error: 'invalid_request', message: urlCheck.message },
        400,
      );
    }

    const rate = deps.db?.getSystemSettings().relayQuota?.usdToCnyRate ?? 7.2;
    const result = await executeProbeQuotaHelper({
      parsed: parsed.data,
      existingChannel,
      urlCheckUrl: urlCheck.url,
      allowPrivateNetwork,
      usdToCnyRate: rate,
    });
    return c.json(result, 200);
  });

  router.post('/:id/unquarantine', async (c) => {
    const id = c.req.param('id');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }

    const body = await c.req.json().catch(() => ({}));
    const parsed = unquarantineSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const runTest = parsed.data.runTest && !channel.upstreamChannelId;
    const explicitModel = parsed.data.model?.trim() ?? '';

    if (runTest) {
      const testResult = await runChannelInferenceTest(
        channel,
        explicitModel,
        shouldAllowPrivateNetworkForChannel(deps.repo, channel),
      );
      if (!testResult.ok) {
        return c.json(
          {
            ok: false,
            error: testResult.error,
            statusCode: testResult.statusCode,
            channel: deps.repo.toPublicChannel(channel, {
              runtime: buildSnapshot(channel),
            }),
            testResult,
          },
          200,
        );
      }

      const released = deps.repo.unquarantineChannel(id) ?? channel;
      deps.runtime.clearCooldown(id);
      return c.json(
        {
          ok: true,
          channel: deps.repo.toPublicChannel(released, {
            runtime: buildSnapshot(released),
          }),
          testResult,
        },
        200,
      );
    }

    const released = deps.repo.unquarantineChannel(id) ?? channel;
    deps.runtime.clearCooldown(id);
    return c.json(
      {
        ok: true,
        channel: deps.repo.toPublicChannel(released, {
          runtime: buildSnapshot(released),
        }),
      },
      200,
    );
  });

  router.post('/:id/test', async (c) => {
    const id = c.req.param('id');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    if (channel.upstreamChannelId) {
      return c.json(
        {
          error: 'resale_channel_no_direct_test',
          message: '转卖渠道复用上游通道，不支持直接测活',
        },
        400,
      );
    }

    const reqBody = (await c.req.json().catch(() => null)) as {
      model?: unknown;
    } | null;
    const explicitModel =
      typeof reqBody?.model === 'string' && reqBody.model.trim()
        ? reqBody.model.trim()
        : '';

    const result = await runChannelInferenceTest(
      channel,
      explicitModel,
      shouldAllowPrivateNetworkForChannel(deps.repo, channel),
    );
    if (result.ok && channel.healthStatus === 'quarantined') {
      deps.repo.unquarantineChannel(id);
      deps.runtime.clearCooldown(id);
    }

    return c.json(result);
  });
}
