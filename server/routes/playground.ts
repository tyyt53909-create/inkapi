import { Hono } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import {
  extractSessionFingerprint,
  resolveOpenCodeSessionId,
} from '../core/fingerprint.js';
import type { ChannelProtocol } from '../core/presets.js';
import {
  buildChannelAccessContext,
  buildRoutePlan,
  collectExposedModelsFromEntries,
  isModelAllowedForEntries,
  resolveChannelUpstreamModel,
  resolveEligibleChannelEntries,
  resolveModelStickyScopeForEntries,
} from '../core/router.js';
import { parseRetryAfterMs, type RuntimeState } from '../core/runtime-state.js';
import { shouldAllowPrivateNetworkForChannel } from '../core/ssrf.js';
import { buildUpstreamHeaders, buildUpstreamUrl } from '../core/upstream.js';
import {
  readResponseTextLimited,
  upstreamRequest,
} from '../core/upstream-fetch.js';
import {
  getMerchantPortalRepository,
  type MerchantPortalRepository,
} from '../db/merchant-portal-repo.js';
import type {
  AttemptTraceItem,
  FlashRepository,
} from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import {
  anthropicToOpenAiRequest,
  anthropicToOpenAiResponse,
  chatToResponsesResponse,
  emptyUsage,
  extractUsageFromPayload,
  openAiToAnthropicRequest,
  openAiToAnthropicResponse,
  responsesToChatRequest,
} from '../protocols/translator.js';

export interface PlaygroundRouteDeps {
  config?: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
  merchantPortal?: MerchantPortalRepository;
}

const runSchema = z.object({
  model: z.string().min(1).max(120),
  protocol: z.enum(['openai-chat', 'openai-responses', 'anthropic']),
  prompt: z.string().min(1).max(2000).default('Reply with OK and your model name.'),
  sessionId: z.string().max(120).optional(),
});

function buildClientBody(
  protocol: ChannelProtocol,
  model: string,
  prompt: string,
): Record<string, unknown> {
  if (protocol === 'anthropic') {
    return {
      model,
      max_tokens: 64,
      stream: false,
      messages: [{ role: 'user', content: prompt }],
    };
  }
  if (protocol === 'openai-responses') {
    return {
      model,
      max_output_tokens: 64,
      stream: false,
      input: prompt,
    };
  }
  return {
    model,
    max_tokens: 64,
    stream: false,
    messages: [{ role: 'user', content: prompt }],
  };
}

function toUpstreamBody(
  clientProtocol: ChannelProtocol,
  upstreamProtocol: ChannelProtocol,
  body: Record<string, unknown>,
  upstreamModel: string,
): Record<string, unknown> {
  if (clientProtocol === upstreamProtocol) {
    return { ...body, model: upstreamModel };
  }
  if (clientProtocol === 'anthropic' && upstreamProtocol === 'openai-chat') {
    return anthropicToOpenAiRequest(body, upstreamModel);
  }
  if (clientProtocol === 'openai-chat' && upstreamProtocol === 'anthropic') {
    return openAiToAnthropicRequest(body, upstreamModel);
  }
  if (
    clientProtocol === 'openai-responses' &&
    upstreamProtocol === 'openai-chat'
  ) {
    return responsesToChatRequest(body, upstreamModel);
  }
  if (
    clientProtocol === 'openai-responses' &&
    upstreamProtocol === 'anthropic'
  ) {
    const chatReq = responsesToChatRequest(body, upstreamModel);
    return openAiToAnthropicRequest(chatReq, upstreamModel);
  }
  return { ...body, model: upstreamModel };
}

