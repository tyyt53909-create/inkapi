import type {
  ChannelVisibility,
  ComplaintReasonCode,
  ComplaintStatus,
  ProbeVerdict,
} from '../../api';

export type MerchantTab = 'overview' | 'channels' | 'resale' | 'quality';
export type OverviewRangeDays = '7' | '30';
export type BreakdownView = 'channel' | 'model';
export type ChannelKindFilter = 'all' | 'direct' | 'resale';
export type QualitySubTab = 'probes' | 'complaints';

export const MERCHANT_TABS: Array<{ value: MerchantTab; label: string }> = [
  { value: 'overview', label: '收益与总览' },
  { value: 'channels', label: '我的渠道' },
  { value: 'resale', label: '转卖市场' },
  { value: 'quality', label: '信誉与客诉' },
];

export const VISIBILITY_LABELS: Record<ChannelVisibility, string> = {
  public: '公开',
  team: '团队白名单',
  invite: '凭邀请码',
  private: '私有',
};

export const RESALE_VISIBILITY_OPTIONS: Array<{
  value: ChannelVisibility;
  label: string;
}> = [
  { value: 'public', label: '公开' },
  { value: 'invite', label: '凭邀请' },
  { value: 'team', label: '团队' },
  { value: 'private', label: '私有' },
];

export const MARKUP_PRESETS = ['1.05', '1.15', '1.25', '1.50'] as const;

export const VERDICT_META: Record<
  ProbeVerdict,
  { label: string; cls: string }
> = {
  pass: { label: '通过', cls: 'pill-success' },
  borderline: { label: '边界观察', cls: 'pill-warn' },
  fail: { label: '未通过', cls: 'pill-danger' },
  network_error: { label: '网络异常', cls: 'pill-neutral' },
};

export const COMPLAINT_STATUS_META: Record<
  ComplaintStatus,
  { label: string; cls: string }
> = {
  open: { label: '待仲裁', cls: 'pill-warn' },
  rejected: { label: '已驳回', cls: 'pill-neutral' },
  upheld_refund_1x: { label: '仅退款 1x', cls: 'pill-accent' },
  upheld_fraud_4x: { label: '退一赔三', cls: 'pill-danger' },
};

export const REASON_LABELS: Record<ComplaintReasonCode, string> = {
  suspected_fake_model: '疑似偷换/降智',
  garbled_or_truncated: '乱码/截断',
  tool_call_broken: '工具调用异常',
  billing_dispute: '计费字数异常',
};

export function parseModelList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}
