import type { OrgByokStrategy, OrgRole } from '../../api/orgs-api';

export type OrgUiLocale = 'zh-CN' | 'en';

export interface OrgCopyBundle {
  eyebrow: string;
  title: string;
  subtitle: string;
  highlights: Array<{ title: string; description: string }>;
  tabs: {
    overview: string;
    members: string;
    byok: string;
    billing: string;
  };
  roles: Record<OrgRole, { name: string; badge: string; summary: string }>;
  budgetHierarchy: {
    title: string;
    formula: string;
    summary: string;
    resetNote: string;
    layers: Array<{ label: string; purpose: string; behavior: string }>;
  };
  byok: {
    title: string;
    summary: string;
    strategyLabel: string;
    modes: Record<OrgByokStrategy, { label: string; description: string }>;
    privacyGuarantees: string[];
    addButton: string;
    emptyTitle: string;
    emptyDesc: string;
  };
  billing: {
    title: string;
    subtitle: string;
    metrics: {
      orgMonthlyUsed: string;
      orgMonthlyRemaining: string;
      cacheSaved: string;
      bpeIntercepted: string;
      activeMembersCount: string;
      byokRequestShare: string;
    };
    tabs: {
      byMember: string;
      byProject: string;
      byModel: string;
    };
    exportTitle: string;
    exportDesc: string;
    exportCsv: string;
    exportJson: string;
    sanitizationBadge: string;
    emptySpendTitle: string;
    emptySpendDesc: string;
  };
  actions: {
    createOrg: string;
    fundOrg: string;
    inviteMember: string;
    createProject: string;
    issueKey: string;
    edit: string;
    remove: string;
    save: string;
    cancel: string;
    refresh: string;
    copy: string;
    copied: string;
    unlimited: string;
  };
  emptyNoOrg: {
    title: string;
    description: string;
    primaryCta: string;
  };
}

