import {
  Activity,
  Globe,
  KeyRound,
  LayoutDashboard,
  Monitor,
  Moon,
  Plus,
  Radio,
  ScrollText,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  Store,
  Sun,
  Users,
} from 'lucide-react';
import type { Locale, TranslateFn } from '../i18n';
import type { OperatorNavTab } from '../utils/router';
import type { ResolvedTheme, ThemePreference } from '../utils/theme';
import type { CommandPaletteItem } from './CommandPalette';

export interface OperatorCommandContext {
  isDark: boolean;
  isEn?: boolean;
  t?: TranslateFn;
  onToggleLocale?: () => Locale;
  merchantSelfService: boolean;
  onSelectTab: (tab: OperatorNavTab) => void;
  onOpenNewChannel: () => void;
  onOpenPlayground: () => void;
  onOpenSettings: () => void;
  onOpenUserPortal: () => void;
  onOpenMerchantPortal: () => void;
  onOpenStatusPage: () => void;
  onOpenQuotaPage: () => void;
  onToggleTheme: () => ResolvedTheme;
  onSetThemePref: (pref: ThemePreference) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function buildOperatorCommandItems(
  ctx: OperatorCommandContext,
): CommandPaletteItem[] {
  const isEn = Boolean(ctx.isEn);
  const t = ctx.t;
  const pageGroup = t ? t('admin.commandPalette.groupPages') : isEn ? 'Pages' : '页面导航';
  const actionGroup = t ? t('admin.commandPalette.groupActions') : isEn ? 'Quick Actions' : '快捷操作';
  const publicGroup = isEn ? 'Public Pages' : '公开页面';
  const themeGroup = isEn ? 'Appearance' : '外观主题';

  const items: CommandPaletteItem[] = [
    {
      id: 'nav-overview',
      label: t ? t('admin.commandPalette.openOverview') : '前往总览',
      description: isEn ? '/app/overview · Metrics & trends' : '/app/overview · 核心指标与趋势',
      group: pageGroup,
      keywords: ['overview', 'dashboard', '首页', '总览'],
      icon: <Activity size={14} strokeWidth={1.75} />,
      onSelect: () => ctx.onSelectTab('overview'),
    },
    {
      id: 'nav-channels',
      label: t ? t('admin.commandPalette.openChannels') : '前往渠道池',
      description: isEn ? '/app/channels · Upstream channels & health' : '/app/channels · 管理上游渠道与探活',
      group: pageGroup,
      keywords: ['channels', 'upstream', '渠道'],
      icon: <Server size={14} strokeWidth={1.75} />,
      onSelect: () => ctx.onSelectTab('channels'),
    },
    {
      id: 'nav-keys',
      label: t ? t('admin.commandPalette.openKeys') : '前往子 Key 与接入',
      description: isEn ? '/app/keys · Issue & manage API keys' : '/app/keys · 签发与管理子 Key',
      group: pageGroup,
      keywords: ['keys', 'apikey', 'token', '密钥'],
      icon: <KeyRound size={14} strokeWidth={1.75} />,
      onSelect: () => ctx.onSelectTab('keys'),
    },
    {
      id: 'nav-logs',
      label: t ? t('admin.commandPalette.openLogs') : '前往请求日志',
      description: isEn ? '/app/logs · Search & inspect traces' : '/app/logs · 检索与排错追踪',
      group: pageGroup,
      keywords: ['logs', 'trace', '日志'],
      icon: <ScrollText size={14} strokeWidth={1.75} />,
      onSelect: () => ctx.onSelectTab('logs'),
    },
    {
      id: 'nav-verification',
      label: t ? t('admin.commandPalette.openVerification') : '前往验货与信誉',
      description: isEn ? '/app/verification · ModelDial & disputes' : '/app/verification · 模型指纹与验真',
      group: pageGroup,
      keywords: ['verification', 'detector', '验货', '防掺水'],
      icon: <ShieldCheck size={14} strokeWidth={1.75} />,
      onSelect: () => ctx.onSelectTab('verification'),
    },
    {
      id: 'nav-accounts',
      label: t ? t('admin.commandPalette.openAccounts') : '前往账号与商家',
      description: isEn ? '/app/accounts · Users, merchants & payments' : '/app/accounts · 用户、商家与兑换码',
      group: pageGroup,
      keywords: ['accounts', 'users', 'merchants', '账号', '商家'],
      icon: <Users size={14} strokeWidth={1.75} />,
      onSelect: () => ctx.onSelectTab('accounts'),
    },
    {
      id: 'act-new-channel',
      label: t ? t('admin.commandPalette.newChannel') : '新建上游渠道',
      description: isEn ? 'Open channel drawer to add an upstream node' : '打开渠道配置抽屉新增上游节点',
      group: actionGroup,
      keywords: ['add', 'create', 'channel', '新建渠道'],
      icon: <Plus size={14} strokeWidth={1.8} />,
      onSelect: ctx.onOpenNewChannel,
    },
    {
      id: 'act-playground',
      label: t ? t('admin.commandPalette.openPlayground') : '打开在线试玩台',
      description: isEn ? 'Send test prompts to exposed models' : '快速向当前暴露模型发起对话测试',
      group: actionGroup,
      keywords: ['playground', 'chat', 'test', '试玩'],
      icon: <Sparkles size={14} strokeWidth={1.75} />,
      onSelect: ctx.onOpenPlayground,
    },
    {
      id: 'act-settings',
      label: t ? t('admin.commandPalette.openSettings') : '打开网关设置',
      description: isEn ? 'Routing, redaction, pricing, alerts & keys' : '路由策略、脱敏、定价、告警与管理 Key',
      group: actionGroup,
      keywords: ['settings', 'config', '设置'],
      icon: <Settings size={14} strokeWidth={1.75} />,
      onSelect: ctx.onOpenSettings,
    },
    {
      id: 'act-user-portal',
      label: isEn ? 'Switch to Personal Workspace' : '切换至个人工作台',
      description: isEn ? '/app/user/overview · Buyer preview' : '/app/user/overview · 买家视角预览',
      group: actionGroup,
      keywords: ['user', 'buyer', 'workspace', '个人工作台'],
      icon: <LayoutDashboard size={14} strokeWidth={1.75} />,
      onSelect: ctx.onOpenUserPortal,
    },
  ];

  if (ctx.merchantSelfService) {
    items.push({
      id: 'act-merchant-portal',
      label: isEn ? 'Switch to Merchant Portal' : '切换至商家工作台',
      description: isEn ? '/app/merchant/overview · Merchant operations' : '/app/merchant/overview · 商家经营视角',
      group: actionGroup,
      keywords: ['merchant', 'store', '商家'],
      icon: <Store size={14} strokeWidth={1.75} />,
      onSelect: ctx.onOpenMerchantPortal,
    });
  }

  items.push(
    {
      id: 'act-status-page',
      label: isEn ? 'Open Live Service Status' : '打开公开服务状态页',
      description: isEn ? '/status · Public telemetry & ModelDial' : '/status · 免登录实时探活看板',
      group: publicGroup,
      keywords: ['status', 'health', '状态页'],
      icon: <Radio size={14} strokeWidth={1.75} />,
      onSelect: ctx.onOpenStatusPage,
    },
    {
      id: 'act-quota-page',
      label: isEn ? 'Open Passwordless Quota Check' : '打开额度自助查询页',
      description: isEn ? '/quota · Inspect balance by API key' : '/quota · 凭子 Key 查询剩余余额',
      group: publicGroup,
      keywords: ['quota', 'balance', '余额查询'],
      icon: <KeyRound size={14} strokeWidth={1.75} />,
      onSelect: ctx.onOpenQuotaPage,
    },
    ...(ctx.onToggleLocale
      ? [
          {
            id: 'lang-toggle',
            label: t ? t('admin.commandPalette.toggleLanguage') : '切换界面语言（中 / EN）',
            description: isEn ? 'Switch interface to 简体中文' : 'Switch interface to English',
            group: themeGroup,
            keywords: ['language', 'lang', 'en', 'zh', '语言', '英文', '中文'],
            icon: <Globe size={14} strokeWidth={1.75} />,
            onSelect: () => {
              const next = ctx.onToggleLocale?.();
              ctx.onToast(
                next === 'en' ? 'Switched to English' : '已切换为简体中文',
                'info',
              );
            },
          } satisfies CommandPaletteItem,
        ]
      : []),
    {
      id: 'theme-toggle',
      label: t
        ? ctx.isDark
          ? t('nav.actions.themeToLight')
          : t('nav.actions.themeToDark')
        : ctx.isDark
          ? '切换至暖纸浅色主题'
          : '切换至墨夜暖烛暗色主题',
      description: isEn
        ? 'Toggle between Warm Paper Studio and Ink Night Candlelight'
        : '在暖纸书阁浅色与墨夜暖烛暗色之间切换',
      group: themeGroup,
      keywords: ['theme', 'dark', 'light', '暗夜', '浅色', '主题'],
      icon: ctx.isDark ? (
        <Sun size={14} strokeWidth={1.75} />
      ) : (
        <Moon size={14} strokeWidth={1.75} />
      ),
      onSelect: () => {
        const next = ctx.onToggleTheme();
        ctx.onToast(
          isEn
            ? next === 'dark'
              ? 'Switched to Ink Night Candlelight'
              : 'Switched to Warm Paper Studio'
            : next === 'dark'
              ? '已切换至墨夜暖烛暗色模式'
              : '已切换至暖纸浅色模式',
          'info',
        );
      },
    },
    {
      id: 'theme-system',
      label: t ? t('nav.actions.themeSystem') : '主题跟随系统外观',
      description: isEn
        ? 'Sync light/dark theme with OS preference'
        : '自动同步操作系统浅色 / 暗色设置',
      group: themeGroup,
      keywords: ['system', 'auto', '跟随系统'],
      icon: <Monitor size={14} strokeWidth={1.75} />,
      onSelect: () => {
        ctx.onSetThemePref('system');
        ctx.onToast(
          isEn ? 'Theme set to follow system' : '主题已设为跟随系统',
          'info',
        );
      },
    },
  );

  return items;
}
