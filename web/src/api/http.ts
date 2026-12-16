export function buildMerchantUrl(
  path: string,
  merchantId?: string,
  extraParams?: Record<string, string | number | undefined>,
): string {
  const qs = new URLSearchParams();
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      if (v !== undefined && v !== '') {
        qs.set(k, String(v));
      }
    }
  }
  if (merchantId && merchantId.trim()) {
    qs.set('merchantId', merchantId.trim());
  }
  const query = qs.toString();
  return query ? `${path}?${query}` : path;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
  }
}

export function formatApiError(
  err: unknown,
  fallback: string,
  notFoundHint?: string,
): string {
  if (err instanceof ApiError) {
    if (err.status === 404 && notFoundHint) {
      return notFoundHint;
    }
    return err.message || fallback;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}

export async function requestJson<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });

  const data = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!res.ok) {
    const nestedErr =
      data?.error && typeof data.error === 'object'
        ? (data.error as Record<string, unknown>).message
        : undefined;
    const msg =
      (typeof nestedErr === 'string' && nestedErr) ||
      (typeof data?.message === 'string' && data.message) ||
      `请求失败 (${res.status})`;
    const code = data?.error && typeof data.error === 'object'
      ? (data.error as Record<string, unknown>).code
      : undefined;
    throw new ApiError(msg, res.status, typeof code === 'string' ? code : undefined);
  }
  return data as T;
}
