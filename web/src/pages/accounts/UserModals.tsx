import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  type CreateUserWalletPayload,
  type MemberView,
  type UpdateUserPayload,
  type UserRole,
  type UserView,
} from '../../api';
import {
  ConfirmDialog,
  Modal,
  SegmentedControl,
} from '../../components/UiPrimitives';

type WalletBindMode = 'new' | 'existing';

const WALLET_MODE_OPTIONS: Array<{ value: WalletBindMode; label: string }> = [
  { value: 'new', label: '新建钱包' },
  { value: 'existing', label: '绑定已有钱包' },
];

export interface UserModalsProps {
  members: MemberView[];
  currentUserId?: string | null;
  createUserOpen: boolean;
  onCloseCreateUser: () => void;
  editingUser: UserView | null;
  onCloseEditUser: () => void;
  resetPwdUser: UserView | null;
  onCloseResetPwd: () => void;
  revokingUser: UserView | null;
  onCloseRevokeUser: () => void;
  resettingTotpUser: UserView | null;
  onCloseResetTotp: () => void;
  deletingUser: UserView | null;
  onCloseDeleteUser: () => void;
  onReloadAll: () => void;
  onReloadMembers: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function UserModals(props: UserModalsProps) {
  const {
    members,
    currentUserId,
    createUserOpen,
    editingUser,
    resetPwdUser,
    revokingUser,
    deletingUser,
    resettingTotpUser,
  } = props;

  // Create user modal state
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showNewPwd, setShowNewPwd] = useState(false);
  const [newRole, setNewRole] = useState<UserRole>('user');
  const [walletMode, setWalletMode] = useState<WalletBindMode>('new');
  const [newWalletName, setNewWalletName] = useState('');
  const [newWalletLimitStr, setNewWalletLimitStr] = useState('');
  const [existingMemberId, setExistingMemberId] = useState('');
  const [creatingUser, setCreatingUser] = useState(false);
  const [createUserErr, setCreateUserErr] = useState('');

  useEffect(() => {
    if (createUserOpen) {
      setNewUsername('');
      setNewDisplayName('');
      setNewPassword('');
      setShowNewPwd(false);
      setNewRole('user');
      setWalletMode('new');
      setNewWalletName('');
      setNewWalletLimitStr('');
      setExistingMemberId(members[0]?.id ?? '');
      setCreateUserErr('');
    }
  }, [createUserOpen, members]);

  // Edit user modal state
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('user');
  const [editWalletMemberId, setEditWalletMemberId] = useState('');
  const [savingUser, setSavingUser] = useState(false);
  const [editUserErr, setEditUserErr] = useState('');

  useEffect(() => {
    if (editingUser) {
      setEditDisplayName(editingUser.displayName);
      setEditRole(editingUser.role);
      setEditWalletMemberId(editingUser.walletMemberId ?? '');
      setEditUserErr('');
    }
  }, [editingUser]);

  // Reset password modal state
  const [resetPwdValue, setResetPwdValue] = useState('');
  const [showResetPwd, setShowResetPwd] = useState(false);
  const [resettingPwd, setResettingPwd] = useState(false);
  const [resetPwdErr, setResetPwdErr] = useState('');

  useEffect(() => {
    if (resetPwdUser) {
      setResetPwdValue('');
      setShowResetPwd(false);
      setResetPwdErr('');
    }
  }, [resetPwdUser]);

  // Confirm dialogs busy states
  const [revokingBusy, setRevokingBusy] = useState(false);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [resettingTotpBusy, setResettingTotpBusy] = useState(false);

