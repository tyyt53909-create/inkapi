import type { AppConfig } from '../../config.js';
import type { MerchantPortalRepository } from '../../db/merchant-portal-repo.js';
import type {
  AttemptTraceItem,
  ChannelBillingSnapshot,
  FlashRepository,
  RequestOutcome,
} from '../../db/repositories.js';
import type { FlashDatabase } from '../../db/sqlite.js';
import type { NormalizedUsage } from '../../protocols/translator.js';
import type { MysteryShopperEngine } from '../mystery-shopper.js';
import type { ModerationPipeline } from '../moderation.js';
import type { MediaGatewayRuntime } from '../media/runtime.js';
import type { TraceSpan } from '../trace.js';
import { formatSafeHeaderModelValue } from '../model-aliases.js';
import type { AlertNotifier } from '../notifier.js';
import type { ChannelProtocol } from '../presets.js';
import type { RuntimeState } from '../runtime-state.js';
import type { UsageAuditStatus } from '../usage-auditor.js';
import type { UsagePoller } from '../usage-poller.js';
import type { MagpiePluginManager } from '../magpie-plugins/index.js';
import {
  persistRequestLogWithRetryAndDeadLetter,
  type SafeInsertLogOptions,
} from './dead-letter-logs.js';
import {
  resolveFlashErrorGuide,
  type FlashErrorGuide,
} from './error-guide.js';
import {
  redactUpstreamErrorPayload,
  type UpstreamErrorRedactOptions,
} from './upstream-error-redact.js';

export interface ProxyDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
  merchantPortal?: MerchantPortalRepository;
  usagePoller?: UsagePoller;
  notifier?: AlertNotifier;
  mysteryShopper?: MysteryShopperEngine;
  moderation?: ModerationPipeline;
  magpiePlugins?: MagpiePluginManager;
  mediaRuntime?: MediaGatewayRuntime;
}

export interface ProxyLogEntry {
  channelId?: string | null;
  servedChannelId?: string | null;
  underlyingMerchantId?: string | null;
  channelSnapshot?: ChannelBillingSnapshot | null;
  upstreamProtocol?: string;
  translated?: boolean;
  upstreamModel?: string;
  statusCode: number;
  outcome: RequestOutcome;
  attempts: number;
  stickyHit?: boolean;
  ttftMs?: number | null;
  usage?: NormalizedUsage;
  requestUnits?: number;
  platformInputTokens?: number;
  platformOutputTokens?: number;
  usageAuditStatus?: UsageAuditStatus;
  errorSummary?: string;
  attemptTrace?: AttemptTraceItem[];
  // OTel trace (v0.18 M3): merged by recordLog into attempt_trace_json[0]
  // as { trace_id, spans }. No new request_logs column.
  traceId?: string;
  spans?: TraceSpan[];
}

export interface FormatProtocolErrorOptions {
  path?: string;
  guide?: FlashErrorGuide | null;
}

export function formatProtocolError(
  protocol: ChannelProtocol,
  status: number,
  type: string,
  message: string,
  extraHeaders?: Record<string, string>,
  options?: FormatProtocolErrorOptions,
): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    ...(extraHeaders ?? {}),
  };
  const flashGuide =
    options?.guide !== undefined
      ? options.guide
      : resolveFlashErrorGuide({
          status,
          errorType: type,
          message,
          path: options?.path,
          protocol,
        });
  if (protocol === 'anthropic') {
    return new Response(
      JSON.stringify({
        type: 'error',
        error: {
          type,
          message,
          ...(flashGuide ? { flash_guide: flashGuide } : {}),
        },
      }),
      {
        status,
        headers,
      },
    );
  }
  if (protocol === 'gemini') {
    const rpcStatus =
      status === 401
        ? 'UNAUTHENTICATED'
        : status === 403
          ? 'PERMISSION_DENIED'
          : status === 404
            ? 'NOT_FOUND'
            : status === 429
              ? 'RESOURCE_EXHAUSTED'
              : status >= 400 && status < 500
                ? 'INVALID_ARGUMENT'
                : 'INTERNAL';
    return new Response(
      JSON.stringify({
        error: {
          code: status,
          message,
          status: rpcStatus,
          details: [{ reason: type }],
          ...(flashGuide ? { flash_guide: flashGuide } : {}),
        },
      }),
      {
        status,
        headers,
      },
    );
  }
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code: type,
        ...(flashGuide ? { flash_guide: flashGuide } : {}),
      },
    }),
    {
      status,
      headers,
    },
  );
}

