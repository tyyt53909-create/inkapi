import type { AlertNotifier } from '../notifier.js';
import { isOrgByokChannelId } from '../orgs/types.js';

export interface UpstreamErrorRedactOptions {
  secrets?: Array<string | null | undefined>;
  urls?: Array<string | null | undefined>;
  isByok?: boolean;
}

export interface RedactableChannelHint {
  id: string;
  apiKey?: string | null;
  apiKeys?: readonly string[] | null;
  baseUrl?: string | null;
}

function collectExactTokens(
  items: Array<string | null | undefined> | undefined,
  minLen: number,
): string[] {
  if (!items || items.length === 0) return [];
  const unique = new Set<string>();
  for (const item of items) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (clean.length >= minLen) {
      unique.add(clean);
    }
  }
  return Array.from(unique).sort((a, b) => b.length - a.length);
}

/**
 * Unconditionally scrubs exact upstream secrets (`[REDACTED_KEY]`) for ALL roles
 * (including `operator`) and scrubs BYOK upstream URLs (`[REDACTED_URL]`) before
 * any error summary, DB log, attempt trace, or downstream HTTP error is built.
 */
export function redactUpstreamErrorPayload(
  raw: string,
  opts?: UpstreamErrorRedactOptions,
): string {
  if (!raw) return raw;
  let out = raw;

  const secretTokens = collectExactTokens(opts?.secrets, 1);
  for (const secret of secretTokens) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED_KEY]');
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 4 && out.includes(encoded)) {
      out = out.split(encoded).join('[REDACTED_KEY]');
    }
  }

  if (opts?.isByok) {
    const urlVariants = new Set<string>();
    for (const rawUrl of opts.urls ?? []) {
      const clean = typeof rawUrl === 'string' ? rawUrl.trim() : '';
      if (!clean) continue;
      urlVariants.add(clean);
      const noSlash = clean.replace(/\/+$/, '');
      if (noSlash) urlVariants.add(noSlash);
      try {
        const parsed = new URL(clean);
        if (parsed.origin && parsed.origin !== 'null') {
          urlVariants.add(parsed.origin);
        }
        if (parsed.host) {
          urlVariants.add(parsed.host);
        }
      } catch {
        // Ignore malformed URL hints
      }
    }
    const expanded: string[] = [];
    for (const v of urlVariants) {
      expanded.push(v);
      if (v.includes('/')) {
        expanded.push(v.replace(/\//g, '\\/'));
      }
    }
    expanded.sort((a, b) => b.length - a.length);
    for (const variant of expanded) {
      if (variant.length >= 4 && out.includes(variant)) {
        out = out.split(variant).join('[REDACTED_URL]');
      }
    }
    out = out.replace(/\bhttps?:\/\/[^\s"'<>)\]}]+/gi, '[REDACTED_URL]');
  }

  return out;
}

export function redactChannelErrorText(
  raw: string,
  channel: RedactableChannelHint,
  extra?: { apiKey?: string | null; url?: string | null },
): string {
  if (!raw) return raw;
  const isByok = isOrgByokChannelId(channel.id);
  const secrets: Array<string | null | undefined> = [
    extra?.apiKey,
    channel.apiKey,
    ...(channel.apiKeys ?? []),
  ];
  const urls: Array<string | null | undefined> = isByok
    ? [extra?.url, channel.baseUrl]
    : [];
  return redactUpstreamErrorPayload(raw, { secrets, urls, isByok });
}

/**
 * Suppresses global platform operational alerts when the failing or active channel
 * is a tenant-owned `byok_*` channel so misconfigured tenant BYOK keys cannot
 * spam platform alert channels.
 */
export function resolvePlatformNotifier(
  notifier: AlertNotifier | undefined,
  channelId: string | null | undefined,
): AlertNotifier | undefined {
  if (!notifier) return undefined;
  return isOrgByokChannelId(channelId) ? undefined : notifier;
}

export function hasNonByokAttempt(
  attemptTrace: readonly { channelId: string }[],
): boolean {
  return attemptTrace.some((item) => !isOrgByokChannelId(item.channelId));
}

export function isByokOnlyCandidateSet(
  entries: readonly { entryChannel: { id: string } }[],
): boolean {
  return (
    entries.length > 0 &&
    entries.every((e) => isOrgByokChannelId(e.entryChannel.id))
  );
}

/**
 * Redacts raw upstream Fake-200 error JSON (HTTP 200 with `{"error": ...}`) for ALL
 * roles including `operator`, then re-parses the redacted JSON (or falls back to a
 * safe redacted error envelope if redaction altered escaping).
 */
export function redactFake200ErrorPayload(
  rawText: string,
  channel: RedactableChannelHint,
  extra?: { apiKey?: string | null; url?: string | null },
): Record<string, unknown> {
  const redactedText = redactChannelErrorText(rawText, channel, extra);
  try {
    const parsed = JSON.parse(redactedText) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to a safe redacted error object
  }
  return {
    error: {
      type: 'upstream_error',
      message:
        redactedText.slice(0, 500) || 'Upstream returned an error payload.',
    },
  };
}

const SSE_ERROR_DEC = new TextDecoder();
const SSE_ERROR_ENC = new TextEncoder();

export function hasAsciiErrorToken(bytes: Uint8Array): boolean {
  // Fast case-insensitive ASCII scan for "error" without allocating strings
  const len = bytes.byteLength;
  for (let i = 0; i <= len - 5; i += 1) {
    const b0 = bytes[i]! | 0x20;
    if (b0 !== 0x65) continue; // 'e'
    if (
      (bytes[i + 1]! | 0x20) === 0x72 && // 'r'
      (bytes[i + 2]! | 0x20) === 0x72 && // 'r'
      (bytes[i + 3]! | 0x20) === 0x6f && // 'o'
      (bytes[i + 4]! | 0x20) === 0x72 // 'r'
    ) {
      return true;
    }
  }
  return false;
}

export function redactByokSseTextIfError(
  text: string,
  channel: RedactableChannelHint,
  extra?: { apiKey?: string | null; url?: string | null },
  forceRedact = false,
): string {
  if (!text || !isOrgByokChannelId(channel.id)) return text;
  if (!forceRedact && !/error/i.test(text)) return text;
  return redactChannelErrorText(text, channel, extra);
}

export function redactByokSseChunkIfError(
  chunk: Uint8Array,
  channel: RedactableChannelHint,
  extra?: { apiKey?: string | null; url?: string | null },
  forceRedact = false,
): Uint8Array {
  if (chunk.byteLength === 0 || !isOrgByokChannelId(channel.id)) return chunk;
  if (!forceRedact && !hasAsciiErrorToken(chunk)) return chunk;
  const decoded = SSE_ERROR_DEC.decode(chunk);
  const redacted = redactChannelErrorText(decoded, channel, extra);
  return redacted === decoded ? chunk : SSE_ERROR_ENC.encode(redacted);
}
