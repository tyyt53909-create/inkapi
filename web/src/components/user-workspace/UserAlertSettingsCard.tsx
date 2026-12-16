import { Bell, Send } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  formatApiError,
  type UserAlertSettingsView,
  type WebhookProvider,
} from '../../api';
import { ToggleSwitch } from '../UiPrimitives';

export function UserAlertSettingsCard(props: {
  alerts?: UserAlertSettingsView | null;
  unitName: string;
  onReloadBase: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { alerts, unitName } = props;
  const [lowBalanceEnabled, setLowBalanceEnabled] = useState(
    Boolean(alerts?.lowBalanceEnabled),
  );
  const [thresholdStr, setThresholdStr] = useState(
    String(alerts?.lowBalanceThresholdCredits ?? 100),
  );
  const [webhookEnabled, setWebhookEnabled] = useState(
    Boolean(alerts?.webhookEnabled),
  );
  const [webhookProvider, setWebhookProvider] = useState<WebhookProvider>(
    alerts?.webhookProvider ?? 'generic',
  );
  const [webhookUrlInput, setWebhookUrlInput] = useState('');
  const [clearStoredUrl, setClearStoredUrl] = useState(false);
  const [telegramChatId, setTelegramChatId] = useState(
    alerts?.telegramChatId ?? '',
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!alerts) return;
    setLowBalanceEnabled(alerts.lowBalanceEnabled);
    setThresholdStr(String(alerts.lowBalanceThresholdCredits));
    setWebhookEnabled(alerts.webhookEnabled);
    setWebhookProvider(alerts.webhookProvider);
    setTelegramChatId(alerts.telegramChatId);
    setWebhookUrlInput('');
    setClearStoredUrl(false);
  }, [alerts]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const threshold = Number(thresholdStr.trim());
    if (!Number.isFinite(threshold) || threshold < 0) {
      setError(`请输入不小于 0 的预警${unitName}阈值`);
      return;
    }

    setSaving(true);
    try {
      await api.updateMyAlerts({
        lowBalanceEnabled,
        lowBalanceThresholdCredits: Math.round(threshold * 100) / 100,
        webhookEnabled,
        webhookProvider,
        ...(clearStoredUrl
          ? { clearWebhookUrl: true }
          : webhookUrlInput.trim()
            ? { webhookUrl: webhookUrlInput.trim() }
            : {}),
        telegramChatId: telegramChatId.trim(),
      });
      setWebhookUrlInput('');
      setClearStoredUrl(false);
      props.onReloadBase();
      props.onToast('低余额预警设置已保存', 'success');
    } catch (err) {
      setError(formatApiError(err, '保存预警设置失败'));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setError('');
    setTesting(true);
    try {
      const res = await api.testMyAlerts();
      if (res.ok) {
        props.onToast('测试通知已发送', 'success');
      } else {
        setError(res.error || '发送失败');
      }
    } catch (err) {
      setError(formatApiError(err, '发送测试通知失败'));
    } finally {
      setTesting(false);
    }
  };

  const hasSavedUrl = Boolean(alerts?.hasWebhookUrl && !clearStoredUrl);

  return (
    <div className="card">
      <div
        className="section-header"
        style={{ justifyContent: 'space-between', alignItems: 'center' }}
      >
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <Bell size={16} strokeWidth={1.7} color="var(--muted)" />
          <h2 className="section-title">低余额预警与个人通知</h2>
        </div>
        <ToggleSwitch
          checked={lowBalanceEnabled}
          onChange={setLowBalanceEnabled}
          ariaLabel="开启低余额提醒"
        />
      </div>

      <form onSubmit={(e) => void handleSave(e)}>
        <div className="form-grid" style={{ maxWidth: 680 }}>
          <div className="form-field">
            <label className="form-label" htmlFor="ws-alert-threshold">
              预警阈值（{unitName}）
            </label>
            <input
              id="ws-alert-threshold"
              className="input tabular"
              type="number"
              min={0}
              step="any"
              value={thresholdStr}
              onChange={(e) => setThresholdStr(e.target.value)}
              placeholder="例如：100"
            />
          </div>

          <div
            className="form-field"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingTop: 22,
            }}
          >
            <span className="form-label" style={{ margin: 0, color: 'var(--fg)' }}>
              同步推送个人 Webhook
            </span>
            <ToggleSwitch
              checked={webhookEnabled}
              onChange={setWebhookEnabled}
              ariaLabel="同步推送个人 Webhook"
            />
          </div>

          {webhookEnabled && (
            <>
              <div className="form-field">
                <label className="form-label" htmlFor="ws-alert-provider">
                  通知渠道类型
                </label>
                <select
                  id="ws-alert-provider"
                  className="select"
                  value={webhookProvider}
                  onChange={(e) =>
                    setWebhookProvider(e.target.value as WebhookProvider)
                  }
                >
                  <option value="feishu">飞书机器人</option>
                  <option value="dingtalk">钉钉机器人</option>
                  <option value="telegram">Telegram Bot</option>
                  <option value="discord">Discord Webhook</option>
                  <option value="generic">通用 JSON Webhook</option>
                </select>
              </div>

              {webhookProvider === 'telegram' && (
                <div className="form-field">
                  <label className="form-label" htmlFor="ws-alert-tg-chat">
                    Telegram Chat ID
                  </label>
                  <input
                    id="ws-alert-tg-chat"
                    className="input mono"
                    value={telegramChatId}
                    onChange={(e) => setTelegramChatId(e.target.value)}
                    placeholder="例如：123456789"
                  />
                </div>
              )}

              <div className="form-field full">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <label className="form-label" htmlFor="ws-alert-url">
                    Webhook URL
                    {hasSavedUrl && alerts?.maskedWebhookUrl
                      ? `（已保存 ${alerts.maskedWebhookUrl}）`
                      : ''}
                  </label>
                  {hasSavedUrl && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ height: 24, padding: '0 6px', fontSize: 12 }}
                      onClick={() => {
                        setClearStoredUrl(true);
                        setWebhookEnabled(false);
                      }}
                    >
                      清除已存地址
                    </button>
                  )}
                </div>
                <input
                  id="ws-alert-url"
                  className="input mono"
                  value={webhookUrlInput}
                  onChange={(e) => {
                    setWebhookUrlInput(e.target.value);
                    if (e.target.value.trim()) setClearStoredUrl(false);
                  }}
                  placeholder={
                    hasSavedUrl
                      ? '留空保留当前地址，输入新地址则覆盖'
                      : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'
                  }
                />
              </div>
            </>
          )}
        </div>

        {error && (
          <div className="field-error" style={{ marginTop: 10 }}>
            {error}
          </div>
        )}

        <div
          className="flex-inline-wrap"
          style={{ marginTop: 14, gap: 8 }}
        >
          <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
            {saving && <span className="spinner" />}
            保存预警设置
          </button>
          {hasSavedUrl && !webhookUrlInput.trim() && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={testing}
              onClick={() => void handleTest()}
            >
              {testing ? (
                <span className="spinner" />
              ) : (
                <Send size={12} strokeWidth={1.7} />
              )}
              测试推送
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