export function formatSseProtocolError(
  protocol: ChannelProtocol,
  message: string,
): string {
  if (protocol === 'gemini') {
    const payload = {
      error: {
        code: 500,
        message,
        status: 'INTERNAL',
      },
    };
    return `data: ${JSON.stringify(payload)}\n\n`;
  }
  if (protocol === 'anthropic' || protocol === 'openai-responses') {
    const payload = {
      type: 'error',
      error: {
        type: 'stream_interrupted',
        message,
      },
    };
    return `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
  }
  const payload = {
    error: {
      message,
      type: 'stream_interrupted',
      code: 'stream_interrupted',
    },
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

import { emptyUsage } from '../../protocols/translator.js';
import {
  endSpan,
  recordSpanDuration,
  serializeSpans,
} from '../trace.js';

export interface ProxyRecordLogInit {
  repo: FlashRepository;
  dataDir: string;
  requestId: string;
  apiKeyId: string;
  orgId?: string | null;
  orgProjectId?: string | null;
  ownerUserId?: string | null;
  walletMemberId?: string | null;
  priceMultiplier?: number | null;
  clientProtocol: ChannelProtocol;
  requestModel: string;
  isStream: boolean;
  startTime: number;
  requestUnits: number;
  fallbackInputTokens: number;
  traceId: string;
  spans: TraceSpan[];
  authSpan: TraceSpan;
}

/**
 * Top-level factory for per-request `recordLog` closures so long-lived SSE
 * streams never retain the parent `authenticateAndPrepareProxyRequest` stack
 * frame (`c`, request JSON body, channel arrays, etc.) in V8 old space.
 */
export function createProxyRecordLogHandle(init: ProxyRecordLogInit): {
  recordLog: (entry: ProxyLogEntry) => void;
  setTpmReconciler: (fn: (actualTotalTokens: number) => void) => void;
  closeAuthSpan: () => void;
} {
  let authSpanClosed = false;
  let onSettleTpmTokens: ((actualTotalTokens: number) => void) | null = null;

  const closeAuthSpan = () => {
    if (!authSpanClosed) {
      authSpanClosed = true;
      endSpan(init.authSpan);
    }
  };

  const setTpmReconciler = (fn: (actualTotalTokens: number) => void) => {
    onSettleTpmTokens = fn;
  };

  const recordLog = (entry: ProxyLogEntry) => {
    closeAuthSpan();
    const usage = entry.usage ?? emptyUsage();
    onSettleTpmTokens?.(
      Math.max(0, usage.inputTokens) + Math.max(0, usage.outputTokens),
    );
    const finishedSpans = serializeSpans(entry.spans ?? init.spans);
    for (const span of finishedSpans) {
      recordSpanDuration(span.name, span.endMs - span.startMs);
    }
    const traceEnvelope = {
      trace_id: entry.traceId ?? init.traceId,
      spans: finishedSpans,
    };
    safeInsertRequestLog(
      init.repo,
      {
        id: init.requestId,
        apiKeyId: init.apiKeyId,
        orgId: init.orgId ?? null,
        orgProjectId: init.orgProjectId ?? null,
        ownerUserId: init.ownerUserId ?? null,
        walletMemberId: init.walletMemberId ?? null,
        priceMultiplier: init.priceMultiplier ?? null,
        channelId: entry.channelId ?? null,
        servedChannelId: entry.servedChannelId ?? null,
        underlyingMerchantId: entry.underlyingMerchantId ?? null,
        channelSnapshot: entry.channelSnapshot ?? null,
        clientProtocol: init.clientProtocol,
        upstreamProtocol: entry.upstreamProtocol ?? '',
        translated: entry.translated ?? false,
        requestModel: init.requestModel,
        upstreamModel: entry.upstreamModel ?? '',
        stream: init.isStream,
        statusCode: entry.statusCode,
        outcome: entry.outcome,
        attempts: entry.attempts,
        stickyHit: entry.stickyHit ?? false,
        ttftMs: entry.ttftMs ?? null,
        durationMs: Date.now() - init.startTime,
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        outputTokens: usage.outputTokens,
        requestUnits: entry.requestUnits ?? init.requestUnits,
        platformInputTokens:
          entry.platformInputTokens ?? init.fallbackInputTokens,
        platformOutputTokens: entry.platformOutputTokens ?? 0,
        usageAuditStatus: entry.usageAuditStatus ?? 'verified_ok',
        errorSummary: entry.errorSummary ?? '',
        attemptTrace: [
          traceEnvelope as unknown as AttemptTraceItem,
          ...(entry.attemptTrace ?? []),
        ],
      },
      { dataDir: init.dataDir },
    );
  };

  return { recordLog, setTpmReconciler, closeAuthSpan };
}

export function extractClientApiKey(headers: Headers): string {
  const auth = headers.get('authorization');
  if (auth && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const xApiKey = headers.get('x-api-key');
  if (xApiKey) return xApiKey.trim();
  return '';
}

export function isRetryableStatus(status: number): boolean {
  return (
    (status >= 300 && status < 400) ||
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 408 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}

export function describeErrorReason(
  err: unknown,
  abortReason: unknown,
  fallback: string,
): string {
  const candidate = abortReason ?? err;
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim();
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  if (candidate instanceof Error && candidate.message.trim()) {
    return candidate.message.trim();
  }
  return fallback;
}

const SHARED_BODY_DECODER = new TextDecoder();

export async function readLimitedJsonBody(
  req: Request,
  maxBytes: number,
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; reason: 'too_large' | 'invalid_json' }
> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  }

  let rawText: string;
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'too_large' };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
    if (chunks.length === 0) {
      rawText = '';
    } else if (chunks.length === 1) {
      rawText = SHARED_BODY_DECODER.decode(chunks[0]!);
    } else {
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = SHARED_BODY_DECODER.decode(merged);
    }
  } else {
    rawText = await req.text().catch(() => '');
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid_json' };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
}

export function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const SAFE_CLIENT_5XX_MESSAGES: Record<number, string> = {
  502: 'Upstream gateway error. Please retry shortly.',
  504: 'Upstream request timed out. Please retry shortly.',
};

export function sanitizeClientErrorMessage(
  statusCode: number,
  rawMessage: string,
  exposeInternalDetails: boolean,
): string {
  if (exposeInternalDetails) return rawMessage;
  return (
    SAFE_CLIENT_5XX_MESSAGES[statusCode] ??
    (statusCode === 429
      ? 'Upstream rate limit exceeded. Please retry shortly.'
      : 'Upstream service temporarily unavailable. Please retry shortly.')
  );
}

export function summarizeErrorText(
  raw: string,
  status: number,
  redactOpts?: UpstreamErrorRedactOptions,
): string {
  const safeRaw = redactOpts ? redactUpstreamErrorPayload(raw, redactOpts) : raw;
  const trimmed = safeRaw.trim();
  if (!trimmed) return `Upstream HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = parsed.error as Record<string, unknown> | undefined;
    if (errObj && typeof errObj.message === 'string') {
      return `HTTP ${status}: ${errObj.message.slice(0, 240)}`;
    }
    if (typeof parsed.message === 'string') {
      return `HTTP ${status}: ${parsed.message.slice(0, 240)}`;
    }
  } catch {
    // Plain text error
  }
  return `HTTP ${status}: ${trimmed.slice(0, 240)}`;
}

