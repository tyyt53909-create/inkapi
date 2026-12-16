import {
  Edit3,
  KeyRound,
  LogOut,
  Plus,
  ShieldOff,
  Trash2,
  Users,
} from 'lucide-react';
import type { UserView } from '../../api';
import { ToggleSwitch } from '../../components/UiPrimitives';
import { formatTimeShort } from '../../utils/format';

export interface UsersSectionProps {
  users: UserView[];
  loading: boolean;
  usersError: string;
  isMobile: boolean;
  currentUserId?: string | null;
  togglingUserId: string | null;
  memberNameMap: Map<string, string>;
  onRetry: () => void;
  onOpenCreateUser: () => void;
  onOpenEditUser: (user: UserView) => void;
  onOpenResetPassword: (user: UserView) => void;
  onResetUserTotp: (user: UserView) => void;
  onRevokeUser: (user: UserView) => void;
  onDeleteUser: (user: UserView) => void;
  onToggleUserStatus: (user: UserView, enable: boolean) => void;
}

export function UsersSection(props: UsersSectionProps) {
  const {
    users,
    loading,
    usersError,
    isMobile,
    currentUserId,
    togglingUserId,
    memberNameMap,
  } = props;

  if (loading && users.length === 0 && !usersError) {
    return <div className="skeleton" style={{ height: 180 }} />;
  }

  if (usersError) {
    return (
      <div className="empty-state">
        <Users size={30} strokeWidth={1.5} color="var(--meta)" />
        <span>账号服务暂不可用</span>
        <span className="stat-meta" style={{ margin: 0 }}>
          {usersError}
        </span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={props.onRetry}
        >
          重试
        </button>
      </div>
    );
  }

  if (users.length === 0) {
    return (
      <div className="empty-state">
        <Users size={30} strokeWidth={1.5} color="var(--meta)" />
        <span>暂无账号记录</span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={props.onOpenCreateUser}
        >
          <Plus size={14} strokeWidth={2} />
          新建第一个账号
        </button>
      </div>
    );
  }

  if (!isMobile) {
    return (
      <div className="table-wrap desktop-only-table">
        <table className="data-table">
          <thead>
            <tr>
              <th>账号</th>
              <th>角色</th>
              <th>绑定钱包</th>
              <th>最近登录</th>
              <th>状态</th>
              <th style={{ textAlign: 'right' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const isSelf = Boolean(currentUserId && u.id === currentUserId);
              const isBootstrapAdmin = u.username.toLowerCase() === 'admin';
              const walletLabel =
                u.walletName ||
                (u.walletMemberId
                  ? (memberNameMap.get(u.walletMemberId) ?? u.walletMemberId)
                  : '');
              return (
                <tr
                  key={u.id}
                  className={u.status === 'disabled' ? 'row-disabled' : ''}
                >
                  <td>
                    <div className="flex-inline-wrap">
                      <span style={{ fontWeight: 600 }}>
                        {u.displayName || u.username}
                      </span>
                      <span
                        className="mono"
                        style={{ fontSize: 12, color: 'var(--muted)' }}
                      >
                        @{u.username}
                      </span>
                      {u.mustChangePassword && (
                        <span className="pill pill-warn pill-xs">待改密</span>
                      )}
                    </div>
                  </td>
                  <td>
                    <span
                      className={`pill pill-xs ${
                        u.role === 'operator' ? 'pill-accent' : 'pill-neutral'
                      }`}
                    >
                      {u.role === 'operator' ? '运营方' : '普通用户'}
                    </span>
                  </td>
                  <td
                    style={{
                      color: walletLabel ? 'var(--fg-2)' : 'var(--meta)',
                    }}
                  >
                    {walletLabel || '未绑定'}
                  </td>
                  <td
                    className="tabular"
                    style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}
                  >
                    {u.lastLoginAt ? formatTimeShort(u.lastLoginAt) : '从未登录'}
                  </td>
                  <td>
                    <span
                      className={`pill ${
                        u.status === 'active' ? 'pill-success' : 'pill-neutral'
                      }`}
                    >
                      {u.status === 'active' && <span className="pill-dot" />}
                      {u.status === 'active' ? '正常' : '已禁用'}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <div className="table-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        onClick={() => props.onOpenEditUser(u)}
                        title="编辑账号"
                        aria-label={`编辑 ${u.username}`}
                      >
                        <Edit3 size={15} strokeWidth={1.65} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        onClick={() => props.onOpenResetPassword(u)}
                        title="重置密码"
                        aria-label={`重置 ${u.username} 密码`}
                      >
                        <KeyRound size={15} strokeWidth={1.65} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        onClick={() => props.onResetUserTotp(u)}
                        title="重置两步验证"
                        aria-label={`重置 ${u.username} 两步验证`}
                      >
                        <ShieldOff size={15} strokeWidth={1.65} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        onClick={() => props.onRevokeUser(u)}
                        title="强制下线"
                        aria-label={`强制下线 ${u.username}`}
                      >
                        <LogOut size={15} strokeWidth={1.65} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        onClick={() => props.onDeleteUser(u)}
                        disabled={isSelf || isBootstrapAdmin}
                        title={
                          isSelf || isBootstrapAdmin
                            ? '当前或引导管理员账号不可删除'
                            : '删除账号'
                        }
                        aria-label={`删除 ${u.username}`}
                      >
                        <Trash2 size={15} strokeWidth={1.65} />
                      </button>
                      <ToggleSwitch
                        checked={u.status === 'active'}
                        disabled={
                          togglingUserId === u.id || isSelf || isBootstrapAdmin
                        }
                        onChange={(val) => props.onToggleUserStatus(u, val)}
                        ariaLabel={`启用或禁用 ${u.username}`}
                      />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="mobile-card-list">
      {users.map((u) => {
        const isSelf = Boolean(currentUserId && u.id === currentUserId);
        const isBootstrapAdmin = u.username.toLowerCase() === 'admin';
        const walletLabel =
          u.walletName ||
          (u.walletMemberId
            ? (memberNameMap.get(u.walletMemberId) ?? u.walletMemberId)
            : '');
        return (
          <div
            key={u.id}
            className="mobile-entity-card"
            style={u.status === 'disabled' ? { opacity: 0.65 } : undefined}
          >
            <div className="mobile-entity-top">
              <div className="flex-inline-wrap">
                <span style={{ fontWeight: 600 }}>
                  {u.displayName || u.username}
                </span>
                <span
                  className="mono"
                  style={{ fontSize: 12, color: 'var(--muted)' }}
                >
                  @{u.username}
                </span>
                <span
                  className={`pill pill-xs ${
                    u.role === 'operator' ? 'pill-accent' : 'pill-neutral'
                  }`}
                >
                  {u.role === 'operator' ? '运营方' : '普通用户'}
                </span>
                {u.mustChangePassword && (
                  <span className="pill pill-warn pill-xs">待改密</span>
                )}
              </div>
              <span
                className={`pill ${
                  u.status === 'active' ? 'pill-success' : 'pill-neutral'
                }`}
              >
                {u.status === 'active' && <span className="pill-dot" />}
                {u.status === 'active' ? '正常' : '已禁用'}
              </span>
            </div>

            <div className="mobile-entity-meta tabular">
              <span>钱包：{walletLabel || '未绑定'}</span>
              <span>
                最近登录：
                {u.lastLoginAt ? formatTimeShort(u.lastLoginAt) : '从未登录'}
              </span>
            </div>

            <div className="mobile-entity-actions">
              <div className="mobile-entity-btn-group">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => props.onOpenEditUser(u)}
                >
                  <Edit3 size={13} strokeWidth={1.7} />
                  编辑
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => props.onOpenResetPassword(u)}
                >
                  <KeyRound size={13} strokeWidth={1.7} />
                  改密
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => props.onResetUserTotp(u)}
                >
                  <ShieldOff size={13} strokeWidth={1.7} />
                  重置 2FA
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => props.onRevokeUser(u)}
                >
                  <LogOut size={13} strokeWidth={1.7} />
                  下线
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => props.onDeleteUser(u)}
                  disabled={isSelf || isBootstrapAdmin}
                  aria-label={`删除 ${u.username}`}
                >
                  <Trash2 size={13} strokeWidth={1.7} />
                  删除
                </button>
              </div>
              <ToggleSwitch
                checked={u.status === 'active'}
                disabled={
                  togglingUserId === u.id || isSelf || isBootstrapAdmin
                }
                onChange={(val) => props.onToggleUserStatus(u, val)}
                ariaLabel={`启用或禁用 ${u.username}`}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
