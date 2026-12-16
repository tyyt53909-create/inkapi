import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Laptop,
  Plus,
  RotateCcw,
  Terminal,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ApiKeyView } from '../api';
import { CHERRY_STUDIO_SETUP_GUIDE } from '../content/phase1-ux-presets';
import { useI18n } from '../i18n';
import { SegmentedControl } from './UiPrimitives';

export type OnboardingToolTab =
  | 'claude-code'
  | 'opencode'
  | 'codex'
  | 'cherry-studio'
  | 'gemini-cli'
  | 'aider'
  | 'goose'
  | 'cursor-cline'
  | 'magpie'
  | 'openai-sdk'
  | 'curl';

type SetupOsMode = 'unix' | 'win';

const OS_OPTIONS: Array<{ value: SetupOsMode; label: string }> = [
  { value: 'unix', label: 'macOS / Linux' },
  { value: 'win', label: 'Windows (PowerShell)' },
];

const TOOL_OPTIONS: Array<{ value: OnboardingToolTab; label: string }> = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'codex', label: 'Codex CLI' },
  { value: 'cherry-studio', label: 'Cherry Studio' },
  { value: 'gemini-cli', label: 'Gemini CLI' },
  { value: 'aider', label: 'Aider' },
  { value: 'goose', label: 'Goose' },
  { value: 'cursor-cline', label: 'Cursor / Cline' },
  { value: 'magpie', label: 'Magpie' },
  { value: 'openai-sdk', label: 'OpenAI SDK' },
  { value: 'curl', label: 'cURL' },
];

const ONE_COMMAND_TOOLS = new Set<OnboardingToolTab>([
  'claude-code',
  'opencode',
  'codex',
  'gemini-cli',
  'aider',
  'goose',
]);

const ROOT_ORIGIN_TOOLS = new Set<OnboardingToolTab>([
  'cherry-studio',
  'claude-code',
  'gemini-cli',
  'goose',
]);

