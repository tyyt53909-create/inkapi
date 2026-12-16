import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { roundMicroCny } from '../core/billing-chain.js';
import type { MysteryShopperEngine } from '../core/mystery-shopper.js';
import type { AlertNotifier } from '../core/notifier.js';
import type { ChannelProtocol } from '../core/presets.js';
import { resolvePricingRule } from '../core/pricing.js';
import { handleProxyRequest, type ProxyDeps } from '../core/proxy.js';
import {
  buildChannelAccessContext,
  collectExposedModelsFromEntries,
  filterResolvedEntriesForModel,
  isKeyModelAllowed,
  resolveEffectiveAllowedGroups,
  resolveEffectiveAllowedSourceTypes,
  resolveEligibleChannelEntries,
} from '../core/router.js';
import {
  evaluateChannelModelAccess,
  extractExplicitPaidAuthorization,
  pickHigherPriorityAccessDecision,
  resolveCallerPlanTierContext,
  type ChannelAccessMode,
  type ChannelModelAccessDecision,
} from '../core/router/tier-gate.js';
import { getWalletSpendableMicro } from '../db/repositories.js';
import type { RuntimeState } from '../core/runtime-state.js';
import { DAY_MS } from '../core/time.js';
import type { UsagePoller } from '../core/usage-poller.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import { MerchantPortalRepository } from '../db/merchant-portal-repo.js';
import type { ChannelSourceType, FlashRepository } from '../db/repositories.js';
import {
  toPlainArray,
  type CreditsSettings,
  type FlashDatabase,
} from '../db/sqlite.js';
import {
  MAX_AUDIO_UPLOAD_BYTES,
  MAX_SPEECH_INPUT_CHARS,
  executeParsedAudioTranscription,
  handleAudioSpeechRequest,
  preflightCheckApiKeyBeforeUpload,
  readLimitedBinaryBody,
  toZeroCopyUint8Array,
} from '../protocols/audio-handler.js';
import {
  handleImagesGenerationsRequest,
  handleRerankRequest,
} from '../protocols/rerank-images-handler.js';
import { buildAuthenticatedUser, requireAuth } from './auth.js';
import { computeLatencyPercentiles } from './stats/helpers.js';

export interface MePlaygroundRouteDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  runtime: RuntimeState;
  merchantPortal?: MerchantPortalRepository;
  usagePoller?: UsagePoller;
  mysteryShopper?: MysteryShopperEngine;
  notifier?: AlertNotifier;
}

export interface CatalogModelItem {
  id: string;
  label: string;
  offPeakDiscount: boolean;
  minMultiplier: number;
  maxMultiplier: number;
  inputPerMCny: number;
  outputPerMCny: number;
  cacheReadPerMCny: number;
  perRequestCny: number;
  inputPerMCredits: number;
  outputPerMCredits: number;
  cacheReadPerMCredits: number;
  perRequestCredits: number;
  sourceTypes: ChannelSourceType[];
  protocols: ChannelProtocol[];
  reputationScore: number | null;
  successRate: number | null;
  ttftMs: number | null;
  accessMode?: ChannelAccessMode;
  requiresPaidAuth?: boolean;
}

export interface ModelsCatalogResponse {
  models: CatalogModelItem[];
  requiresPaidAuthModels?: CatalogModelItem[];
  publicModelId: string;
  credits: CreditsSettings;
}

const CANONICAL_SOURCES: readonly ChannelSourceType[] = [
  'official_payg', 'self_hosted', 'subscription_relay',
];
const CANONICAL_PROTOCOLS: readonly ChannelProtocol[] = [
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
];

const playgroundChatSchema = z.object({
  keyId: z.string().trim().min(1, '请选择用于试玩的子 Key'),
  model: z.string().trim().min(1, '请选择模型').max(160),
  messages: z
    .array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().max(100_000) }))
    .min(1, '请至少输入一条消息')
    .max(60, '单次对话消息条数不能超过 60 条'),
  stream: z.boolean().optional().default(true),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(32768).optional(),
  authorizePaid: z.boolean().optional(),
});