const ZH_COPY: OrgCopyBundle = {
  eyebrow: 'TEAM BUDGET SPACE',
  title: '团队与项目预算空间',
  subtitle:
    '为 3–20 人 AI 工作室与研发小队设计。一个共享账池、三层硬熔断护栏、BYOK 自带密钥混用，以及财务直接能入账的对账单。',
  highlights: [
    {
      title: '每人每月一把尺，绝不互相拖累',
      description:
        '按成员与项目划分月度硬预算，配合子 Key 日限额，单人脚本跑飞绝不会刷穿整支团队钱包。',
    },
    {
      title: 'BYOK 自有密钥 + 平台池混用调度',
      description:
        '团队自己的官方 Key 与站内共享池统一走同一个端点；自有额度耗尽或限流时按策略回退，账目分开清晰结算。',
    },
    {
      title: '月底一键导出财务对账单',
      description:
        '按成员、项目、子 Key 与模型拆解费用与缓存省钱实绩，带 UTF-8 BOM 防乱码 CSV，直接交给财务归档。',
    },
  ],
  tabs: {
    overview: '空间总览与项目',
    members: '成员与团队子 Key',
    byok: 'BYOK 自带密钥',
    billing: '月度账单与导出',
  },
  roles: {
    owner: {
      name: '管理员',
      badge: '全权治理',
      summary:
        '掌管团队资金池、成员增删、月度硬预算分配、BYOK 上游密钥托管与全部财务导出。',
    },
    member: {
      name: '成员',
      badge: '日常开发',
      summary:
        '在分配给自己的月度预算内签发子 Key、接入本地开发工具，并仅查看本人消费。',
    },
    viewer: {
      name: '只读财务',
      badge: '审计对账',
      summary:
        '专为财务、PM 与团队出纳设置。只看汇总报表与导出对账单，不能改预算、不能看密钥、不能发请求。',
    },
  },
  budgetHierarchy: {
    title: '三层串联防呆护栏（Virtual Key ∧ Member ∧ Org）',
    formula: 'Virtual Key ∧ Member ∧ Org',
    summary:
      '每一笔来自团队子 Key 的请求，都必须同时满足「子 Key 限额 ∧ 成员个人月上限 ∧ 团队 Org 月硬预算」三道门禁——遵循木桶最短板原则，任意一层先触顶都会立即停流止损。',
    resetNote:
      '月度预算周期按北京时间（Asia/Shanghai）每月 1 日 00:00 自动归零重计；未设上限的层级默认自动跳过检查。',
    layers: [
      {
        label: 'Layer 1 · Virtual Key（子 Key 护栏）',
        purpose: '管住单台设备或单个自动化脚本',
        behavior: '脚本死循环时只熔断这一把 Key，同一名成员的其他设备不受影响。',
      },
      {
        label: 'Layer 2 · Member（成员月度上限）',
        purpose: '管住单个成员本月的总算力消耗',
        behavior: '就算成员新建了多把子 Key，个人合计消费依然被成员月上限牢牢锁住。',
      },
      {
        label: 'Layer 3 · Org（团队月度硬预算）',
        purpose: '管住整支工作室或项目本月的总账盘子',
        behavior: '防止多人同时高频调用叠加透支，到达 80%/90% 预警、100% 硬停。',
      },
    ],
  },
  byok: {
    title: 'BYOK · 自带上游密钥混用与隐私说明',
    summary:
      '团队自有官方 Anthropic / OpenAI / DeepSeek 账号可直接以 BYOK 形式接入团队空间，享受统一的粘性缓存路由、BPE 核验、子 Key 权限分发与月度对账。',
    strategyLabel: '团队 BYOK 调度策略',
    modes: {
      byok_first: {
        label: '优先走团队自有 BYOK（省钱首选）',
        description:
          '优先消耗团队自带上游密钥的余额（不重复扣减平台按量钱包）；当 BYOK 限流或耗尽时无缝回退平台池。',
      },
      byok_only: {
        label: '仅限团队 BYOK 通道（绝对隔离）',
        description:
          '100% 只走团队自己录入的上游 Key，绝不借道平台公共池，适合有严格合规审计要求的项目。',
      },
      platform_fallback: {
        label: '平台共享池优先 · BYOK 备选',
        description:
          '优先使用平台高稳态共享池，必要时按需切入团队专属 BYOK 通道作为备选保障不断流。',
      },
    },
    privacyGuarantees: [
      '密钥加密托管：所有 BYOK 密钥经 AES-256-GCM 加密存储，保存后前端永不明文回显，仅管理员可覆盖更新或删除。',
      '原文零落盘：无论走 BYOK 还是平台池，网关仅记录脱敏后的模型名、Token 计数与账本分录，绝不保存提示词与代码原文。',
      'SSRF 强制防护：非平台自营 BYOK 通道严格禁止访问内网、回环及元数据地址，100% 走受控出站代理。',
    ],
    addButton: '挂载 BYOK 密钥',
    emptyTitle: '暂未配置团队 BYOK 自带上游密钥',
    emptyDesc:
      '当前团队将直接使用平台高稳态算力池；如团队已有官方 API Key 希望统一调度与分账，可随时点击挂载。',
  },
  billing: {
    title: '团队月度账单总览',
    subtitle: '按实付平台消耗与 BYOK 独立统计，自动扣除已获仲裁退赔款项。',
    metrics: {
      orgMonthlyUsed: '本月团队已消耗',
      orgMonthlyRemaining: '本月剩余可用预算',
      cacheSaved: '本月 50× 缓存省下',
      bpeIntercepted: 'BPE 实测拦截虚报',
      activeMembersCount: '本月活跃成员',
      byokRequestShare: 'BYOK 通道占比',
    },
    tabs: {
      byMember: '按成员拆解',
      byProject: '按项目标签',
      byModel: '按模型与渠道',
    },
    exportTitle: '导出财务对账单',
    exportDesc:
      '导出当前月份全团队消费明细与成员/项目汇总，含归属成员、项目、子 Key、模型、Token 分层及实扣金额。',
    exportCsv: '导出财务 CSV（Excel 直开不乱码）',
    exportJson: '导出结构化 JSON',
    sanitizationBadge: '已注入 UTF-8 BOM 并过滤公式注入字符，可直接用于财务归档',
    emptySpendTitle: '本月暂无团队调用流水',
    emptySpendDesc:
      '签发一把归属于当前团队的子 Key 并在客户端跑通后，此处将实时汇总成员耗时、缓存省钱与分项账单。',
  },
  actions: {
    createOrg: '新建团队预算空间',
    fundOrg: '划转充值团队账池',
    inviteMember: '邀请成员',
    createProject: '新建项目',
    issueKey: '签发团队子 Key',
    edit: '编辑',
    remove: '移除',
    save: '保存',
    cancel: '取消',
    refresh: '刷新',
    copy: '复制',
    copied: '已复制',
    unlimited: '不限额',
  },
  emptyNoOrg: {
    title: '尚未加入或创建任何团队预算空间',
    description:
      '3–20 人工作室或研发小队可在此统一管理月度预算、分配成员上限与挂载 BYOK 自有密钥，让个人钱包与团队开销彻底分清。',
    primaryCta: '新建团队预算空间',
  },
};

