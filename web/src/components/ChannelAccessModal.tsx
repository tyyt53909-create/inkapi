import { Check, Copy, KeyRound, Plus, Trash2, Users } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  api,
  formatApiError,
  type ChannelInviteView,
  type ChannelTeamGrantView,
  type ChannelView,
} from '../api';
import { formatExpiryLabel, formatTimeShort } from '../utils/format';
import { Modal, SegmentedControl, ToggleSwitch } from './UiPrimitives';

type AccessTab = 'team' | 'invite';

const INVITE_USES_CHIPS = [1, 10, 50, 100] as const;
const INVITE_EXPIRY_CHIPS: Array<{ label: string; days: number | null }> = [
  { label: '永不过期', days: null },
  { label: '7 天', days: 7 },
  { label: '30 天', days: 30 },
  { label: '90 天', days: 90 },
];

export function ChannelAccessModal(props: {
  open: boolean;
  channel: Pick<
    ChannelView,
    'id' | 'name' | 'visibility' | 'ownerMerchantId'
  > | null;
  portalMode?: 'operator' | 'merchant';
  merchantId?: string;
  initialTab?: AccessTab;
  onClose: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [tab, setTab] = useState<AccessTab>('team');
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [teamGrants, setTeamGrants] = useState<ChannelTeamGrantView[]>([]);
  const [invites, setInvites] = useState<ChannelInviteView[]>([]);

  // Team grant form
  const [targetIdentifier, setTargetIdentifier] = useState('');
  const [grantNote, setGrantNote] = useState('');
  const [addingGrant, setAddingGrant] = useState(false);
  const [grantErr, setGrantErr] = useState('');
  const [deletingGrantId, setDeletingGrantId] = useState<string | null>(null);

  // Channel invite form
  const [inviteCountStr, setInviteCountStr] = useState('1');
  const [inviteMaxUsesStr, setInviteMaxUsesStr] = useState('10');
  const [inviteExpiryDays, setInviteExpiryDays] = useState<number | null>(30);
  const [inviteNote, setInviteNote] = useState('');
  const [creatingInvites, setCreatingInvites] = useState(false);
  const [inviteErr, setInviteErr] = useState('');
  const [mintedCodes, setMintedCodes] = useState<string[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busyInviteId, setBusyInviteId] = useState<string | null>(null);

  const isOperatorMode = props.portalMode === 'operator';
  const effectiveMerchantId =
    props.merchantId ?? props.channel?.ownerMerchantId;
  const channelId = props.channel?.id ?? '';

  const loadAccess = useCallback(
    async (silent = false) => {
      if (!channelId) return;
      if (!silent) setLoading(true);
      setLoadErr('');
      try {
        const res = isOperatorMode
          ? await api.getChannelAccess(channelId)
          : await api.getMyMerchantChannelAccess(
              channelId,
              effectiveMerchantId,
            );
        setTeamGrants(Array.isArray(res.teamGrants) ? res.teamGrants : []);
        setInvites(Array.isArray(res.invites) ? res.invites : []);
      } catch (err) {
        setLoadErr(formatApiError(err, '加载授权信息失败'));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [channelId, effectiveMerchantId, isOperatorMode],
  );

  useEffect(() => {
    if (!props.open || !props.channel) return;
    const preferred: AccessTab =
      props.initialTab ??
      (props.channel.visibility === 'invite' ? 'invite' : 'team');
    setTab(preferred);
    setTargetIdentifier('');
    setGrantNote('');
    setGrantErr('');
    setInviteCountStr('1');
    setInviteMaxUsesStr('10');
    setInviteExpiryDays(30);
    setInviteNote('');
    setInviteErr('');
    setMintedCodes([]);
    void loadAccess(false);
  }, [props.open, props.channel, props.initialTab, loadAccess]);

  const handleAddGrant = async (e: FormEvent) => {
    e.preventDefault();
    if (!channelId) return;
    setGrantErr('');
    const trimmed = targetIdentifier.trim();
    if (!trimmed) {
      setGrantErr('请输入精确用户名、用户 ID 或钱包 ID');
      return;
    }
    setAddingGrant(true);
    try {
      const grantPayload = {
        targetIdentifier: trimmed,
        ...(grantNote.trim() ? { note: grantNote.trim() } : {}),
      };
      if (isOperatorMode) {
        await api.addChannelTeamGrant(channelId, grantPayload);
      } else {
        await api.addMyMerchantTeamGrant(
          channelId,
          grantPayload,
          effectiveMerchantId,
        );
      }
      setTargetIdentifier('');
      setGrantNote('');
      props.onToast('已添加团队白名单授权', 'success');
      await loadAccess(true);
    } catch (err) {
      setGrantErr(formatApiError(err, '添加授权失败'));
    } finally {
      setAddingGrant(false);
    }
  };

  const handleDeleteGrant = async (grantId: string) => {
    if (!channelId) return;
    setDeletingGrantId(grantId);
    try {
      if (isOperatorMode) {
        await api.deleteChannelTeamGrant(channelId, grantId);
      } else {
        await api.deleteMyMerchantTeamGrant(
          channelId,
          grantId,
          effectiveMerchantId,
        );
      }
      props.onToast('已移除授权', 'info');
      await loadAccess(true);
    } catch (err) {
      props.onToast(formatApiError(err, '移除授权失败'), 'error');
    } finally {
      setDeletingGrantId(null);
    }
  };

  const handleCreateInvites = async (e: FormEvent) => {
    e.preventDefault();
    if (!channelId) return;
    setInviteErr('');
    const count = Number(inviteCountStr.trim() || '1');
    const maxUses = Number(inviteMaxUsesStr.trim() || '1');
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      setInviteErr('生成张数需为 1–50 的整数');
      return;
    }
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10_000) {
      setInviteErr('可用人数上限需为 1–10,000 的整数');
      return;
    }
    setCreatingInvites(true);
    try {
      const invitePayload = {
        count,
        maxUses,
        expiresInDays: inviteExpiryDays,
        ...(inviteNote.trim() ? { note: inviteNote.trim() } : {}),
      };
      const res = isOperatorMode
        ? await api.createChannelInvites(channelId, invitePayload)
        : await api.createMyMerchantChannelInvites(
            channelId,
            invitePayload,
            effectiveMerchantId,
          );
      const codes = (res.invites ?? []).map((inv) => inv.code);
      setMintedCodes(codes);
      setInviteNote('');
      props.onToast(`已生成 ${codes.length} 张渠道邀请码`, 'success');
      await loadAccess(true);
    } catch (err) {
      setInviteErr(formatApiError(err, '生成邀请码失败'));
    } finally {
      setCreatingInvites(false);
    }
  };

  const handleToggleInvite = async (inv: ChannelInviteView, enabled: boolean) => {
    if (!channelId) return;
    setBusyInviteId(inv.id);
    try {
      if (isOperatorMode) {
        await api.updateChannelInvite(channelId, inv.id, { enabled });
      } else {
        await api.updateMyMerchantChannelInvite(
          channelId,
          inv.id,
          { enabled },
          effectiveMerchantId,
        );
      }
      props.onToast(
        enabled ? `已启用 ${inv.code}` : `已停用 ${inv.code}`,
        'info',
      );
      await loadAccess(true);
    } catch (err) {
      props.onToast(formatApiError(err, '更新失败'), 'error');
    } finally {
      setBusyInviteId(null);
    }
  };

  const handleDeleteInvite = async (inv: ChannelInviteView) => {
    if (!channelId) return;
    setBusyInviteId(inv.id);
    try {
      if (isOperatorMode) {
        await api.deleteChannelInvite(channelId, inv.id);
      } else {
        await api.deleteMyMerchantChannelInvite(
          channelId,
          inv.id,
          effectiveMerchantId,
        );
      }
      props.onToast(`已删除 ${inv.code}`, 'info');
      await loadAccess(true);
    } catch (err) {
      props.onToast(formatApiError(err, '删除失败'), 'error');
    } finally {
      setBusyInviteId(null);
    }
  };

  const copyText = async (text: string, key: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(key);
      props.onToast(msg, 'success');
      window.setTimeout(
        () => setCopiedId((prev) => (prev === key ? null : prev)),
        1800,
      );
    } catch {
      props.onToast('复制失败，请手动复制', 'error');
    }
  };

  const vis = props.channel?.visibility ?? 'public';

  return (
    <Modal
      open={props.open}
      title={`可见范围授权 · ${props.channel?.name ?? ''}`}
      onClose={props.onClose}
    >
      <div style={{ marginBottom: 14 }}>
        <SegmentedControl<AccessTab>
          fullWidth
          value={tab}
          onChange={setTab}
          ariaLabel="授权方式切换"
          options={[
            {
              value: 'team',
              label: `团队白名单（${teamGrants.length}）`,
            },
            {
              value: 'invite',
              label: `渠道邀请码（${invites.length}）`,
            },
          ]}
        />
      </div>

      {vis !== 'team' && vis !== 'invite' && (
        <div className="inline-warn-note" style={{ marginTop: 0, marginBottom: 14 }}>
          <span>
            当前渠道可见范围为「{vis === 'private' ? '私有' : '公开'}」，编辑渠道切为「团队」或「凭邀请」后对应授权生效。
          </span>
        </div>
      )}

      {loadErr && (
        <div className="inline-error-bar">
          <span>{loadErr}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void loadAccess(false)}
          >
            重试
          </button>
        </div>
      )}

      {tab === 'team' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form onSubmit={handleAddGrant}>
            <div className="form-grid">
              <div className="form-field">
                <label className="form-label" htmlFor="cg-target">
                  目标账号或钱包标识
                </label>
                <input
                  id="cg-target"
                  className="input mono"
                  value={targetIdentifier}
                  onChange={(e) => setTargetIdentifier(e.target.value)}
                  placeholder="精确用户名 / usr_... / mbr_..."
                  maxLength={80}
                  required
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="cg-note">
                  备注（可选）
                </label>
                <div className="input-row stack-mobile">
                  <input
                    id="cg-note"
                    className="input"
                    value={grantNote}
                    onChange={(e) => setGrantNote(e.target.value)}
                    placeholder="例如：合作团队成员"
                    maxLength={120}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    style={{ height: 40, flexShrink: 0 }}
                    disabled={addingGrant}
                  >
                    {addingGrant ? (
                      <span className="spinner" />
                    ) : (
                      <Plus size={14} strokeWidth={2} />
                    )}
                    添加授权
                  </button>
                </div>
              </div>
            </div>
            {grantErr && (
              <div className="field-error" style={{ marginTop: 8 }}>
                {grantErr}
              </div>
            )}
          </form>

          {loading ? (
            <div className="skeleton" style={{ height: 108 }} />
          ) : teamGrants.length === 0 ? (
            <div className="empty-state" style={{ padding: '28px 14px' }}>
              <Users size={26} strokeWidth={1.5} color="var(--meta)" />
              <span>尚未添加团队白名单成员</span>
            </div>
          ) : (
            <div className="adj-history-list tabular">
              {teamGrants.map((g) => {
                const masked = g.targetMasked || g.id;
                return (
                  <div
                    key={g.id}
                    className="adj-history-item"
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <code
                          className="mono"
                          style={{ fontWeight: 600, wordBreak: 'break-all' }}
                        >
                          {masked}
                        </code>
                        {g.targetType && (
                          <span className="pill pill-neutral pill-xs">
                            {g.targetType === 'wallet' ? '钱包' : '账号'}
                          </span>
                        )}
                      </div>
                      <div className="adj-history-sub" style={{ marginTop: 2 }}>
                        {formatTimeShort(g.createdAt)}
                        {g.note ? ` · ${g.note}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ color: 'var(--danger)', flexShrink: 0 }}
                      disabled={deletingGrantId === g.id}
                      onClick={() => void handleDeleteGrant(g.id)}
                    >
                      <Trash2 size={13} strokeWidth={1.7} />
                      移除
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form onSubmit={handleCreateInvites}>
            <div className="form-grid">
              <div className="form-field">
                <label className="form-label" htmlFor="ci-max-uses">
                  单码可用人数上限
                </label>
                <input
                  id="ci-max-uses"
                  className="input tabular"
                  type="number"
                  min={1}
                  max={10000}
                  value={inviteMaxUsesStr}
                  onChange={(e) => setInviteMaxUsesStr(e.target.value)}
                  required
                />
                <div className="chip-row" style={{ marginTop: 4 }}>
                  {INVITE_USES_CHIPS.map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={`chip tabular ${inviteMaxUsesStr === String(n) ? 'selected' : ''}`}
                      style={{ height: 24, fontSize: 11.5 }}
                      onClick={() => setInviteMaxUsesStr(String(n))}
                    >
                      {n} 人
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="ci-count">
                  生成张数（1–50）
                </label>
                <input
                  id="ci-count"
                  className="input tabular"
                  type="number"
                  min={1}
                  max={50}
                  value={inviteCountStr}
                  onChange={(e) => setInviteCountStr(e.target.value)}
                  required
                />
              </div>

              <div className="form-field full">
                <label className="form-label">有效天数</label>
                <div className="chip-row">
                  {INVITE_EXPIRY_CHIPS.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      className={`chip ${inviteExpiryDays === opt.days ? 'selected' : ''}`}
                      style={{ height: 27, fontSize: 12 }}
                      onClick={() => setInviteExpiryDays(opt.days)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-field full">
                <div className="input-row stack-mobile">
                  <input
                    className="input"
                    value={inviteNote}
                    onChange={(e) => setInviteNote(e.target.value)}
                    placeholder="备注（可选，如：内测群专属）"
                    maxLength={120}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    style={{ height: 40, flexShrink: 0 }}
                    disabled={creatingInvites}
                  >
                    {creatingInvites ? (
                      <span className="spinner" />
                    ) : (
                      <Plus size={14} strokeWidth={2} />
                    )}
                    生成邀请码
                  </button>
                </div>
              </div>
            </div>
            {inviteErr && (
              <div className="field-error" style={{ marginTop: 8 }}>
                {inviteErr}
              </div>
            )}
          </form>

          {mintedCodes.length > 0 && (
            <div className="minted-key-banner" style={{ marginBottom: 0 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13 }}>
                  已生成渠道邀请码
                </div>
                <div
                  className="mono"
                  style={{ fontSize: 12, marginTop: 3, wordBreak: 'break-all' }}
                >
                  {mintedCodes.join('  ·  ')}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() =>
                  void copyText(
                    mintedCodes.join('\n'),
                    'minted-batch',
                    '邀请码已复制',
                  )
                }
              >
                {copiedId === 'minted-batch' ? (
                  <Check size={13} strokeWidth={2} />
                ) : (
                  <Copy size={13} strokeWidth={1.7} />
                )}
                复制全部
              </button>
            </div>
          )}

          {loading ? (
            <div className="skeleton" style={{ height: 108 }} />
          ) : invites.length === 0 ? (
            <div className="empty-state" style={{ padding: '28px 14px' }}>
              <KeyRound size={26} strokeWidth={1.5} color="var(--meta)" />
              <span>尚未生成渠道邀请码</span>
            </div>
          ) : (
            <div className="adj-history-list tabular">
              {invites.map((inv) => {
                const expiryText = formatExpiryLabel(inv.expiresAt);
                const exhausted = inv.usedCount >= inv.maxUses;
                const inactive =
                  !inv.enabled || exhausted || expiryText === '已过期';
                return (
                  <div
                    key={inv.id}
                    className="adj-history-item"
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      opacity: inactive ? 0.62 : 1,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <code
                          className="mono"
                          style={{ fontWeight: 600, wordBreak: 'break-all' }}
                        >
                          {inv.code}
                        </code>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          style={{ width: 25, height: 25 }}
                          onClick={() =>
                            void copyText(
                              inv.code,
                              inv.id,
                              `已复制 ${inv.code}`,
                            )
                          }
                          aria-label={`复制 ${inv.code}`}
                        >
                          {copiedId === inv.id ? (
                            <Check size={13} strokeWidth={2} />
                          ) : (
                            <Copy size={13} strokeWidth={1.7} />
                          )}
                        </button>
                      </div>
                      <div className="adj-history-sub" style={{ marginTop: 2 }}>
                        已兑 {inv.usedCount}/{inv.maxUses}
                        {' · '}
                        {expiryText || '永不过期'}
                        {inv.note ? ` · ${inv.note}` : ''}
                      </div>
                    </div>

                    <div className="flex-inline-wrap" style={{ gap: 6, flexShrink: 0 }}>
                      <ToggleSwitch
                        checked={inv.enabled}
                        disabled={busyInviteId === inv.id}
                        onChange={(val) => void handleToggleInvite(inv, val)}
                        ariaLabel={`启停邀请码 ${inv.code}`}
                      />
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        disabled={busyInviteId === inv.id}
                        onClick={() => void handleDeleteInvite(inv)}
                        aria-label={`删除 ${inv.code}`}
                      >
                        <Trash2 size={14} strokeWidth={1.65} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