const playgroundImagesSchema = z.object({
  keyId: z.string().trim().min(1, '请选择用于试玩的子 Key'),
  model: z.string().trim().min(1, '请选择文生图模型').max(160),
  prompt: z
    .string()
    .trim()
    .min(1, '请输入画面描述 Prompt')
    .max(4000, '画面描述不能超过 4000 字符'),
  n: z.number().int().min(1).max(4).optional().default(1),
  size: z
    .enum(['1024x1024', '1024x1792', '1792x1024', '512x512', '256x256'])
    .optional(),
  quality: z.enum(['standard', 'hd', 'auto']).optional(),
  responseFormat: z.enum(['url', 'b64_json']).optional(),
});

const playgroundRerankSchema = z.object({
  keyId: z.string().trim().min(1, '请选择用于试玩的子 Key'),
  model: z.string().trim().min(1, '请选择重排模型').max(160),
  query: z
    .string()
    .trim()
    .min(1, '请输入查询语句 Query')
    .max(4000, '查询语句不能超过 4000 字符'),
  documents: z
    .array(z.string().trim().min(1, '候选文档不能为空').max(8000))
    .min(1, '请至少输入 1 条候选文档')
    .max(50, '试玩单次最多支持 50 条候选文档'),
  topN: z.number().int().min(1).max(50).optional(),
});

const playgroundSpeechSchema = z.object({
  keyId: z.string().trim().min(1, '请选择用于试玩的子 Key'),
  model: z.string().trim().min(1, '请选择语音合成模型').max(160),
  input: z
    .string()
    .trim()
    .min(1, '请输入需要合成语音的文本')
    .max(
      MAX_SPEECH_INPUT_CHARS,
      `合成文本不能超过 ${MAX_SPEECH_INPUT_CHARS} 字符`,
    ),
  voice: z.string().trim().min(1).max(64).optional().default('alloy'),
  responseFormat: z
    .enum(['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'])
    .optional()
    .default('mp3'),
  speed: z.number().min(0.25).max(4.0).optional(),
});

const VALID_PLAYGROUND_ASR_FORMATS = new Set([
  'json',
  'text',
  'srt',
  'verbose_json',
  'vtt',
]);

async function readPlaygroundBodyLimited(
  c: Context,
  maxBytes: number,
): Promise<{ ok: true; data: unknown } | { ok: false; status: 400 | 413; error: string; message: string }> {
  const declared = Number(c.req.header('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: 'payload_too_large', message: '对话请求体超出大小限制' };
  }
  const stream = c.req.raw.body;
  let rawText = '';
  if (stream) {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413, error: 'payload_too_large', message: '对话请求体超出大小限制' };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, status: 400, error: 'invalid_request', message: '读取请求体失败' };
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    rawText = Buffer.concat(chunks).toString('utf8');
  } else {
    rawText = await c.req.text().catch(() => '');
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      return { ok: false, status: 413, error: 'payload_too_large', message: '对话请求体超出大小限制' };
    }
  }
  try {
    return { ok: true, data: JSON.parse(rawText) };
  } catch {
    return { ok: false, status: 400, error: 'invalid_request', message: '请求体必须为合法 JSON 对象' };
  }
}