function extractReplyPreview(
  clientProtocol: ChannelProtocol,
  upstreamProtocol: ChannelProtocol,
  upstreamJson: Record<string, unknown>,
  requestModel: string,
): string {
  const clientPayload =
    clientProtocol === upstreamProtocol
      ? upstreamJson
      : clientProtocol === 'anthropic' && upstreamProtocol === 'openai-chat'
        ? openAiToAnthropicResponse(upstreamJson, requestModel)
        : clientProtocol === 'openai-chat' && upstreamProtocol === 'anthropic'
          ? anthropicToOpenAiResponse(upstreamJson, requestModel)
          : clientProtocol === 'openai-responses' &&
              upstreamProtocol === 'openai-chat'
            ? chatToResponsesResponse(upstreamJson, requestModel)
            : chatToResponsesResponse(
                anthropicToOpenAiResponse(upstreamJson, requestModel),
                requestModel,
              );

  if (clientProtocol === 'anthropic') {
    const blocks = Array.isArray(clientPayload.content)
      ? clientPayload.content
      : [];
    const text = blocks
      .map((b) =>
        b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text'
          ? String((b as Record<string, unknown>).text ?? '')
          : '',
      )
      .filter(Boolean)
      .join('\n');
    return text.slice(0, 300);
  }
  if (clientProtocol === 'openai-responses') {
    return String(clientPayload.output_text ?? '').slice(0, 300);
  }
  const choices = Array.isArray(clientPayload.choices)
    ? clientPayload.choices
    : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const msg = first?.message as Record<string, unknown> | undefined;
  return String(msg?.content ?? '').slice(0, 300);
}