  const handleCreateUser = async (e: FormEvent) => {
    e.preventDefault();
    setCreateUserErr('');
    const username = newUsername.trim();
    if (!username) {
      setCreateUserErr('请输入用户名');
      return;
    }
    if (/\s/.test(username) || username.length > 64) {
      setCreateUserErr('用户名不能包含空格，且长度不超过 64 个字符');
      return;
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      setCreateUserErr('密码长度需为 6–128 位');
      return;
    }

    let wallet: CreateUserWalletPayload;
    if (walletMode === 'existing') {
      if (!existingMemberId) {
        setCreateUserErr('请选择一个已有钱包，或切换为新建钱包');
        return;
      }
      wallet = { mode: 'existing', memberId: existingMemberId };
    } else {
      let totalCostLimitCny: number | null | undefined = undefined;
      if (newWalletLimitStr.trim()) {
        const val = Number(newWalletLimitStr.trim());
        if (!Number.isFinite(val) || val < 0 || val > 10_000_000) {
          setCreateUserErr('初始总额度需为 0–10,000,000 之间的数字，或留空不限');
          return;
        }
        totalCostLimitCny = Math.round(val * 100) / 100;
      }
      wallet = {
        mode: 'new',
        ...(newWalletName.trim() ? { name: newWalletName.trim() } : {}),
        ...(totalCostLimitCny !== undefined ? { totalCostLimitCny } : {}),
      };
    }

    setCreatingUser(true);
    try {
      await api.createUser({
        username,
        ...(newDisplayName.trim() ? { displayName: newDisplayName.trim() } : {}),
        password: newPassword,
        role: newRole,
        wallet,
      });
      props.onToast(`已创建账号 @${username}`, 'success');
      props.onCloseCreateUser();
      props.onReloadAll();
      if (walletMode === 'new') {
        props.onReloadMembers();
      }
    } catch (err) {
      setCreateUserErr(err instanceof Error ? err.message : '创建失败');
    } finally {
      setCreatingUser(false);
    }
  };