export function createMePlaygroundRoutes(deps: MePlaygroundRouteDeps): Hono {
  const router = new Hono();
  const portalRepo =
    deps.merchantPortal ?? new MerchantPortalRepository(deps.db, deps.identity);

  router.use('*', requireAuth());

  router.get('/models-catalog', (c) => {
    const sessionUser = c.get('user')!;
    const dbUser = deps.identity.getUserById(sessionUser.id);
    const effectiveUser = dbUser
      ? buildAuthenticatedUser(deps.identity, dbUser)
      : sessionUser;

    const settings = deps.db.getSystemSettings();
    const allChannels = deps.repo.listChannels();
    const member = effectiveUser.walletMemberId
      ? deps.repo.getMemberById(effectiveUser.walletMemberId) ?? null
      : null;

    const effectiveGroups = resolveEffectiveAllowedGroups(null, member);
    const effectiveSources = resolveEffectiveAllowedSourceTypes(
      null,
      member,
      effectiveUser.allowedSourceTypes,
    );
    const { caller, resaleResolver } = buildChannelAccessContext({
      repo: deps.repo,
      portalRepo,
      allChannels,
      ownerUserId: effectiveUser.id,
      walletMemberId: effectiveUser.walletMemberId,
    });
    const resolved = resolveEligibleChannelEntries({
      allChannels,
      caller,
      resaleResolver,
      groupFilter: effectiveGroups,
      sourceFilter: effectiveSources,
    });

    const explicitPaidAuth = extractExplicitPaidAuthorization(c.req.raw.headers);
    const tierCtx = resolveCallerPlanTierContext({
      db: deps.db,
      ownerUserId: effectiveUser.id,
      walletMemberId: effectiveUser.walletMemberId,
      walletSpendableMicro: member ? getWalletSpendableMicro(member) : null,
      explicitPaidAuth,
    });

    const candidateModelIds =
      resolved.visibilityOrCascadeFilteredAll ||
      resolved.groupFilteredAll ||
      resolved.sourceFilteredAll
        ? []
        : collectExposedModelsFromEntries(
            settings,
            resolved.eligibleEntries,
          ).filter(
            (id) =>
              !member ||
              member.allowedModels.length === 0 ||
              isKeyModelAllowed({ allowedModels: member.allowedModels }, id),
          );

    const matchedByModel = new Map<
      string,
      ReturnType<typeof filterResolvedEntriesForModel>
    >();
    const modelDecisionMap = new Map<string, ChannelModelAccessDecision>();
    const exposedModelIds: string[] = [];
    const requiresPaidAuthModelIds: string[] = [];
    const allAccessibleChannelIds = new Set<string>();

    for (const modelId of candidateModelIds) {
      const matched = filterResolvedEntriesForModel(
        resolved.eligibleEntries,
        modelId,
        settings,
      );
      let bestDecision: ChannelModelAccessDecision | undefined;
      const allowedMatched: typeof matched = [];
      for (const entry of matched) {
        const decision = evaluateChannelModelAccess(
          entry.entryChannel,
          modelId,
          tierCtx,
        );
        bestDecision = pickHigherPriorityAccessDecision(bestDecision, decision);
        if (decision.allowed) {
          allowedMatched.push(entry);
        }
      }
      if (!bestDecision) continue;
      modelDecisionMap.set(modelId, bestDecision);
      if (bestDecision.allowed && allowedMatched.length > 0) {
        exposedModelIds.push(modelId);
        matchedByModel.set(modelId, allowedMatched);
        for (const entry of allowedMatched) {
          allAccessibleChannelIds.add(entry.entryChannel.id);
          allAccessibleChannelIds.add(entry.physicalChannel.id);
        }
      } else if (bestDecision.accessMode === 'requires_paid_auth') {
        requiresPaidAuthModelIds.push(modelId);
        matchedByModel.set(modelId, matched);
      }
    }

    if (exposedModelIds.length === 0 && requiresPaidAuthModelIds.length === 0) {
      return c.json({
        models: [],
        requiresPaidAuthModels: [],
        publicModelId: settings.publicModelId,
        credits: settings.credits,
      } satisfies ModelsCatalogResponse);
    }

    const telemetryRows =
      allAccessibleChannelIds.size > 0 && exposedModelIds.length > 0
        ? toPlainArray(
            deps.db.raw
              .prepare(
                `SELECT
                  request_model,
                  COALESCE(served_channel_id, channel_id) AS eff_channel_id,
                  outcome,
                  ttft_ms
                 FROM request_logs
                 WHERE created_at >= ?
                   AND request_model IN (${exposedModelIds.map(() => '?').join(', ')})
                   AND COALESCE(served_channel_id, channel_id) IN (${Array.from(
                     allAccessibleChannelIds,
                   )
                     .map(() => '?')
                     .join(', ')})
                   AND status_code NOT IN (400, 499)`,
              )
              .all(
                Date.now() - DAY_MS,
                ...exposedModelIds,
                ...Array.from(allAccessibleChannelIds),
              ) as Array<{
              request_model: string;
              eff_channel_id: string | null;
              outcome: string;
              ttft_ms: number | null;
            }>,
          )
        : [];

    const rowsByModel = new Map<
      string,
      Array<{
        eff_channel_id: string | null;
        outcome: string;
        ttft_ms: number | null;
      }>
    >();
    for (const row of telemetryRows) {
      const list = rowsByModel.get(row.request_model);
      if (list) {
        list.push(row);
      } else {
        rowsByModel.set(row.request_model, [row]);
      }
    }

    // Selling credit prices strictly use `saleCreditsPerCny` (decoupled from recharge rate!)
    const salePerCny =
      settings.credits.saleCreditsPerCny > 0
        ? settings.credits.saleCreditsPerCny
        : 100;

    const buildCatalogItem = (modelId: string): CatalogModelItem => {
      const matchingEntries = matchedByModel.get(modelId) ?? [];
      const decision = modelDecisionMap.get(modelId);
      const multipliers = matchingEntries
        .map((e) => e.compoundMultiplier)
        .filter((m) => typeof m === 'number' && Number.isFinite(m) && m > 0);
      const minMultiplier =
        multipliers.length > 0
          ? Math.round(Math.min(...multipliers) * 1_000_000) / 1_000_000
          : 1;
      const maxMultiplier =
        multipliers.length > 0
          ? Math.round(Math.max(...multipliers) * 1_000_000) / 1_000_000
          : 1;

      const rule = resolvePricingRule(modelId, modelId, settings.modelPricing);
      const inputPerMCny = roundMicroCny(rule.inputPerM * minMultiplier);
      const outputPerMCny = roundMicroCny(rule.outputPerM * minMultiplier);
      const cacheReadPerMCny = roundMicroCny(
        rule.cacheReadPerM * minMultiplier,
      );
      const perRequestCny = roundMicroCny(
        (rule.perRequestCny ?? 0) * minMultiplier,
      );
      const inputPerMCredits = roundMicroCny(inputPerMCny * salePerCny);
      const outputPerMCredits = roundMicroCny(outputPerMCny * salePerCny);
      const cacheReadPerMCredits = roundMicroCny(cacheReadPerMCny * salePerCny);
      const perRequestCredits = roundMicroCny(perRequestCny * salePerCny);

      const sourceSet = new Set<ChannelSourceType>();
      const protoSet = new Set<ChannelProtocol>();
      const modelChannelIds = new Set<string>();
      let bestRep: number | null = null;

      for (const entry of matchingEntries) {
        sourceSet.add(entry.physicalChannel.sourceType);
        for (const p of entry.physicalChannel.protocols) {
          protoSet.add(p);
        }
        modelChannelIds.add(entry.entryChannel.id);
        modelChannelIds.add(entry.physicalChannel.id);

        const chainMinRep = entry.chainChannels.reduce((acc, ch) => {
          const score =
            typeof ch.reputationScore === 'number' &&
            Number.isFinite(ch.reputationScore)
              ? ch.reputationScore
              : 80;
          return Math.min(acc, score);
        }, Infinity);
        if (Number.isFinite(chainMinRep)) {
          bestRep = bestRep === null ? chainMinRep : Math.max(bestRep, chainMinRep);
        }
      }

      const candidateLogs = (rowsByModel.get(modelId) ?? []).filter(
        (r) => r.eff_channel_id !== null && modelChannelIds.has(r.eff_channel_id),
      );
      let okCount = 0;
      const ttftSamples: number[] = [];
      for (const log of candidateLogs) {
        const isOk =
          log.outcome === 'success' || log.outcome === 'failover_success';
        if (isOk) {
          okCount += 1;
          if (
            typeof log.ttft_ms === 'number' &&
            Number.isFinite(log.ttft_ms) &&
            log.ttft_ms >= 0
          ) {
            ttftSamples.push(log.ttft_ms);
          }
        }
      }

      const successRate =
        candidateLogs.length >= 3
          ? Math.round((okCount / candidateLogs.length) * 10_000) / 10_000
          : null;
      const ttftMs =
        ttftSamples.length > 0
          ? computeLatencyPercentiles(ttftSamples).p50
          : null;

      return {
        id: modelId,
        label: rule.label,
        offPeakDiscount: rule.offPeakDiscount,
        minMultiplier,
        maxMultiplier,
        inputPerMCny,
        outputPerMCny,
        cacheReadPerMCny,
        perRequestCny,
        inputPerMCredits,
        outputPerMCredits,
        cacheReadPerMCredits,
        perRequestCredits,
        sourceTypes: CANONICAL_SOURCES.filter((s) => sourceSet.has(s)),
        protocols: CANONICAL_PROTOCOLS.filter((p) => protoSet.has(p)),
        reputationScore:
          bestRep !== null ? Math.round(bestRep * 10) / 10 : null,
        successRate,
        ttftMs,
        accessMode: decision?.accessMode ?? 'standard',
        requiresPaidAuth: decision?.accessMode === 'requires_paid_auth',
      };
    };

    const models: CatalogModelItem[] = exposedModelIds.map(buildCatalogItem);
    const requiresPaidAuthModels: CatalogModelItem[] =
      requiresPaidAuthModelIds.map(buildCatalogItem);

    return c.json({
      models,
      requiresPaidAuthModels,
      publicModelId: settings.publicModelId,
      credits: settings.credits,
    } satisfies ModelsCatalogResponse);
  });

  router.post('/playground/chat', async (c) => {
    const sessionUser = c.get('user')!;
    const maxBytes = Math.min(
      deps.config.maxBodyBytes || 10 * 1024 * 1024,
      8 * 1024 * 1024,
    );
    const bodyResult = await readPlaygroundBodyLimited(c, maxBytes);
    if (!bodyResult.ok) {
      return c.json(
        { error: bodyResult.error, message: bodyResult.message },
        bodyResult.status,
      );
    }

    const parsed = playgroundChatSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const key = deps.repo.getApiKeyByIdAndOwner(
      parsed.data.keyId,
      sessionUser.id,
    );
    if (!key) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (!key.enabled) {
      return c.json(
        {
          error: 'key_disabled',
          message: '该子 Key 已停用，请先启用或切换其他子 Key',
        },
        403,
      );
    }

    const { model, messages, stream, temperature, maxTokens, authorizePaid } =
      parsed.data;
    const chatPayload: Record<string, unknown> = {
      model,
      messages,
      stream,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    };

    const forwardedHeaders: Record<string, string> = {
      'content-type': 'application/json',
      ...(authorizePaid || extractExplicitPaidAuthorization(c.req.raw.headers)
        ? { 'x-flash-allow-paid': '1' }
        : {}),
      ...(c.req.header('x-forwarded-for')
        ? { 'x-forwarded-for': c.req.header('x-forwarded-for')! }
        : {}),
      ...(c.req.header('x-real-ip')
        ? { 'x-real-ip': c.req.header('x-real-ip')! }
        : {}),
      ...(c.req.header('user-agent')
        ? { 'user-agent': c.req.header('user-agent')! }
        : {}),
    };

    const proxyDeps: ProxyDeps = {
      config: deps.config,
      db: deps.db,
      repo: deps.repo,
      runtime: deps.runtime,
      merchantPortal: portalRepo,
      usagePoller: deps.usagePoller,
      notifier: deps.notifier,
      mysteryShopper: deps.mysteryShopper,
    };

    const syntheticReq = new Request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: forwardedHeaders,
      body: JSON.stringify(chatPayload),
      signal: c.req.raw.signal,
    });

    const subApp = new Hono();
    subApp.post('/v1/chat/completions', (subCtx) =>
      handleProxyRequest(subCtx, 'openai-chat', proxyDeps, key),
    );

    const proxyResp = await subApp.fetch(syntheticReq, c.env);
    const outHeaders = new Headers(proxyResp.headers);
    outHeaders.delete('x-flash-studio-channel');

    return new Response(proxyResp.body, {
      status: proxyResp.status,
      headers: outHeaders,
    });
  });

  const buildPlaygroundHeadersAndDeps = (c: Context) => {
    const forwardedHeaders: Record<string, string> = {
      'content-type': 'application/json',
      ...(c.req.header('x-forwarded-for')
        ? { 'x-forwarded-for': c.req.header('x-forwarded-for')! }
        : {}),
      ...(c.req.header('x-real-ip')
        ? { 'x-real-ip': c.req.header('x-real-ip')! }
        : {}),
      ...(c.req.header('user-agent')
        ? { 'user-agent': c.req.header('user-agent')! }
        : {}),
    };
    const proxyDeps: ProxyDeps = {
      config: deps.config,
      db: deps.db,
      repo: deps.repo,
      runtime: deps.runtime,
      merchantPortal: portalRepo,
      usagePoller: deps.usagePoller,
      notifier: deps.notifier,
      mysteryShopper: deps.mysteryShopper,
    };
    return { forwardedHeaders, proxyDeps };
  };

  router.post('/playground/images', async (c) => {
    const sessionUser = c.get('user')!;
    const bodyResult = await readPlaygroundBodyLimited(c, 512 * 1024);
    if (!bodyResult.ok) {
      return c.json(
        { error: bodyResult.error, message: bodyResult.message },
        bodyResult.status,
      );
    }
    const parsed = playgroundImagesSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const key = deps.repo.getApiKeyByIdAndOwner(
      parsed.data.keyId,
      sessionUser.id,
    );
    if (!key) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (!key.enabled) {
      return c.json(
        {
          error: 'key_disabled',
          message: '该子 Key 已停用，请先启用或切换其他子 Key',
        },
        403,
      );
    }

    const { forwardedHeaders, proxyDeps } = buildPlaygroundHeadersAndDeps(c);
    const imgPayload: Record<string, unknown> = {
      model: parsed.data.model,
      prompt: parsed.data.prompt,
      n: parsed.data.n,
      ...(parsed.data.size ? { size: parsed.data.size } : {}),
      ...(parsed.data.quality ? { quality: parsed.data.quality } : {}),
      ...(parsed.data.responseFormat
        ? { response_format: parsed.data.responseFormat }
        : {}),
    };

    const syntheticReq = new Request(
      'http://127.0.0.1/v1/images/generations',
      {
        method: 'POST',
        headers: forwardedHeaders,
        body: JSON.stringify(imgPayload),
        signal: c.req.raw.signal,
      },
    );
    const subApp = new Hono();
    subApp.post('/v1/images/generations', (subCtx) =>
      handleImagesGenerationsRequest(subCtx, proxyDeps, key),
    );
    const proxyResp = await subApp.fetch(syntheticReq, c.env);
    const outHeaders = new Headers(proxyResp.headers);
    outHeaders.delete('x-flash-studio-channel');
    return new Response(proxyResp.body, {
      status: proxyResp.status,
      headers: outHeaders,
    });
  });

  router.post('/playground/rerank', async (c) => {
    const sessionUser = c.get('user')!;
    const bodyResult = await readPlaygroundBodyLimited(c, 2 * 1024 * 1024);
    if (!bodyResult.ok) {
      return c.json(
        { error: bodyResult.error, message: bodyResult.message },
        bodyResult.status,
      );
    }
    const parsed = playgroundRerankSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const key = deps.repo.getApiKeyByIdAndOwner(
      parsed.data.keyId,
      sessionUser.id,
    );
    if (!key) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (!key.enabled) {
      return c.json(
        {
          error: 'key_disabled',
          message: '该子 Key 已停用，请先启用或切换其他子 Key',
        },
        403,
      );
    }

    const { forwardedHeaders, proxyDeps } = buildPlaygroundHeadersAndDeps(c);
    const rerankPayload: Record<string, unknown> = {
      model: parsed.data.model,
      query: parsed.data.query,
      documents: parsed.data.documents,
      ...(parsed.data.topN !== undefined ? { top_n: parsed.data.topN } : {}),
      return_documents: false,
    };

    const syntheticReq = new Request('http://127.0.0.1/v1/rerank', {
      method: 'POST',
      headers: forwardedHeaders,
      body: JSON.stringify(rerankPayload),
      signal: c.req.raw.signal,
    });
    const subApp = new Hono();
    subApp.post('/v1/rerank', (subCtx) =>
      handleRerankRequest(subCtx, proxyDeps, key),
    );
    const proxyResp = await subApp.fetch(syntheticReq, c.env);
    const outHeaders = new Headers(proxyResp.headers);
    outHeaders.delete('x-flash-studio-channel');
    return new Response(proxyResp.body, {
      status: proxyResp.status,
      headers: outHeaders,
    });
  });

  router.post('/playground/audio/speech', async (c) => {
    const sessionUser = c.get('user')!;
    const bodyResult = await readPlaygroundBodyLimited(c, 64 * 1024);
    if (!bodyResult.ok) {
      return c.json(
        { error: bodyResult.error, message: bodyResult.message },
        bodyResult.status,
      );
    }
    const parsed = playgroundSpeechSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const key = deps.repo.getApiKeyByIdAndOwner(
      parsed.data.keyId,
      sessionUser.id,
    );
    if (!key) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (!key.enabled) {
      return c.json(
        {
          error: 'key_disabled',
          message: '该子 Key 已停用，请先启用或切换其他子 Key',
        },
        403,
      );
    }

    const { forwardedHeaders, proxyDeps } = buildPlaygroundHeadersAndDeps(c);
    const speechPayload: Record<string, unknown> = {
      model: parsed.data.model,
      input: parsed.data.input,
      voice: parsed.data.voice,
      response_format: parsed.data.responseFormat,
      ...(parsed.data.speed !== undefined ? { speed: parsed.data.speed } : {}),
    };

    const syntheticReq = new Request('http://127.0.0.1/v1/audio/speech', {
      method: 'POST',
      headers: forwardedHeaders,
      body: JSON.stringify(speechPayload),
      signal: c.req.raw.signal,
    });
    const subApp = new Hono();
    subApp.post('/v1/audio/speech', (subCtx) =>
      handleAudioSpeechRequest(subCtx, proxyDeps, key),
    );
    const proxyResp = await subApp.fetch(syntheticReq, c.env);
    const outHeaders = new Headers(proxyResp.headers);
    outHeaders.delete('x-flash-studio-channel');
    return new Response(proxyResp.body, {
      status: proxyResp.status,
      headers: outHeaders,
    });
  });

  router.post('/playground/audio/transcriptions', async (c) => {
    const sessionUser = c.get('user')!;
    const reqContentType = c.req.header('content-type') || '';
    if (!reqContentType.toLowerCase().includes('multipart/form-data')) {
      return c.json(
        {
          error: 'invalid_request',
          message: '请使用 multipart/form-data 上传音频文件',
        },
        400,
      );
    }

    const { forwardedHeaders, proxyDeps } = buildPlaygroundHeadersAndDeps(c);

    // Optional fast-fail header check BEFORE reading 25MB multipart upload into memory
    const headerKeyId = c.req.header('x-flash-studio-key-id')?.trim();
    if (headerKeyId) {
      const earlyKey = deps.repo.getApiKeyByIdAndOwner(
        headerKeyId,
        sessionUser.id,
      );
      if (!earlyKey) {
        return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
      }
      if (!earlyKey.enabled) {
        return c.json(
          {
            error: 'key_disabled',
            message: '该子 Key 已停用，请先启用或切换其他子 Key',
          },
          403,
        );
      }
      const earlyPreflight = preflightCheckApiKeyBeforeUpload(
        c,
        proxyDeps,
        earlyKey,
      );
      if (!earlyPreflight.ok) return earlyPreflight.response;
    }

    const rawRead = await readLimitedBinaryBody(
      c.req.raw,
      MAX_AUDIO_UPLOAD_BYTES + 512 * 1024,
    );
    if (!rawRead.ok) {
      return c.json(
        {
          error: 'payload_too_large',
          message: '上传音频文件不能超过 25 MB',
        },
        413,
      );
    }

    let formData: FormData;
    try {
      const parserReq = new Request(
        'http://127.0.0.1/api/me/playground/audio/transcriptions',
        {
          method: 'POST',
          headers: { 'content-type': reqContentType },
          body: toZeroCopyUint8Array(rawRead.buffer),
        },
      );
      formData = await parserReq.formData();
    } catch {
      return c.json(
        { error: 'invalid_request', message: '表单数据格式无效' },
        400,
      );
    }

    const rawKeyId = formData.get('keyId');
    const keyId = typeof rawKeyId === 'string' ? rawKeyId.trim() : '';
    if (!keyId) {
      return c.json(
        { error: 'invalid_request', message: '请选择用于试玩的子 Key' },
        400,
      );
    }

    const key = deps.repo.getApiKeyByIdAndOwner(keyId, sessionUser.id);
    if (!key) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (!key.enabled) {
      return c.json(
        {
          error: 'key_disabled',
          message: '该子 Key 已停用，请先启用或切换其他子 Key',
        },
        403,
      );
    }

    const preflight = preflightCheckApiKeyBeforeUpload(c, proxyDeps, key);
    if (!preflight.ok) return preflight.response;

    const rawFile = formData.get('file');
    if (!rawFile || typeof rawFile === 'string' || !(rawFile instanceof Blob)) {
      return c.json(
        { error: 'invalid_request', message: '请上传需要转写的音频文件' },
        400,
      );
    }
    if (rawFile.size <= 0) {
      return c.json(
        { error: 'invalid_request', message: '上传的音频文件不能为空' },
        400,
      );
    }
    if (rawFile.size > MAX_AUDIO_UPLOAD_BYTES) {
      return c.json(
        { error: 'payload_too_large', message: '上传音频文件不能超过 25 MB' },
        413,
      );
    }

    const rawModel = formData.get('model');
    const model = typeof rawModel === 'string' ? rawModel.trim() : '';
    if (!model || model.length > 160) {
      return c.json(
        { error: 'invalid_request', message: '请选择语音转写模型' },
        400,
      );
    }

    const rawLanguage = formData.get('language');
    const language =
      typeof rawLanguage === 'string' && rawLanguage.trim()
        ? rawLanguage.trim().slice(0, 32)
        : undefined;

    const rawPrompt = formData.get('prompt');
    const prompt =
      typeof rawPrompt === 'string' && rawPrompt.trim()
        ? rawPrompt.trim()
        : undefined;
    if (prompt && prompt.length > 16_000) {
      return c.json(
        { error: 'invalid_request', message: '提示词不能超过 16000 字符' },
        400,
      );
    }

    const rawRespFmt =
      formData.get('responseFormat') ?? formData.get('response_format');
    const responseFormat =
      typeof rawRespFmt === 'string' && rawRespFmt.trim()
        ? rawRespFmt.trim().toLowerCase()
        : 'json';
    if (!VALID_PLAYGROUND_ASR_FORMATS.has(responseFormat)) {
      return c.json(
        {
          error: 'invalid_request',
          message: '返回格式仅支持 json、verbose_json、text、srt 或 vtt',
        },
        400,
      );
    }

    const rawTemp = formData.get('temperature');
    let temperature: number | undefined;
    if (typeof rawTemp === 'string' && rawTemp.trim() !== '') {
      const t = Number(rawTemp);
      if (!Number.isFinite(t) || t < 0 || t > 1) {
        return c.json(
          { error: 'invalid_request', message: 'temperature 须在 0 到 1 之间' },
          400,
        );
      }
      temperature = t;
    }

    const fileBuffer = Buffer.from(await rawFile.arrayBuffer());
    const fileName =
      typeof (rawFile as File).name === 'string' && (rawFile as File).name.trim()
        ? (rawFile as File).name.trim()
        : 'audio.wav';
    const fileMimeType = rawFile.type || 'audio/wav';

    const syntheticReq = new Request(
      'http://127.0.0.1/v1/audio/transcriptions',
      {
        method: 'POST',
        headers: forwardedHeaders,
        body: '{}',
        signal: c.req.raw.signal,
      },
    );
    const subApp = new Hono();
    subApp.post('/v1/audio/transcriptions', (subCtx) =>
      executeParsedAudioTranscription({
        c: subCtx,
        deps: proxyDeps,
        verifiedApiKey: key,
        fileBuffer,
        fileName,
        fileMimeType,
        rawModel: model,
        language,
        prompt,
        responseFormat,
        temperature,
      }),
    );
    const proxyResp = await subApp.fetch(syntheticReq, c.env);
    const outHeaders = new Headers(proxyResp.headers);
    outHeaders.delete('x-flash-studio-channel');
    return new Response(proxyResp.body, {
      status: proxyResp.status,
      headers: outHeaders,
    });
  });

  return router;
}
