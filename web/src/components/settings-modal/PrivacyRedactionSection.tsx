import { FlaskConical, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  api,
  type PrivacyRedactionSettings,
  type PrivacyRedactionTestResponse,
  type SystemSettings,
} from '../../api';
import { ToggleSwitch } from '../UiPrimitives';

const DEFAULT_CFG: PrivacyRedactionSettings = {
  enabled: false,
  restoreInResponse: true,
  skipSelfHosted: true,
  redactApiKeys: true,
  redactPrivateKeys: true,
  redactSecretsAndUrls: true,
  redactEmails: true,
  redactPhones: false,
  redactPrivateIps: false,
  customKeywords: [],
};

const SAMPLE_DEMO_KEY = ['sk', 'demo', '9fK2mN8pQ4rT7vX1yZ5aB3cD6eF0gH2iJ'].join('-');
const SAMPLE_PROMPT = [
  '帮我排查这段配置为什么连不上数据库：',
  'DATABASE_URL=postgres://admin:S3cr3tP@ssw0rd!@192.168.10.22:5432/prod',
  `OPENAI_API_KEY=${SAMPLE_DEMO_KEY}`,
  '告警接收邮箱：ops-admin@acme-corp.io，值班手机 13812345678',
].join('\n');

const CATEGORY_LABELS: Record<string, string> = {
  PRIVKEY: 'PEM 私钥',
  APIKEY: 'API 密钥',
  SECRET: '密码 / 连接串',
  EMAIL: '邮箱',
  PHONE: '手机号',
  IP: '内网 IP',
  CUSTOM: '自定义词',
};

function parseKeywords(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && s.length <= 120),
    ),
  ).slice(0, 30);
}