export function createPlaygroundRoutes(deps: PlaygroundRouteDeps): Hono {
  const router = new Hono();

  const resolvePlaygroundEntries = (
    sessionUser?: { id?: string; walletMemberId?: string | null },
  ) => {
    const ownerUserId =
      sessionUser?.id?.trim() || deps.repo.getBootstrapAdminUserId();
    const walletMemberId =
      sessionUser?.walletMemberId ??
      deps.repo.getUserWalletMemberId(ownerUserId);
    const allChannels = deps.repo.listChannels();
    const portalRepo = getMerchantPortalRepository(deps.db, deps.merchantPortal);
    const { caller, resaleResolver } = buildChannelAccessContext({
      repo: deps.repo,
      portalRepo,
      allChannels,
      ownerUserId,
      walletMemberId,
    });
    return resolveEligibleChannelEntries({
      allChannels,
      caller,
      resaleResolver,
    });
  };

  router.get('/models', (c) => {
    const settings = deps.db.getSystemSettings();
    const sessionUser = c.get('user' as never) as
      | { id?: string; walletMemberId?: string | null }
      | undefined;
    const resolved = resolvePlaygroundEntries(sessionUser);
    return c.json({
      models: resolved.visibilityOrCascadeFilteredAll
        ? []
        : collectExposedModelsFromEntries(settings, resolved.eligibleEntries),
    });
  });

  router.post('/run', async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = runSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const startTime = Date.now();
    const { model: requestModel, protocol: clientProtocol, prompt, sessionId } =
      parsed.data;
    const settings = deps.db.getSystemSettings();
    const sessionUser = c.get('user' as never) as
      | { id?: string; walletMemberId?: string | null }
      | undefined;
    const resolved = resolvePlaygroundEntries(sessionUser);
    const eligibleEntries = resolved.eligibleEntries;

    if (
      resolved.visibilityOrCascadeFilteredAll ||
      !isModelAllowedForEntries(requestModel, settings, eligibleEntries)
    ) {
      return c.json({
        ok: false,
        statusCode: 400,
        error: `模型 "${requestModel}" 未在网关中启用或配置匹配渠道`,
        attemptTrace: [],
      });
    }

    const clientBody = buildClientBody(clientProtocol, requestModel, prompt);
    const headersForFp = new Headers();
    if (sessionId?.trim()) {
      headersForFp.set('x-flash-session', sessionId.trim());
    }
    const stickyScope = resolveModelStickyScopeForEntries(
      requestModel,
      settings,
      eligibleEntries,
    );
    const fingerprint = extractSessionFingerprint({
      apiKeyId: 'playground',
      protocol: clientProtocol,
      model: stickyScope,
      headers: headersForFp,
      body: clientBody,
    });

    const plan = buildRoutePlan({
      channels: eligibleEntries.map((e) => e.physicalChannel),
      resolvedEntries: eligibleEntries,
      clientProtocol,
      runtime: deps.runtime,
      fingerprint,
      requestModel,
      settings,
      now: startTime,
      usdToCnyRate: settings.relayQuota.usdToCnyRate,
    });

    if (plan.candidates.length === 0) {
      return c.json({
        ok: false,
        statusCode: plan.allContextExceeded
          ? 400
          : plan.allQuotaGuarded ||
              plan.allRpmLimited ||
              plan.allConcurrencyLimited ||
              plan.allPacingLimited
            ? 429
            : 503,
        error:
          plan.modelMatchedChannelCount === 0
            ? `没有匹配模型 "${requestModel}" 的启用渠道`
            : plan.compatibleChannelCount === 0
              ? `匹配模型 "${requestModel}" 的渠道不支持协议 "${clientProtocol}"`
              : plan.allContextExceeded
                ? '提示词长度超过所有可用渠道的最大上下文窗口限制'
                : plan.allPacingLimited
                  ? `所有兼容订阅渠道处于养号节流间隔（约 ${Math.max(1, plan.earliestPacingWaitSec)}s 后可重试）`
                  : plan.allCooling
                    ? `所有可用渠道冷却中（约 ${plan.earliestCooldownRemainingSec}s 后恢复）`
                    : plan.allConcurrencyLimited
                      ? '所有兼容渠道已达最大并发上限，请稍后重试'
                      : '当前无可用上游渠道',
        attemptTrace: [],
      });
    }

    const maxAttempts = Math.min(
      settings.maxFailoverAttempts,
      plan.candidates.length,
    );
    const attemptTrace: AttemptTraceItem[] = [];
    let attempts = 0;

    for (const candidate of plan.candidates) {
      if (attempts >= maxAttempts) break;
      const effectiveMax = deps.runtime.getEffectiveMaxConcurrency(
        candidate.channel,
      );
      const acquired = deps.runtime.tryAcquire(
        candidate.channel.id,
        effectiveMax,
        candidate.channel.rpmLimit,
        Date.now(),
        { allowElasticStickySlot: candidate.allowElasticSlot },
      );
      if (!acquired) continue;

      attempts += 1;
      const attemptStart = Date.now();
      const entryChannel = candidate.entryChannel;
      const physicalChannel = candidate.physicalChannel;
      const channelSnapshot = deps.repo.snapshotChannelBillingChain(
        candidate.chainChannels,
      );
      const resolvedUpstreamModel =
        candidate.resolvedUpstreamModel ||
        resolveChannelUpstreamModel(physicalChannel, requestModel);
      const url = buildUpstreamUrl(
        physicalChannel,
        candidate.upstreamProtocol,
      );
      const headers = buildUpstreamHeaders(
        physicalChannel,
        candidate.upstreamProtocol,
        {
          'x-opencode-session': resolveOpenCodeSessionId(null, fingerprint),
        },
      );
      const upstreamBody = toUpstreamBody(
        clientProtocol,
        candidate.upstreamProtocol,
        clientBody,
        resolvedUpstreamModel,
      );

      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort('Playground timeout (25s)'),
        Math.min(settings.firstByteTimeoutMs, 25_000),
      );

      try {
        const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
          deps.repo,
          physicalChannel,
          deps.config?.allowPrivateUpstreamForMerchants,
        );
        const resp = await upstreamRequest(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(upstreamBody),
          signal: controller.signal,
          allowPrivateNetwork,
          redirectMode: 'manual',
        });
        const latencyMs = Date.now() - attemptStart;
        const text = await readResponseTextLimited(
          resp,
          resp.ok ? 2 * 1024 * 1024 : 65_536,
        ).catch(() => '');

        if (!resp.ok) {
          const errSummary = `HTTP ${resp.status}${text ? `: ${text.slice(0, 160)}` : ''}`;
          attemptTrace.push({
            attempt: attempts,
            channelId: candidate.channel.id,
            channelName: candidate.channel.name,
            upstreamProtocol: candidate.upstreamProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: resp.status,
            latencyMs,
            ok: false,
            error: errSummary,
          });
          if (
            resp.status === 401 ||
            resp.status === 402 ||
            resp.status === 403 ||
            resp.status === 408 ||
            resp.status === 429 ||
            resp.status >= 500
          ) {
            deps.runtime.markFailure(candidate.channel.id, {
              statusCode: resp.status,
              error: errSummary,
              retryAfterMs: parseRetryAfterMs(resp.headers.get('retry-after')),
            });
            continue;
          }
          return c.json({
            ok: false,
            statusCode: resp.status,
            channelName: candidate.channel.name,
            requestModel,
            upstreamModel: resolvedUpstreamModel,
            clientProtocol,
            upstreamProtocol: candidate.upstreamProtocol,
            translated: candidate.translated,
            stickyHit: candidate.stickyHit,
            ttftMs: latencyMs,
            durationMs: Date.now() - startTime,
            attempts,
            attemptTrace,
            replyPreview: '',
            error: errSummary,
          });
        }

        let json: Record<string, unknown>;
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          attemptTrace.push({
            attempt: attempts,
            channelId: candidate.channel.id,
            channelName: candidate.channel.name,
            upstreamProtocol: candidate.upstreamProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 502,
            latencyMs,
            ok: false,
            error: '上游返回非 JSON 内容',
          });
          continue;
        }

        attemptTrace.push({
          attempt: attempts,
          channelId: candidate.channel.id,
          channelName: candidate.channel.name,
          upstreamProtocol: candidate.upstreamProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 200,
          latencyMs,
          ok: true,
          error: '',
        });

        deps.runtime.markSuccess(candidate.channel.id);
        if (!candidate.preserveExistingSticky) {
          deps.runtime.setStickyChannel(
            fingerprint,
            candidate.channel.id,
            settings.stickyTtlSeconds,
          );
        }

        const usage =
          extractUsageFromPayload(candidate.upstreamProtocol, json) ??
          emptyUsage();
        const replyPreview = extractReplyPreview(
          clientProtocol,
          candidate.upstreamProtocol,
          json,
          requestModel,
        );

        deps.repo.insertRequestLog({
          apiKeyId: null,
          channelId: entryChannel.id,
          servedChannelId: physicalChannel.id,
          underlyingMerchantId: physicalChannel.ownerMerchantId,
          channelSnapshot,
          clientProtocol,
          upstreamProtocol: candidate.upstreamProtocol,
          translated: candidate.translated,
          requestModel,
          upstreamModel: resolvedUpstreamModel,
          stream: false,
          statusCode: 200,
          outcome: attempts > 1 ? 'failover_success' : 'success',
          attempts,
          stickyHit: candidate.stickyHit,
          ttftMs: latencyMs,
          durationMs: Date.now() - startTime,
          inputTokens: usage.inputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          outputTokens: usage.outputTokens,
          costCny: 0,
          attemptTrace,
        });

        return c.json({
          ok: true,
          statusCode: 200,
          channelName: entryChannel.name,
          isResale: candidate.isResale,
          requestModel,
          upstreamModel: resolvedUpstreamModel,
          clientProtocol,
          upstreamProtocol: candidate.upstreamProtocol,
          translated: candidate.translated,
          stickyHit: candidate.stickyHit,
          ttftMs: latencyMs,
          durationMs: Date.now() - startTime,
          attempts,
          attemptTrace,
          usage,
          replyPreview,
          error: '',
        });
      } catch (err) {
        const latencyMs = Date.now() - attemptStart;
        const msg =
          typeof controller.signal.reason === 'string'
            ? controller.signal.reason
            : err instanceof Error
              ? err.message
              : '上游请求失败';
        attemptTrace.push({
          attempt: attempts,
          channelId: candidate.channel.id,
          channelName: candidate.channel.name,
          upstreamProtocol: candidate.upstreamProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 504,
          latencyMs,
          ok: false,
          error: msg,
        });
        deps.runtime.markFailure(candidate.channel.id, {
          statusCode: 504,
          error: msg,
        });
      } finally {
        clearTimeout(timer);
        deps.runtime.release(candidate.channel.id);
      }
    }

    const last = attemptTrace[attemptTrace.length - 1];
    return c.json({
      ok: false,
      statusCode: last?.statusCode || 502,
      channelName: last?.channelName || '',
      requestModel,
      clientProtocol,
      attempts,
      durationMs: Date.now() - startTime,
      attemptTrace,
      replyPreview: '',
      error: last?.error || '所有候选渠道试跑失败',
    });
  });

  return router;
}
