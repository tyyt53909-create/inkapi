export function clampCacheRate(rate: number | undefined | null): number {
  if (rate === undefined || rate === null || !Number.isFinite(rate)) return 0;
  return Math.max(0, Math.min(1, rate));
}

export function formatCacheRate(
  rate: number | undefined | null,
  inputTokens: number | undefined | null,
): string {
  if (
    inputTokens === undefined ||
    inputTokens === null ||
    inputTokens <= 0
  ) {
    return '—';
  }
  const pct = clampCacheRate(rate) * 100;
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

export function cacheRatePercent(
  rate: number | undefined | null,
): number {
  return Math.round(clampCacheRate(rate) * 1000) / 10;
}