const EN_COPY: OrgCopyBundle = {
  eyebrow: 'TEAM BUDGET SPACE',
  title: 'Team Budget Space (Org)',
  subtitle:
    'Built for 3–20 person AI studios and engineering teams. Shared wallet pool, 3-layer spend guardrails, encrypted BYOK routing, and audit-ready financial exports.',
  highlights: [
    {
      title: 'Isolated Per-Member & Project Caps',
      description:
        'Enforce monthly caps per member and project alongside per-key spend guardrails so one runaway script never drains the team pool.',
    },
    {
      title: 'BYOK + Platform Pool Hybrid Routing',
      description:
        'Route team-owned upstream API keys alongside the platform pool through one unified endpoint with clean split accounting.',
    },
    {
      title: 'One-Click Finance Exports',
      description:
        'Break down spend by member, project, key, and model. Export UTF-8 BOM formula-safe CSV or structured JSON for accounting.',
    },
  ],
  tabs: {
    overview: 'Overview & Projects',
    members: 'Members & Team Keys',
    byok: 'Bring Your Own Key (BYOK)',
    billing: 'Monthly Billing & Export',
  },
  roles: {
    owner: {
      name: 'Owner',
      badge: 'Full Governance',
      summary:
        'Manages team wallet funding, members, monthly hard budgets, encrypted BYOK keys, and financial exports.',
    },
    member: {
      name: 'Member',
      badge: 'Developer',
      summary:
        'Issues personal team API keys within assigned monthly caps and views only their own usage.',
    },
    viewer: {
      name: 'Billing Viewer',
      badge: 'Audit Read-Only',
      summary:
        'For finance and PMs. Views team billing summaries and exports CSV/JSON; cannot modify caps, view keys, or invoke models.',
    },
  },
  budgetHierarchy: {
    title: '3-Layer Spend Guardrail (Virtual Key ∧ Member ∧ Org)',
    formula: 'Virtual Key ∧ Member ∧ Org',
    summary:
      'Every team API request must clear all three caps simultaneously: Key Spend Guardrail, Member Monthly Cap, and Org Hard Budget.',
    resetNote:
      'Monthly budgets reset on the 1st of each month at 00:00 UTC+8. Unconfigured layers are skipped automatically.',
    layers: [
      {
        label: 'Layer 1 · Virtual Key Spend Guardrail',
        purpose: 'Contains a single workstation or automation script',
        behavior: 'Trips only the runaway key without disrupting other devices.',
      },
      {
        label: 'Layer 2 · Member Monthly Cap',
        purpose: 'Caps total monthly spend per engineer',
        behavior: 'Enforced across all keys issued by that member inside the Org.',
      },
      {
        label: 'Layer 3 · Org Monthly Hard Budget',
        purpose: 'Protects studio-wide monthly AI spend',
        behavior: 'Triggers soft alerts at 80%/90% and hard-stops at 100%.',
      },
    ],
  },
  byok: {
    title: 'Bring Your Own Key (BYOK) & Privacy Guarantees',
    summary:
      'Attach your team’s Anthropic, OpenAI, or DeepSeek keys to enjoy unified sticky caching, local BPE audit, sub-key governance, and monthly reconciliation.',
    strategyLabel: 'Org BYOK Routing Policy',
    modes: {
      byok_first: {
        label: 'BYOK First (Cost Saver)',
        description:
          'Routes to team BYOK keys first without charging the platform wallet; seamlessly falls back to the platform pool on rate limits.',
      },
      byok_only: {
        label: 'BYOK Only (Strict Isolation)',
        description:
          '100% isolated to team-owned BYOK channels; never falls back to the shared platform pool.',
      },
      platform_fallback: {
        label: 'Platform Pool First · BYOK Backup',
        description:
          'Routes to the shared platform pool first, keeping team BYOK channels ready as private failover.',
      },
    },
    privacyGuarantees: [
      'AES-256-GCM Encrypted Custody: Plaintext BYOK keys are never echoed back to the UI after saving.',
      'Zero Prompt Storage: Only anonymized model names, verified token counts, and ledger entries are retained.',
      'SSRF Fail-Closed Protection: Private, loopback, and metadata targets are strictly blocked on all BYOK channels.',
    ],
    addButton: 'Add BYOK Channel',
    emptyTitle: 'No BYOK Channels Configured',
    emptyDesc:
      'Your team currently routes through the platform pool. Add your own upstream API keys anytime for hybrid or isolated routing.',
  },
  billing: {
    title: 'Team Monthly Billing Overview',
    subtitle: 'Tracks platform wallet spend and BYOK usage separately with micro-CNY precision.',
    metrics: {
      orgMonthlyUsed: 'Org Monthly Used',
      orgMonthlyRemaining: 'Monthly Remaining',
      cacheSaved: '50× Prefix Cache Saved',
      bpeIntercepted: 'BPE Clamped Tokens',
      activeMembersCount: 'Active Members',
      byokRequestShare: 'BYOK Request Share',
    },
    tabs: {
      byMember: 'By Member',
      byProject: 'By Project',
      byModel: 'By Model & Channel',
    },
    exportTitle: 'Export Financial Statement',
    exportDesc:
      'Download monthly team billing summaries and request details with member, project, key, model, and settled micro-CNY totals.',
    exportCsv: 'Export Financial CSV (Excel-Safe)',
    exportJson: 'Export JSON',
    sanitizationBadge: 'UTF-8 BOM injected · Spreadsheet formula injection neutralized',
    emptySpendTitle: 'No Team Usage This Month Yet',
    emptySpendDesc:
      'Issue a team API key and send your first request to see real-time spend, cache savings, and member breakdowns.',
  },
  actions: {
    createOrg: 'New Team Space',
    fundOrg: 'Fund Team Pool',
    inviteMember: 'Invite Member',
    createProject: 'New Project',
    issueKey: 'Issue Team Key',
    edit: 'Edit',
    remove: 'Remove',
    save: 'Save',
    cancel: 'Cancel',
    refresh: 'Refresh',
    copy: 'Copy',
    copied: 'Copied',
    unlimited: 'Unlimited',
  },
  emptyNoOrg: {
    title: 'No Team Budget Space Yet',
    description:
      'Create a Team Budget Space to separate studio AI spend from personal wallets, assign member monthly caps, and route encrypted BYOK keys.',
    primaryCta: 'Create Team Budget Space',
  },
};

export function getOrgCopy(locale: OrgUiLocale = 'zh-CN'): OrgCopyBundle {
  return locale === 'en' ? EN_COPY : ZH_COPY;
}

export function formatMicroCnyToCredits(
  microCny: number,
  creditsPerCny = 100,
  unitName = '积分',
  locale: OrgUiLocale = 'zh-CN',
): { primary: string; secondary: string } {
  const cny = microCny / 1_000_000;
  const credits = cny * creditsPerCny;
  const formattedCredits =
    Math.abs(credits) >= 100
      ? Math.round(credits).toLocaleString()
      : credits.toFixed(credits === 0 ? 0 : 2);
  const unit = locale === 'en' ? 'Credits' : unitName;
  return {
    primary: `${formattedCredits} ${unit}`,
    secondary: `¥${cny.toFixed(cny < 0.01 && cny !== 0 ? 4 : 2)}`,
  };
}