export function PrivacyRedactionSection(props: {
  settings: SystemSettings;
  onSettingsUpdated: (next: SystemSettings) => void;
  onUpdated: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const initial = { ...DEFAULT_CFG, ...(props.settings.privacyRedaction ?? {}) };

  const [enabled, setEnabled] = useState(initial.enabled);
  const [restoreInResponse, setRestoreInResponse] = useState(
    initial.restoreInResponse,
  );
  const [skipSelfHosted, setSkipSelfHosted] = useState(initial.skipSelfHosted);
  const [redactApiKeys, setRedactApiKeys] = useState(initial.redactApiKeys);
  const [redactPrivateKeys, setRedactPrivateKeys] = useState(
    initial.redactPrivateKeys,
  );
  const [redactSecretsAndUrls, setRedactSecretsAndUrls] = useState(
    initial.redactSecretsAndUrls,
  );
  const [redactEmails, setRedactEmails] = useState(initial.redactEmails);
  const [redactPhones, setRedactPhones] = useState(initial.redactPhones);
  const [redactPrivateIps, setRedactPrivateIps] = useState(
    initial.redactPrivateIps,
  );
  const [keywordsText, setKeywordsText] = useState(
    initial.customKeywords.join(', '),
  );

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Dry-run sandbox tester
  const [testerOpen, setTesterOpen] = useState(false);
  const [sampleInput, setSampleInput] = useState(SAMPLE_PROMPT);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] =
    useState<PrivacyRedactionTestResponse | null>(null);

  useEffect(() => {
    const next = { ...DEFAULT_CFG, ...(props.settings.privacyRedaction ?? {}) };
    setEnabled(next.enabled);
    setRestoreInResponse(next.restoreInResponse);
    setSkipSelfHosted(next.skipSelfHosted);
    setRedactApiKeys(next.redactApiKeys);
    setRedactPrivateKeys(next.redactPrivateKeys);
    setRedactSecretsAndUrls(next.redactSecretsAndUrls);
    setRedactEmails(next.redactEmails);
    setRedactPhones(next.redactPhones);
    setRedactPrivateIps(next.redactPrivateIps);
    setKeywordsText(next.customKeywords.join(', '));
  }, [props.settings.privacyRedaction]);

  const buildDraftConfig = (): PrivacyRedactionSettings => ({
    enabled,
    restoreInResponse,
    skipSelfHosted,
    redactApiKeys,
    redactPrivateKeys,
    redactSecretsAndUrls,
    redactEmails,
    redactPhones,
    redactPrivateIps,
    customKeywords: parseKeywords(keywordsText),
  });

  const handleSave = async () => {
    setError('');
    setSaving(true);
    try {
      const res = await api.updateSettings({
        privacyRedaction: buildDraftConfig(),
      });
      props.onSettingsUpdated(res.settings);
      props.onUpdated();
      props.onToast(
        enabled ? '隐私脱敏防火墙已开启并保存' : '隐私脱敏设置已保存',
        'success',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存隐私脱敏设置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDryRun = async () => {
    setError('');
    if (!sampleInput.trim()) {
      setError('请先输入测试文本');
      return;
    }
    setTesting(true);
    try {
      const res = await api.testPrivacyRedaction({
        text: sampleInput,
        config: buildDraftConfig(),
      });
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '演练失败');
    } finally {
      setTesting(false);
    }
  };

  const ruleChecks: Array<{
    key: string;
    label: string;
    hint: string;
    checked: boolean;
    onChange: (next: boolean) => void;
  }> = [
    {
      key: 'apiKeys',
      label: 'API 密钥 / Token / JWT',
      hint: 'sk-*、ghp_*、AIza*、AKIA* 等',
      checked: redactApiKeys,
      onChange: setRedactApiKeys,
    },
    {
      key: 'privateKeys',
      label: 'PEM 私钥块',
      hint: 'BEGIN ... PRIVATE KEY',
      checked: redactPrivateKeys,
      onChange: setRedactPrivateKeys,
    },
    {
      key: 'secretsUrls',
      label: '连接串密码与 .env 密钥',
      hint: 'postgres://、PASSWORD= 等',
      checked: redactSecretsAndUrls,
      onChange: setRedactSecretsAndUrls,
    },
    {
      key: 'emails',
      label: '邮箱地址',
      hint: 'name@company.com',
      checked: redactEmails,
      onChange: setRedactEmails,
    },
    {
      key: 'phones',
      label: '手机号',
      hint: '138****5678 / +86',
      checked: redactPhones,
      onChange: setRedactPhones,
    },
    {
      key: 'privateIps',
      label: '内网 IPv4',
      hint: '10.x / 172.16.x / 192.168.x',
      checked: redactPrivateIps,
      onChange: setRedactPrivateIps,
    },
  ];

  return (
    <div className="section-divider">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 10,
        }}
      >
        <div>
          <span
            className="form-label"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <ShieldCheck size={14} strokeWidth={1.8} color="var(--accent)" />
            提示词隐私脱敏防火墙（发前替换 · 响应无感还原）
          </span>
        </div>
        <ToggleSwitch
          checked={enabled}
          onChange={setEnabled}
          ariaLabel="启用提示词隐私脱敏防火墙"
        />
      </div>

      <div className="priv-mode-row">
        <label className="priv-check-pill">
          <input
            type="checkbox"
            checked={restoreInResponse}
            onChange={(e) => setRestoreInResponse(e.target.checked)}
          />
          <span>流式与非流式响应自动无感还原</span>
        </label>
        <label className="priv-check-pill">
          <input
            type="checkbox"
            checked={skipSelfHosted}
            onChange={(e) => setSkipSelfHosted(e.target.checked)}
          />
          <span>本地自部署渠道（Ollama / vLLM）自动跳过</span>
        </label>
      </div>

      <div className="priv-rule-grid">
        {ruleChecks.map((rule) => (
          <label
            key={rule.key}
            className={`priv-rule-card ${rule.checked ? 'is-on' : ''}`}
          >
            <input
              type="checkbox"
              checked={rule.checked}
              onChange={(e) => rule.onChange(e.target.checked)}
            />
            <div style={{ minWidth: 0 }}>
              <div className="priv-rule-title">{rule.label}</div>
              <div className="priv-rule-hint mono">{rule.hint}</div>
            </div>
          </label>
        ))}
      </div>

      <div className="form-field" style={{ marginTop: 10 }}>
        <label className="form-label" htmlFor="priv-custom-keywords">
          自定义脱敏词（逗号或换行分隔，最多 30 项）
        </label>
        <input
          id="priv-custom-keywords"
          className="input"
          value={keywordsText}
          onChange={(e) => setKeywordsText(e.target.value)}
          placeholder="例如：ProjectApollo, internal.corp.local, 客户代号A"
        />
      </div>

      {error && (
        <div
          style={{
            marginTop: 8,
            fontSize: 12.5,
            color: 'var(--danger)',
          }}
        >
          {error}
        </div>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          marginTop: 12,
        }}
      >
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => setTesterOpen((v) => !v)}
        >
          <FlaskConical size={13} strokeWidth={1.8} />
          {testerOpen ? '收起即时演练' : '即时演练规则'}
        </button>

        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void handleSave()}
          disabled={saving}
        >
          {saving ? '保存中…' : '保存隐私脱敏配置'}
        </button>
      </div>

      {testerOpen && (
        <div className="priv-tester-box">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              marginBottom: 8,
            }}
          >
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>
              本地沙箱演练（不保存配置、不调用外部模型）
            </span>
            <div className="flex-inline-wrap" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setSampleInput(SAMPLE_PROMPT)}
              >
                填入示例
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleDryRun()}
                disabled={testing}
              >
                {testing ? '演练中…' : '执行脱敏测试'}
              </button>
            </div>
          </div>

          <textarea
            className="input mono"
            rows={4}
            value={sampleInput}
            onChange={(e) => setSampleInput(e.target.value)}
            style={{ fontSize: 12, lineHeight: 1.5 }}
          />

          {testResult && (
            <div className="priv-tester-result">
              <div className="priv-tester-summary tabular">
                共拦截 <strong>{testResult.redactedCount}</strong> 处敏感信息（
                {testResult.uniqueSecretCount} 项唯一值）
              </div>

              <div className="priv-tester-cols">
                <div>
                  <div className="priv-tester-label">发往上游中转（已脱敏）</div>
                  <pre className="priv-tester-pre mono">
                    {testResult.redactedText}
                  </pre>
                </div>
                <div>
                  <div className="priv-tester-label">返回客户端（已还原）</div>
                  <pre className="priv-tester-pre mono">
                    {testResult.restoredText}
                  </pre>
                </div>
              </div>

              {testResult.matches.length > 0 && (
                <div className="chip-row" style={{ marginTop: 8 }}>
                  {testResult.matches.map((m) => (
                    <span
                      key={m.placeholder}
                      className="pill pill-neutral pill-xs mono"
                    >
                      {CATEGORY_LABELS[m.category] ?? m.category} ·{' '}
                      {m.maskedPreview} → {m.placeholder}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
