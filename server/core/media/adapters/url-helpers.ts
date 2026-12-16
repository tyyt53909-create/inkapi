import type { MediaOperation } from '../contracts.js';

function normalizeBase(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function hasVersionSuffix(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    return (
      /\/v\d+(?:alpha\d*|beta\d*)?$/i.test(pathname) ||
      /\/api\/v\d+$/i.test(pathname)
    );
  } catch {
    return /\/v\d+$/i.test(url);
  }
}

/**
 * Returns the canonical trusted instance prefix (origin + normalized pathname
 * without trailing slash) for pinning in-flight async media tasks to the exact
 * upstream origin & base path that accepted them.
 */
export function normalizeTrustedInstance(baseUrl: string): string {
  const clean = normalizeBase(baseUrl);
  try {
    const u = new URL(clean);
    const p = u.pathname.replace(/\/+$/, '');
    return `${u.origin.toLowerCase()}${p}`;
  } catch {
    return clean;
  }
}

/**
 * Joins an upstream channel `baseUrl` (with OR without trailing `/v1`) to a
 * media endpoint path without EVER duplicating `/v1/v1`.
 */
export function buildMediaUpstreamUrl(
  baseUrl: string,
  kind:
    | 'image_generate_sync'
    | 'image_edit_sync'
    | 'image_generate_async'
    | 'image_edit_async'
    | 'image_task_poll'
    | 'image_task_cancel',
  upstreamTaskId?: string,
): string {
  const base = normalizeBase(baseUrl);
  const v1Prefix = hasVersionSuffix(base) ? '' : '/v1';
  switch (kind) {
    case 'image_generate_sync':
      return `${base}${v1Prefix}/images/generations`;
    case 'image_edit_sync':
      return `${base}${v1Prefix}/images/edits`;
    case 'image_generate_async':
      return `${base}${v1Prefix}/images/generations/async`;
    case 'image_edit_async':
      return `${base}${v1Prefix}/images/edits/async`;
    case 'image_task_poll':
      return `${base}${v1Prefix}/images/tasks/${encodeURIComponent(upstreamTaskId ?? '')}`;
    case 'image_task_cancel':
      return `${base}${v1Prefix}/images/tasks/${encodeURIComponent(upstreamTaskId ?? '')}/cancel`;
  }
}

export function resolveMediaUpstreamSubmitKind(
  operation: MediaOperation,
  mode: 'sync' | 'native_async',
):
  | 'image_generate_sync'
  | 'image_edit_sync'
  | 'image_generate_async'
  | 'image_edit_async' {
  if (operation === 'image_edit') {
    return mode === 'native_async' ? 'image_edit_async' : 'image_edit_sync';
  }
  return mode === 'native_async'
    ? 'image_generate_async'
    : 'image_generate_sync';
}