const PS_SINGLE_QUOTES_RE = /['\u2018\u2019\u201a\u201b]/g;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

export function resolveQuickCopyBaseUrl(
  tool: OnboardingToolTab,
  origin: string,
): string {
  return ROOT_ORIGIN_TOOLS.has(tool) ? origin : `${origin}/v1`;
}

function shSingleQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

export function psSingleQuote(val: string): string {
  const sanitized = val.replace(CONTROL_CHARS_RE, '');
  return `'${sanitized.replace(PS_SINGLE_QUOTES_RE, '$&$&')}'`;
}

export function OnboardingGuide(props: {
  publicModelId: string;
  exposedModels?: string[];
  keys?: ApiKeyView[];
  initialApiKey?: string | null;
  recentPlaintextKey?: string | null;
  initialPlaintextKey?: string | null;
  onRequestCreateKey?: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { isEn, t } = useI18n();
  const resolvedPrefillKey =
    (props.recentPlaintextKey && props.recentPlaintextKey.trim()) ||
    (props.initialApiKey && props.initialApiKey.trim()) ||
    (props.initialPlaintextKey && props.initialPlaintextKey.trim()) ||
    '';

  const [tool, setTool] = useState<OnboardingToolTab>('claude-code');
  const [osMode, setOsMode] = useState<SetupOsMode>('unix');
  const [rawKeyInput, setRawKeyInput] = useState(resolvedPrefillKey);
  const [manualModel, setManualModel] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (resolvedPrefillKey && resolvedPrefillKey.startsWith('fs-sk-')) {
      setRawKeyInput(resolvedPrefillKey);
    } else if (resolvedPrefillKey) {
      setRawKeyInput((curr) => curr || resolvedPrefillKey);
    }
  }, [resolvedPrefillKey]);

  const modelChoices = useMemo(() => {
    const base = props.publicModelId || 'deepseek-v4.1-flash';
    const all = [base, ...(props.exposedModels ?? [])].filter(Boolean);
    return Array.from(new Set(all)).slice(0, 12);
  }, [props.publicModelId, props.exposedModels]);

  const origin =
    typeof window !== 'undefined'
      ? window.location.origin
      : 'http://127.0.0.1:3456';

  const defaultModel = props.publicModelId || 'deepseek-v4.1-flash';
  const model = (manualModel && manualModel.trim()) || defaultModel;
  const effectiveKey = rawKeyInput.trim() || 'fs-sk-your-key';
  const hasRealKey = rawKeyInput.trim().startsWith('fs-sk-');

  const copyText = async (text: string, id: string, toastText: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      props.onToast(toastText, 'success');
      window.setTimeout(
        () => setCopiedId((curr) => (curr === id ? null : curr)),
        1800,
      );
    } catch {
      props.onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const isOneCommand = ONE_COMMAND_TOOLS.has(tool);
  const unixModelEnvPart =
    model !== defaultModel ? ` FLASH_MODEL=${shSingleQuote(model)}` : '';
  const winModelEnvPart =
    model !== defaultModel ? ` $env:FLASH_MODEL=${psSingleQuote(model)};` : '';

  const oneLineCommand = isOneCommand
    ? osMode === 'win'
      ? `$env:FLASH_KEY=${psSingleQuote(effectiveKey)};${winModelEnvPart} irm ${psSingleQuote(`${origin}/setup/${tool}?os=win`)} | iex`
      : `curl -fsSL ${shSingleQuote(`${origin}/setup/${tool}`)} | FLASH_KEY=${shSingleQuote(effectiveKey)}${unixModelEnvPart} sh`
    : null;

  const rollbackCommand = isOneCommand
    ? osMode === 'win'
      ? `irm ${psSingleQuote(`${origin}/setup/${tool}/rollback?os=win`)} | iex`
      : `curl -fsSL ${shSingleQuote(`${origin}/setup/${tool}/rollback`)} | sh`
    : null;

  const jsonOrigin = JSON.stringify(origin);
  const jsonV1Origin = JSON.stringify(`${origin}/v1`);
  const jsonKey = JSON.stringify(effectiveKey);
  const jsonModel = JSON.stringify(model);
  const curlPayload = JSON.stringify({
    model,
    stream: true,
    messages: [{ role: 'user', content: 'Hi' }],
  });

  const claudeEnvSnippet =
    osMode === 'win'
      ? `# 方式 B：PowerShell 当前窗口临时启动
$env:ANTHROPIC_BASE_URL=${psSingleQuote(origin)}
$env:ANTHROPIC_AUTH_TOKEN=${psSingleQuote(effectiveKey)}
$env:ANTHROPIC_MODEL=${psSingleQuote(model)}
claude`
      : `# 方式 B：当前终端临时启动
export ANTHROPIC_BASE_URL=${shSingleQuote(origin)}
export ANTHROPIC_AUTH_TOKEN=${shSingleQuote(effectiveKey)}
export ANTHROPIC_MODEL=${shSingleQuote(model)}
claude`;

  const codexEnvSnippet =
    osMode === 'win'
      ? `# 2) PowerShell 导出环境变量后启动
$env:FLASH_STUDIO_API_KEY=${psSingleQuote(effectiveKey)}
codex`
      : `# 2) 导出环境变量后启动
export FLASH_STUDIO_API_KEY=${shSingleQuote(effectiveKey)}
codex`;

  const manualSnippets: Record<OnboardingToolTab, string> = {
    'claude-code': `# 方式 A：写入 ~/.claude/settings.json（持久生效）
{
  "env": {
    "ANTHROPIC_BASE_URL": ${jsonOrigin},
    "ANTHROPIC_AUTH_TOKEN": ${jsonKey},
    "ANTHROPIC_MODEL": ${jsonModel}
  }
}

${claudeEnvSnippet}`,
    opencode: `// ~/.config/opencode/opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "flash-studio": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Flash Studio",
      "options": {
        "baseURL": ${jsonV1Origin},
        "apiKey": ${jsonKey}
      },
      "models": {
        ${jsonModel}: { "name": ${jsonModel} }
      }
    }
  }
}`,
    codex: `# 1) ~/.codex/config.toml
model_provider = "flash_studio"
model = ${jsonModel}

[model_providers.flash_studio]
name = "Flash Studio"
base_url = ${jsonV1Origin}
env_key = "FLASH_STUDIO_API_KEY"
wire_api = "responses"

${codexEnvSnippet}`,
    'cherry-studio': `# Cherry Studio 自定义服务商参数（提供商类型：OpenAI）
API 地址 : ${origin}   （注意：不带 /v1，预览框应为 ${origin}/v1/chat/completions）
API 密钥 : ${effectiveKey}
推荐模型 : ${model}`,
    'gemini-cli': `# 方式 A：写入 ~/.gemini/.env（持久生效）
GEMINI_API_KEY=${effectiveKey}
GOOGLE_GEMINI_BASE_URL=${origin}
GEMINI_MODEL=${model}

# 方式 B：当前终端临时启动
${
  osMode === 'win'
    ? `$env:GEMINI_API_KEY=${psSingleQuote(effectiveKey)}
$env:GOOGLE_GEMINI_BASE_URL=${psSingleQuote(origin)}
gemini -m ${psSingleQuote(model)}`
    : `export GEMINI_API_KEY=${shSingleQuote(effectiveKey)}
export GOOGLE_GEMINI_BASE_URL=${shSingleQuote(origin)}
gemini -m ${shSingleQuote(model)}`
}`,
    aider: `# ~/.aider.conf.yml（保留原有注释，自动合并）
openai-api-base: ${jsonV1Origin}
openai-api-key: ${jsonKey}
model: ${JSON.stringify(`openai/${model}`)}`,
    goose: `# ~/.config/goose/config.yaml
GOOSE_PROVIDER: "openai"
OPENAI_HOST: ${jsonOrigin}
OPENAI_BASE_PATH: "v1/chat/completions"
GOOSE_MODEL: ${jsonModel}

# 启动前导出密钥
${
  osMode === 'win'
    ? `$env:OPENAI_API_KEY=${psSingleQuote(effectiveKey)}`
    : `export OPENAI_API_KEY=${shSingleQuote(effectiveKey)}`
}
goose session`,
    'cursor-cline': `# Cursor 配置步骤（Settings -> Models）
1. OpenAI API Key 填入：${effectiveKey}
2. 开启 Override OpenAI Base URL，填入：${origin}/v1
3. 在 Models 列表新增并勾选模型：${model}

# Cline / Roo Code 配置步骤（VS Code 插件）
API Provider : OpenAI Compatible
Base URL     : ${origin}/v1
API Key      : ${effectiveKey}
Model ID     : ${model}`,
    magpie: `magpie provider add "Flash Studio" \\
  url=${shSingleQuote(`${origin}/v1`)} \\
  anthropic=${shSingleQuote(origin)} \\
  key=${shSingleQuote(effectiveKey)}`,
    'openai-sdk': `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: ${jsonV1Origin},
  apiKey: ${jsonKey},
});

const res = await client.chat.completions.create({
  model: ${jsonModel},
  messages: [{ role: "user", content: "Hello Flash Studio" }],
});`,
    curl: `curl ${shSingleQuote(`${origin}/v1/chat/completions`)} \\
  -H ${shSingleQuote(`Authorization: Bearer ${effectiveKey}`)} \\
  -H "Content-Type: application/json" \\
  -d ${shSingleQuote(curlPayload)}`,
  };

  const hasZeroKeys = Boolean(props.keys && props.keys.length === 0);

  return (
    <div className="card">
      <div className="section-header" style={{ flexWrap: 'wrap', gap: 12 }}>
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <Terminal size={16} strokeWidth={1.7} color="var(--muted)" />
          <h2 className="section-title">
            {isEn ? t('onboarding.title') : '一条命令接入'}
          </h2>
        </div>

        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          {hasZeroKeys && props.onRequestCreateKey && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={props.onRequestCreateKey}
            >
              <Plus size={13} strokeWidth={2} />
              {isEn ? t('nav.actions.createKey') : '先创建首个子 Key'}
            </button>
          )}
          <a
            href="/quota"
            target="_blank"
            rel="noreferrer"
            className="btn btn-secondary btn-sm"
          >
            <ExternalLink size={13} strokeWidth={1.7} />
            {t('status.quotaBtn')}
          </a>
        </div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <SegmentedControl
          options={TOOL_OPTIONS}
          value={tool}
          onChange={(next) => {
            setTool(next);
            if (!ONE_COMMAND_TOOLS.has(next) && next !== 'cherry-studio') {
              setShowManual(true);
            }
          }}
          ariaLabel="选择接入客户端"
        />
      </div>

      <div className="onboard-key-bar">
        <input
          className="input mono"
          style={{
            height: 34,
            maxWidth: 300,
            fontSize: 12.5,
            borderRadius: 'var(--radius-pill)',
          }}
          value={rawKeyInput}
          onChange={(e) => setRawKeyInput(e.target.value)}
          placeholder={
            isEn
              ? 'Paste your fs-sk-... key to auto-fill commands'
              : '粘贴您的 fs-sk-... 密钥自动填入命令'
          }
          aria-label={isEn ? 'API Key' : '填入子 Key 明文'}
        />

        {modelChoices.length > 1 && (
          <select
            className="select mono"
            style={{
              height: 34,
              width: 'auto',
              maxWidth: 220,
              fontSize: 12.5,
              borderRadius: 'var(--radius-pill)',
            }}
            value={model}
            onChange={(e) => setManualModel(e.target.value)}
            aria-label="选择默认模型"
          >
            {modelChoices.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        )}

        <button
          type="button"
          className="chip mono"
          style={{ height: 30, fontSize: 12 }}
          onClick={() =>
            copyText(
              resolveQuickCopyBaseUrl(tool, origin),
              'quick-url',
              '已复制 Base URL',
            )
          }
        >
          {copiedId === 'quick-url' ? (
            <Check size={12} strokeWidth={2} />
          ) : (
            <Copy size={12} strokeWidth={1.7} />
          )}
          {resolveQuickCopyBaseUrl(tool, origin)}
        </button>
      </div>

      {isOneCommand && oneLineCommand && (
        <>
          <div className="p1-os-bar">
            <div className="flex-inline-wrap" style={{ gap: 6 }}>
              <Laptop size={14} strokeWidth={1.7} color="var(--muted)" />
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                {isEn ? 'Environment' : '运行环境'}
              </span>
            </div>
            <SegmentedControl
              options={OS_OPTIONS}
              value={osMode}
              onChange={setOsMode}
              ariaLabel={isEn ? 'Select OS' : '选择操作系统终端'}
            />
          </div>

          <div className="onboard-cmd-box">
            <code className="onboard-cmd-text">{oneLineCommand}</code>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() =>
                copyText(
                  oneLineCommand,
                  `cmd-${tool}-${osMode}`,
                  hasRealKey
                    ? t('onboarding.copiedCommand')
                    : t('onboarding.keyPlaceholderHint'),
                )
              }
            >
              {copiedId === `cmd-${tool}-${osMode}` ? (
                <Check size={13} strokeWidth={2} />
              ) : (
                <Copy size={13} strokeWidth={1.7} />
              )}
              {copiedId === `cmd-${tool}-${osMode}`
                ? t('onboarding.copiedCommand')
                : t('onboarding.copyCommand')}
            </button>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              marginTop: 10,
              flexWrap: 'wrap',
            }}
          >
            <span className="stat-meta" style={{ margin: 0 }}>
              {isEn
                ? osMode === 'win'
                  ? 'Supports PowerShell 5.1+ / 7+ with automatic .bak backup and instant rollback'
                  : 'Surgical non-destructive merge with automatic .bak backup and instant rollback'
                : osMode === 'win'
                  ? '支持 Windows PowerShell 5.1+ / 7+，自动备份 .bak 并支持一键回滚'
                  : '自动备份 .bak 并外科增量写入，支持随时一键回滚'}
            </span>
            <div className="flex-inline-wrap" style={{ gap: 6 }}>
              {rollbackCommand && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    copyText(
                      rollbackCommand,
                      `rollback-${tool}-${osMode}`,
                      t('onboarding.copiedCommand'),
                    )
                  }
                >
                  {copiedId === `rollback-${tool}-${osMode}` ? (
                    <Check size={13} strokeWidth={2} />
                  ) : (
                    <RotateCcw size={13} strokeWidth={1.7} />
                  )}
                  {isEn ? 'Copy Rollback' : '复制回滚命令'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowManual((v) => !v)}
              >
                {showManual ? (
                  <ChevronUp size={13} strokeWidth={1.7} />
                ) : (
                  <ChevronDown size={13} strokeWidth={1.7} />
                )}
                {showManual
                  ? isEn
                    ? 'Hide Manual Config'
                    : '收起手动配置'
                  : isEn
                    ? 'Manual Config'
                    : '查看手动配置'}
              </button>
            </div>
          </div>
        </>
      )}

      {tool === 'cherry-studio' && (
        <div className="p1-cherry-panel" aria-label="Cherry Studio 接入参数">
          <div
            className="flex-inline-wrap"
            style={{ justifyContent: 'space-between', gap: 8 }}
          >
            <strong style={{ fontSize: 13.5 }}>
              Cherry Studio 桌面端直连参数
            </strong>
            <span className="pill pill-accent pill-xs">
              提供商：{CHERRY_STUDIO_SETUP_GUIDE.providerType}
            </span>
          </div>

          <div className="p1-cherry-tip">
            {CHERRY_STUDIO_SETUP_GUIDE.urlTip}
          </div>

          <div className="p1-cherry-grid">
            <div className="p1-cherry-field">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  API 地址（不含 /v1）
                </div>
                <div className="p1-cherry-field-val">{origin}</div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  copyText(origin, 'cherry-url', '已复制 Cherry Studio API 地址')
                }
              >
                {copiedId === 'cherry-url' ? (
                  <Check size={12} strokeWidth={2} />
                ) : (
                  <Copy size={12} strokeWidth={1.7} />
                )}
                复制
              </button>
            </div>

            <div className="p1-cherry-field">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  API 密钥（API Key）
                </div>
                <div className="p1-cherry-field-val">{effectiveKey}</div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  copyText(
                    effectiveKey,
                    'cherry-key',
                    hasRealKey
                      ? '已复制 API 密钥'
                      : '已复制占位密钥，请替换为真实 fs-sk-... 密钥',
                  )
                }
              >
                {copiedId === 'cherry-key' ? (
                  <Check size={12} strokeWidth={2} />
                ) : (
                  <Copy size={12} strokeWidth={1.7} />
                )}
                复制
              </button>
            </div>

            <div className="p1-cherry-field" style={{ gridColumn: '1 / -1' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  推荐模型 ID（添加后点击「检查」即可验活）
                </div>
                <div className="p1-cherry-field-val">{model}</div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  copyText(model, 'cherry-model', '已复制推荐模型 ID')
                }
              >
                {copiedId === 'cherry-model' ? (
                  <Check size={12} strokeWidth={2} />
                ) : (
                  <Copy size={12} strokeWidth={1.7} />
                )}
                复制
              </button>
            </div>
          </div>

          <ol className="p1-cherry-steps">
            {CHERRY_STUDIO_SETUP_GUIDE.steps.map((step, idx) => (
              <li key={`cherry_step_${idx}`}>{step}</li>
            ))}
          </ol>
        </div>
      )}

      {((!isOneCommand && tool !== 'cherry-studio') || showManual) && (
        <div style={{ marginTop: 12 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              marginBottom: 8,
            }}
          >
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                copyText(manualSnippets[tool], `snip-${tool}`, '配置片段已复制')
              }
            >
              {copiedId === `snip-${tool}` ? (
                <Check size={13} strokeWidth={2} />
              ) : (
                <Copy size={13} strokeWidth={1.7} />
              )}
              复制配置片段
            </button>
          </div>
          <div className="code-box">
            <pre>{manualSnippets[tool]}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
