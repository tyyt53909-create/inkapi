import { randomHex } from '../db/crypto.js';

// OTel-style trace context for Flash Studio v0.18 M3 (read-only chain).
// No new request_logs column: the trace envelope is stored as the first
// element of attempt_trace_json as { trace_id, spans }.

export interface TraceSpan {
  name: string;
  startMs: number;
  endMs: number;
}

export interface TraceEnvelope {
  trace_id: string;
  spans: TraceSpan[];
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const ALL_ZERO_TRACE_ID_RE = /^0{32}$/i;

export function newTraceId(): string {
  return randomHex(16);
}

export function isValidTraceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    TRACE_ID_RE.test(value) &&
    !ALL_ZERO_TRACE_ID_RE.test(value)
  );
}

function parseTraceparent(header: string | null | undefined): string | null {
  if (!header) return null;
  const parts = header.trim().split('-');
  if (parts.length < 4) return null;
  const version = parts[0] ?? '';
  const traceId = parts[1] ?? '';
  if (!/^[0-9a-f]{2}$/i.test(version)) return null;
  if (!isValidTraceId(traceId)) return null;
  return traceId.toLowerCase();
}

// Prefer W3C traceparent, fall back to X-Request-Id when it is a valid
// 32-hex trace id. Returns null when nothing propagatable is present.
export function extractTraceContext(headers: Headers): string | null {
  const fromTraceparent = parseTraceparent(headers.get('traceparent'));
  if (fromTraceparent) return fromTraceparent;
  const requestId = headers.get('x-request-id')?.trim();
  if (requestId && isValidTraceId(requestId)) {
    return requestId.toLowerCase();
  }
  return null;
}

export function resolveTraceId(headers: Headers): string {
  return extractTraceContext(headers) ?? newTraceId();
}

// An open span is represented with endMs === startMs (zero duration);
// endSpan() closes it. finalizeSpans() guarantees endMs >= startMs.
export function startSpan(
  spans: TraceSpan[],
  name: string,
  startMs = Date.now(),
): TraceSpan {
  const span: TraceSpan = { name, startMs, endMs: startMs };
  spans.push(span);
  return span;
}

export function endSpan(span: TraceSpan | undefined, endMs = Date.now()): void {
  if (!span) return;
  span.endMs = Math.max(span.startMs, endMs);
}

export function finalizeSpans(spans: readonly TraceSpan[]): TraceSpan[] {
  return spans.map((span) => ({
    name: span.name,
    startMs: span.startMs,
    endMs: Math.max(span.startMs, span.endMs),
  }));
}

// Serializable snapshot of the span list. Guarantees a trailing `settle`
// span so every persisted envelope covers authenticate/route/attempt*/settle.
export function serializeSpans(
  spans: readonly TraceSpan[],
  now = Date.now(),
): TraceSpan[] {
  const finalized = finalizeSpans(spans).map((span) => ({ ...span }));
  for (const span of finalized) {
    if (span.endMs < span.startMs) span.endMs = span.startMs;
  }
  if (!finalized.some((span) => span.name === 'settle')) {
    finalized.push({ name: 'settle', startMs: now, endMs: now });
  }
  return finalized;
}

export function isTraceEnvelope(value: unknown): value is TraceEnvelope {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return isValidTraceId(rec.trace_id) && Array.isArray(rec.spans);
}

// API-facing attemptTrace consumers expect pure routing hops. The persisted
// envelope lives at attempt_trace_json[0] (DB untouched); strip it here so
// LogsPage / PlaygroundModal / diagnostics never render it as a hop.
export function stripTraceEnvelope<T>(items: readonly T[] | null | undefined): T[] {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => !isTraceEnvelope(item));
}

// ---- In-memory span metrics backing GET /metrics/otel ----

const DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

interface SpanAggregation {
  count: number;
  sum: number;
  buckets: number[];
}

const spanRegistry = new Map<string, SpanAggregation>();

function getAggregation(name: string): SpanAggregation {
  let agg = spanRegistry.get(name);
  if (!agg) {
    agg = { count: 0, sum: 0, buckets: DURATION_BUCKETS_MS.map(() => 0) };
    spanRegistry.set(name, agg);
  }
  return agg;
}

export function recordSpanDuration(name: string, durationMs: number): void {
  if (!name) return;
  const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  const agg = getAggregation(name);
  agg.count += 1;
  agg.sum += duration;
  for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
    if (duration <= DURATION_BUCKETS_MS[i]!) agg.buckets[i]! += 1;
  }
}

export function resetTraceMetrics(): void {
  spanRegistry.clear();
}

function formatPromNumber(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return String(Object.is(val, -0) ? 0 : val);
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

// Prometheus text for GET /metrics/otel. Kept separate from the main
// renderPrometheusMetrics() output so the original text is untouched.
export function renderOtelMetrics(): string {
  const lines: string[] = [];
  lines.push(
    '# HELP flash_studio_trace_spans_total Total finished OTel-style trace spans by span name.',
    '# TYPE flash_studio_trace_spans_total counter',
  );
  const names = [...spanRegistry.keys()].sort();
  for (const name of names) {
    const agg = spanRegistry.get(name)!;
    lines.push(
      `flash_studio_trace_spans_total{span="${escapeLabel(name)}"} ${formatPromNumber(agg.count)}`,
    );
  }
  lines.push(
    '# HELP flash_studio_trace_span_duration_ms Trace span duration in milliseconds.',
    '# TYPE flash_studio_trace_span_duration_ms histogram',
  );
  for (const name of names) {
    const agg = spanRegistry.get(name)!;
    const escaped = escapeLabel(name);
    // `recordSpanDuration` already writes cumulative counts: a span is
    // counted in every bucket whose upper bound it satisfies. Emit the
    // stored values directly — a second `cumulative +=` pass would break
    // Prometheus monotonicity (le=10000 > le=+Inf).
    for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
      lines.push(
        `flash_studio_trace_span_duration_ms_bucket{span="${escaped}",le="${DURATION_BUCKETS_MS[i]}"} ${formatPromNumber(agg.buckets[i]!)}`,
      );
    }
    lines.push(
      `flash_studio_trace_span_duration_ms_bucket{span="${escaped}",le="+Inf"} ${formatPromNumber(agg.count)}`,
      `flash_studio_trace_span_duration_ms_sum{span="${escaped}"} ${formatPromNumber(agg.sum)}`,
      `flash_studio_trace_span_duration_ms_count{span="${escaped}"} ${formatPromNumber(agg.count)}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
