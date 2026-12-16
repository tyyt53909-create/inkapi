const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const OFF_PEAK_START_MIN = 30; // 00:30 Beijing time
export const OFF_PEAK_END_MIN = 8 * 60 + 30; // 08:30 Beijing time

/**
 * Returns minutes elapsed since 00:00 Beijing time (UTC+8), in [0, 1439].
 */
export function getBeijingMinutesOfDay(timestampMs: number): number {
  const totalMinutes = Math.floor(timestampMs / 60_000) + 8 * 60;
  return ((totalMinutes % 1440) + 1440) % 1440;
}

/**
 * Returns true if timestamp falls within Beijing off-peak discount window (00:30 - 08:30).
 */
export function isBeijingOffPeak(timestampMs: number): boolean {
  const mins = getBeijingMinutesOfDay(timestampMs);
  return mins >= OFF_PEAK_START_MIN && mins < OFF_PEAK_END_MIN;
}

/**
 * Returns the UTC epoch ms corresponding to 00:00:00.000 Beijing time (UTC+8)
 * for the natural Beijing day containing `timestampMs`.
 */
export function getBeijingDayStartMs(timestampMs = Date.now()): number {
  const shifted = timestampMs + BEIJING_OFFSET_MS;
  const dayIndex = Math.floor(shifted / DAY_MS);
  return dayIndex * DAY_MS - BEIJING_OFFSET_MS;
}

/**
 * Returns `YYYY-MM-DD` in Beijing time (UTC+8).
 */
export function getBeijingDateKey(timestampMs = Date.now()): string {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Returns `HH:MM` in Beijing time (UTC+8).
 */
export function getBeijingHHMM(timestampMs = Date.now()): string {
  const mins = getBeijingMinutesOfDay(timestampMs);
  const hh = String(Math.floor(mins / 60)).padStart(2, '0');
  const mm = String(mins % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Formats timestamp as `YYYY-MM-DD HH:MM:SS` in Beijing time (UTC+8) for reports & CSV.
 */
export function formatBeijingDateTime(timestampMs: number): string {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

export function getCurrentPeriodStatus(nowMs = Date.now()): {
  currentPeriod: 'off_peak' | 'peak';
  discountLabel: string;
  windowLabel: string;
  nextSwitchInMinutes: number;
} {
  const mins = getBeijingMinutesOfDay(nowMs);
  const offPeak = mins >= OFF_PEAK_START_MIN && mins < OFF_PEAK_END_MIN;
  if (offPeak) {
    return {
      currentPeriod: 'off_peak',
      discountLabel: '谷时半价窗口 (5折)',
      windowLabel: '北京时间 00:30–08:30',
      nextSwitchInMinutes: OFF_PEAK_END_MIN - mins,
    };
  }
  const minutesUntilOffPeak =
    mins < OFF_PEAK_START_MIN
      ? OFF_PEAK_START_MIN - mins
      : 1440 - mins + OFF_PEAK_START_MIN;
  return {
    currentPeriod: 'peak',
    discountLabel: '标准峰时计费',
    windowLabel: '谷时窗口 00:30–08:30',
    nextSwitchInMinutes: minutesUntilOffPeak,
  };
}