  const handleSaveUser = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setEditUserErr('');
    setSavingUser(true);
    try {
      const payload: UpdateUserPayload = {
        displayName: editDisplayName.trim(),
        walletMemberId: editWalletMemberId || null,
        ...(editRole !== editingUser.role ? { role: editRole } : {}),
      };
      await api.updateUser(editingUser.id, payload);
      props.onToast(`已更新账号 @${editingUser.username}`, 'success');
      props.onCloseEditUser();
      props.onReloadAll();
    } catch (err) {
      setEditUserErr(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingUser(false);
    }
  };

  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!resetPwdUser) return;
    setResetPwdErr('');
    if (resetPwdValue.length < 6 || resetPwdValue.length > 128) {
      setResetPwdErr('新密码长度需为 6–128 位');
      return;
    }
    setResettingPwd(true);
    try {
      await api.resetUserPassword(resetPwdUser.id, resetPwdValue);
      props.onToast(`已重置 @${resetPwdUser.username} 的密码`, 'success');
      props.onCloseResetPwd();
      props.onReloadAll();
    } catch (err) {
      setResetPwdErr(err instanceof Error ? err.message : '重置失败');
    } finally {
      setResettingPwd(false);
    }
  };

  const handleRevokeSessionsConfirm = async () => {
    if (!revokingUser) return;
    setRevokingBusy(true);
    try {
      await api.revokeUserSessions(revokingUser.id);
      props.onToast(`已强制下线 @${revokingUser.username}`, 'info');
      props.onCloseRevokeUser();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setRevokingBusy(false);
    }
  };

  const handleResetTotpConfirm = async () => {
    if (!resettingTotpUser) return;
    setResettingTotpBusy(true);
    try {
      const res = await api.resetUserTotp(resettingTotpUser.id);
      props.onToast(
        res.wasEnabled
          ? `已重置 @${resettingTotpUser.username} 的两步验证`
          : `@${resettingTotpUser.username} 未开启两步验证，无需重置`,
        'info',
      );
      props.onCloseResetTotp();
      props.onReloadAll();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setResettingTotpBusy(false);
    }
  };

  const handleDeleteUserConfirm = async () => {
    if (!deletingUser) return;
    setDeletingBusy(true);
    try {
      await api.deleteUser(deletingUser.id);
      props.onToast(`已删除账号 @${deletingUser.username}`, 'info');
      props.onCloseDeleteUser();
      props.onReloadAll();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '删除失败', 'error');
    } finally {
      setDeletingBusy(false);
    }
  };

  return (
    <>
      <Modal
        open={createUserOpen}
        title="新建账号"
        onClose={props.onCloseCreateUser}
      >
        <form onSubmit={handleCreateUser}>
          <div className="form-grid">
            <div className="form-field">
              <label className="form-label" htmlFor="cu-username">
                用户名
              </label>
              <input
                id="cu-username"
                className="input mono"
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                placeholder="例如：alice"
                maxLength={64}
                autoFocus
                required
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="cu-display-name">
                显示名称（可选）
              </label>
              <input
                id="cu-display-name"
                className="input"
                value={newDisplayName}
                onChange={(e) => setNewDisplayName(e.target.value)}
                placeholder="例如：Alice"
                maxLength={64}
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="cu-password">
                初始密码
              </label>
              <div className="input-with-action">
                <input
                  id="cu-password"
                  className="input"
                  type={showNewPwd ? 'text' : 'password'}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="至少 6 位"
                  minLength={6}
                  maxLength={128}
                  required
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-icon input-action-btn"
                  onClick={() => setShowNewPwd((v) => !v)}
                  aria-label={showNewPwd ? '隐藏密码' : '显示密码'}
                >
                  {showNewPwd ? (
                    <EyeOff size={15} strokeWidth={1.65} />
                  ) : (
                    <Eye size={15} strokeWidth={1.65} />
                  )}
                </button>
              </div>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="cu-role">
                角色
              </label>
              <select
                id="cu-role"
                className="select"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value as UserRole)}
              >
                <option value="user">普通用户</option>
                <option value="operator">运营方</option>
              </select>
            </div>

            <div className="form-field full">
              <span className="form-label">绑定钱包</span>
              <div className="wallet-mode-panel">
                <div>
                  <SegmentedControl
                    options={WALLET_MODE_OPTIONS}
                    value={walletMode}
                    ariaLabel="钱包绑定方式"
                    onChange={(next) => {
                      setWalletMode(next);
                      if (
                        next === 'existing' &&
                        !existingMemberId &&
                        members.length > 0
                      ) {
                        setExistingMemberId(members[0]!.id);
                      }
                    }}
                  />
                </div>

                {walletMode === 'new' ? (
                  <div className="form-grid">
                    <div className="form-field">
                      <label className="form-label" htmlFor="cu-wallet-name">
                        钱包名称（可选）
                      </label>
                      <input
                        id="cu-wallet-name"
                        className="input"
                        value={newWalletName}
                        onChange={(e) => setNewWalletName(e.target.value)}
                        placeholder="留空默认使用用户名"
                        maxLength={80}
                      />
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="cu-wallet-limit">
                        初始总额度（¥，可选）
                      </label>
                      <input
                        id="cu-wallet-limit"
                        className="input tabular"
                        type="number"
                        step="any"
                        min={0}
                        max={10000000}
                        value={newWalletLimitStr}
                        onChange={(e) => setNewWalletLimitStr(e.target.value)}
                        placeholder="留空不限额"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="form-field">
                    <label className="form-label" htmlFor="cu-existing-wallet">
                      选择已有钱包
                    </label>
                    {members.length === 0 ? (
                      <div className="stat-meta" style={{ margin: 0 }}>
                        暂无可用钱包，请切换为「新建钱包」
                      </div>
                    ) : (
                      <select
                        id="cu-existing-wallet"
                        className="select"
                        value={existingMemberId}
                        onChange={(e) => setExistingMemberId(e.target.value)}
                      >
                        {members.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                            {m.totalCostLimitCny !== null
                              ? `（限额 ¥${m.totalCostLimitCny}）`
                              : '（不限额）'}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {createUserErr && (
            <div className="field-error" style={{ marginTop: 12 }}>
              {createUserErr}
            </div>
          )}

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseCreateUser}
              disabled={creatingUser}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={creatingUser}
            >
              {creatingUser && <span className="spinner" />}
              创建账号
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(editingUser)}
        title={`编辑账号 · @${editingUser?.username ?? ''}`}
        onClose={props.onCloseEditUser}
        size="sm"
      >
        <form onSubmit={handleSaveUser}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="form-field">
              <label className="form-label" htmlFor="eu-display-name">
                显示名称
              </label>
              <input
                id="eu-display-name"
                className="input"
                value={editDisplayName}
                onChange={(e) => setEditDisplayName(e.target.value)}
                placeholder="输入显示名称"
                maxLength={64}
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="eu-role">
                角色
              </label>
              <select
                id="eu-role"
                className="select"
                value={editRole}
                onChange={(e) => setEditRole(e.target.value as UserRole)}
                disabled={
                  editingUser?.username.toLowerCase() === 'admin' ||
                  Boolean(currentUserId && editingUser?.id === currentUserId)
                }
              >
                <option value="user">普通用户</option>
                <option value="operator">运营方</option>
              </select>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="eu-wallet">
                绑定钱包
              </label>
              <select
                id="eu-wallet"
                className="select"
                value={editWalletMemberId}
                onChange={(e) => setEditWalletMemberId(e.target.value)}
              >
                <option value="">不绑定钱包</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
                {editWalletMemberId &&
                  !members.some((m) => m.id === editWalletMemberId) && (
                    <option value={editWalletMemberId}>
                      {editingUser?.walletName || editWalletMemberId}
                    </option>
                  )}
              </select>
            </div>
          </div>

          {editUserErr && (
            <div className="field-error" style={{ marginTop: 12 }}>
              {editUserErr}
            </div>
          )}

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseEditUser}
              disabled={savingUser}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={savingUser}
            >
              {savingUser && <span className="spinner" />}
              保存修改
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(resetPwdUser)}
        title={`重置密码 · @${resetPwdUser?.username ?? ''}`}
        onClose={props.onCloseResetPwd}
        size="sm"
      >
        <form onSubmit={handleResetPassword}>
          <div className="form-field">
            <label className="form-label" htmlFor="rp-new-password">
              新密码
            </label>
            <div className="input-with-action">
              <input
                id="rp-new-password"
                className="input"
                type={showResetPwd ? 'text' : 'password'}
                value={resetPwdValue}
                onChange={(e) => setResetPwdValue(e.target.value)}
                placeholder="至少 6 位，重置后将吊销现有会话"
                minLength={6}
                maxLength={128}
                autoFocus
                required
              />
              <button
                type="button"
                className="btn btn-ghost btn-icon input-action-btn"
                onClick={() => setShowResetPwd((v) => !v)}
                aria-label={showResetPwd ? '隐藏密码' : '显示密码'}
              >
                {showResetPwd ? (
                  <EyeOff size={15} strokeWidth={1.65} />
                ) : (
                  <Eye size={15} strokeWidth={1.65} />
                )}
              </button>
            </div>
          </div>

          {resetPwdErr && (
            <div className="field-error" style={{ marginTop: 10 }}>
              {resetPwdErr}
            </div>
          )}

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseResetPwd}
              disabled={resettingPwd}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={resettingPwd}
            >
              {resettingPwd && <span className="spinner" />}
              确认重置
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(revokingUser)}
        title="强制下线"
        message={
          revokingUser && currentUserId && revokingUser.id === currentUserId
            ? '确认吊销您当前账号的全部登录会话吗？执行后当前浏览器也需重新登录。'
            : `确认吊销「${revokingUser?.displayName || revokingUser?.username || ''}」的全部登录会话吗？对方需要重新登录。`
        }
        confirmLabel="强制下线"
        busy={revokingBusy}
        onConfirm={() => void handleRevokeSessionsConfirm()}
        onClose={props.onCloseRevokeUser}
      />

      <ConfirmDialog
        open={Boolean(resettingTotpUser)}
        title="重置两步验证"
        message={`确认清除「${resettingTotpUser?.displayName || resettingTotpUser?.username || ''}」(@${resettingTotpUser?.username ?? ''}) 的两步验证绑定吗？对方下次可直接用密码登录，建议提醒其重新绑定。`}
        confirmLabel="重置 2FA"
        busy={resettingTotpBusy}
        onConfirm={() => void handleResetTotpConfirm()}
        onClose={props.onCloseResetTotp}
      />

      <ConfirmDialog
        open={Boolean(deletingUser)}
        title="删除账号"
        message={`确认删除账号「${deletingUser?.displayName || deletingUser?.username || ''}」(@${deletingUser?.username ?? ''}) 吗？此操作不可撤销。`}
        confirmLabel="删除"
        danger
        busy={deletingBusy}
        onConfirm={() => void handleDeleteUserConfirm()}
        onClose={props.onCloseDeleteUser}
      />
    </>
  );
}
