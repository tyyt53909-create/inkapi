import type {
  ApiKeyView,
  ChannelSourceType,
  QuotaAdjustmentAction,
  QuotaAdjustmentRecord,
} from '../../api';
import { formatCny, formatTokens } from '../../utils/format';

export type PageSubTab = 'keys' | 'members' | 'guide';

export type SourcePreset = 'all' | 'no_sub' | 'official_only' | 'custom';

export const DAILY_LIMIT_PRESETS: Array<{ label: string; value: string }> = [
  { label: '500K', value: '500000' },
  { label: '2M', value: '2000000' },
  { label: '10M', value: '10000000' },
];

export const EXPIRY_PRESETS: Array<{ label: string; days: number | null }> = [
  { label: '永不过期', days: null },
  { label: '7 天', days: 7 },
  { label: '30 天', days: 30 },
  { label: '90 天', days: 90 },
];

export const ADJUST_QUICK_LIMITS = [10, 50, 100];

export type LedgerFilter = 'all' | 'member' | 'api_key';

export const LEDGER_FILTER_OPTIONS: Array<{
  value: LedgerFilter;
  label: string;
}> = [
  { value: 'all', label: '全部' },
  { value: 'member', label: '成员' },
  { value: 'api_key', label: '子 Key' },
];

export const ADJUSTMENT_ACTION_META: Record<
  QuotaAdjustmentAction,
  { label: string; pillClass: string }
> = {
  adjust: { label: '调额', pillClass: 'pill-neutral' },
  limit_change: { label: '改总额', pillClass: 'pill-accent' },
  reset_used: { label: '清零已用', pillClass: 'pill-warn' },
};

export type AdjustTarget =
  | {
      kind: 'key';
      id: string;
      name: string;
      usedCostCny: number;
      totalCostLimitCny: number | null;
    }
  | {
      kind: 'member';
      id: string;
      name: string;
      usedCostCny: number;
      totalCostLimitCny: number | null;
    };

export function formatSignedCny(val: number): string {
  if (!Number.isFinite(val) || val === 0) return '¥0.00';
  return `${val > 0 ? '+' : '-'}${formatCny(Math.abs(val))}`;
}

export function getAdjustmentDeltaItems(
  rec: QuotaAdjustmentRecord,
): Array<{ text: string; tone: 'pos' | 'neg' | '' }> {
  const items: Array<{ text: string; tone: 'pos' | 'neg' | '' }> = [];
  if (rec.deltaTotalLimitCny !== null) {
    items.push({
      text: `总额 ${formatSignedCny(rec.deltaTotalLimitCny)}`,
      tone:
        rec.deltaTotalLimitCny > 0
          ? 'pos'
          : rec.deltaTotalLimitCny < 0
            ? 'neg'
            : '',
    });
  }
  if (rec.deltaUsedCostCny !== null) {
    items.push({
      text: `已用 ${formatSignedCny(rec.deltaUsedCostCny)}`,
      tone:
        rec.deltaUsedCostCny < 0
          ? 'pos'
          : rec.deltaUsedCostCny > 0
            ? 'neg'
            : '',
    });
  }
  return items;
}

export function formatAdjustmentTransition(rec: QuotaAdjustmentRecord): string {
  const parts: string[] = [];
  if (
    rec.deltaTotalLimitCny !== null ||
    rec.beforeTotalLimitCny !== rec.afterTotalLimitCny
  ) {
    const beforeLabel =
      rec.beforeTotalLimitCny !== null
        ? formatCny(rec.beforeTotalLimitCny)
        : '未设';
    const afterLabel =
      rec.afterTotalLimitCny !== null
        ? formatCny(rec.afterTotalLimitCny)
        : '未设';
    parts.push(`总额 ${beforeLabel} → ${afterLabel}`);
  }
  if (
    rec.deltaUsedCostCny !== null ||
    rec.beforeUsedCostCny !== rec.afterUsedCostCny
  ) {
    parts.push(
      `已用 ${formatCny(rec.beforeUsedCostCny)} → ${formatCny(rec.afterUsedCostCny)}`,
    );
  }
  return parts.join(' · ');
}

export function parseCommaList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

export function toggleChipInText(
  current: string,
  item: string,
  setter: (next: string) => void,
): void {
  const list = parseCommaList(current);
  const exists = list.includes(item);
  const next = exists ? list.filter((x) => x !== item) : [...list, item];
  setter(next.join(', '));
}

export function toDatetimeLocalValue(ms: number | null): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromDatetimeLocalValue(str: string): number | null {
  const trimmed = str.trim();
  if (!trimmed) return null;
  const ts = new Date(trimmed).getTime();
  return Number.isFinite(ts) && ts > 0 ? Math.round(ts) : null;
}

export function toPresetFromSources(types?: ChannelSourceType[]): SourcePreset {
  if (!types || types.length === 0 || types.length >= 3) return 'all';
  if (types.length === 1 && types[0] === 'official_payg') {
    return 'official_only';
  }
  if (
    types.length === 2 &&
    types.includes('official_payg') &&
    types.includes('self_hosted')
  ) {
    return 'no_sub';
  }
  return 'custom';
}

export function toSourcesFromPreset(
  preset: SourcePreset,
  fallbackCustom?: ChannelSourceType[],
): ChannelSourceType[] {
  if (preset === 'official_only') return ['official_payg'];
  if (preset === 'no_sub') return ['official_payg', 'self_hosted'];
  if (preset === 'custom') return fallbackCustom ? [...fallbackCustom] : [];
  return [];
}

export function formatKeyGuardrails(
  k: ApiKeyView,
  globalKeyDailyCostCny: number | null,
): string {
  const parts: string[] = [];
  if (k.dailyTokenSoftLimit) {
    parts.push(
      `日 ${formatTokens(k.dailyTokenSoftLimit)}${k.enforceDailyTokenLimit ? ' 硬限' : ''}`,
    );
  }
  const effectiveCostLimit =
    k.dailyCostSoftLimitCny ??
    (globalKeyDailyCostCny && globalKeyDailyCostCny > 0
      ? globalKeyDailyCostCny
      : null);
  if (k.dailyCostSoftLimitCny) {
    parts.push(
      `日预算 ¥${k.dailyCostSoftLimitCny}${k.enforceDailyCostLimit ? ' 硬限' : ''}`,
    );
  } else if (effectiveCostLimit) {
    parts.push(
      `全局日预算 ¥${effectiveCostLimit}${k.enforceDailyCostLimit ? ' 硬限' : ''}`,
    );
  }
  if (k.allowedModels && k.allowedModels.length > 0) {
    parts.push(
      k.allowedModels.length === 1
        ? `仅 ${k.allowedModels[0]}`
        : `限 ${k.allowedModels.length} 模型`,
    );
  }
  return parts.length > 0 ? parts.join(' · ') : '';
}