export function safeInsertRequestLog(
  repo: FlashRepository,
  entry: Parameters<FlashRepository['insertRequestLog']>[0],
  opts?: SafeInsertLogOptions,
): void {
  persistRequestLogWithRetryAndDeadLetter(repo, entry, opts);
}

export function buildProxySuccessHeaders(params: {
  isStream: boolean;
  requestId: string;
  sourceType: string;
  aliasedFromModel: string | null;
  routeGroupName: string | null;
  pinnedChannelName: string | null;
  resolvedUpstreamModel: string;
  requestModel: string;
  exposeInternalChannelHeader: boolean;
  isResale: boolean;
  entryChannelName: string;
  cacheInjectedCount: number;
  stickyHit: boolean;
  translated: boolean;
  attempts: number;
  redactedCount: number;
}): Record<string, string> {
  const base: Record<string, string> = params.isStream
    ? {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'transfer-encoding': 'chunked',
        'x-accel-buffering': 'no',
      }
    : {
        'content-type': 'application/json; charset=utf-8',
      };
  return {
    ...base,
    'x-flash-studio-request-id': params.requestId,
    'x-flash-studio-source': params.sourceType,
    ...(params.aliasedFromModel || params.routeGroupName || params.pinnedChannelName
      ? {
          'x-flash-studio-resolved-model': formatSafeHeaderModelValue(
            params.routeGroupName || params.pinnedChannelName
              ? params.resolvedUpstreamModel
              : params.requestModel,
          ),
        }
      : {}),
    ...(params.routeGroupName
      ? {
          'x-flash-studio-route-group': formatSafeHeaderModelValue(
            params.routeGroupName,
          ),
        }
      : {}),
    ...(params.exposeInternalChannelHeader && params.pinnedChannelName
      ? {
          'x-flash-studio-pinned-channel': encodeURIComponent(
            params.pinnedChannelName,
          ),
        }
      : {}),
    ...(params.isResale ? { 'x-flash-studio-resale': 'true' } : {}),
    ...(params.exposeInternalChannelHeader
      ? {
          'x-flash-studio-channel': encodeURIComponent(params.entryChannelName),
          ...(params.cacheInjectedCount > 0
            ? {
                'x-flash-studio-cache-injected': String(
                  params.cacheInjectedCount,
                ),
              }
            : {}),
        }
      : {}),
    'x-flash-studio-sticky': params.stickyHit ? '1' : '0',
    'x-flash-studio-translated': params.translated ? '1' : '0',
    'x-flash-studio-attempts': String(params.attempts),
    ...(params.redactedCount > 0
      ? { 'x-flash-studio-redacted': String(params.redactedCount) }
      : {}),
  };
}
