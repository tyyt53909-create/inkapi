import { useSingleMerchant } from '../single-merchant';
import { FileSpreadsheet, Plus, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  formatApiError,
  type AdminMerchantApplicationView,
  type CreditsSettings,
  type FeatureFlagsSettings,
  type MemberView,
  type MerchantLeaderboardItemView,
  type MerchantView,
  type RedeemCodeView,
  type UserView,
} from '../api';
import { ReconciliationExportModal } from '../components/ReconciliationExportModal';
import { OperatorPaymentsTab } from '../components/payments/OperatorPaymentsTab';
import { SegmentedControl } from '../components/UiPrimitives';
import { useIsMobile } from '../hooks/useIsMobile';
import { useI18n } from '../i18n';
import {
  DEFAULT_CREDITS_SETTINGS,
  formatCommissionPercent,
} from '../utils/format';
import { AccountsModals } from './accounts/AccountsModals';
import {
  MerchantsSection,
  type AppFilterStatus,
  type LeaderboardDays,
  type MerchantsPanelView,
} from './accounts/MerchantsSection';
import { RedeemCodesSection } from './accounts/RedeemCodesSection';
import { SecurityAuditSection } from './accounts/SecurityAuditSection';
import { UserModals } from './accounts/UserModals';
import { UsersSection } from './accounts/UsersSection';

export type AccountsSubTab = 'users' | 'merchants' | 'codes' | 'payments' | 'audit';

export function AccountsPage(props: {
  members: MemberView[];
  credits?: CreditsSettings;
  featureFlags?: FeatureFlagsSettings;
  defaultCommissionRate?: number;
  currentUserId?: string | null;
  initialSubTab?: AccountsSubTab;
  onReloadMembers: () => void;
  onMerchantsChanged: (merchants: MerchantView[]) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const single = useSingleMerchant();
  const { isEn, t } = useI18n();
  const [subTab, setSubTab] = useState<AccountsSubTab>(
    single && props.initialSubTab === 'merchants' ? 'users' : (props.initialSubTab ?? 'users'),
  );
  const isMobile = useIsMobile();

  const [users, setUsers] = useState<UserView[]>([]);
  const [merchants, setMerchants] = useState<MerchantView[]>([]);
  const [codes, setCodes] = useState<RedeemCodeView[]>([]);
  const [codesTotal, setCodesTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [usersError, setUsersError] = useState('');
  const [merchantsError, setMerchantsError] = useState('');
  const [codesError, setCodesError] = useState('');
  const loadReqIdRef = useRef(0);

  // User modal triggers
  const [reconcileModalOpen, setReconcileModalOpen] = useState(false);
  const [createUserOpen, setCreateUserOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<UserView | null>(null);
  const [resetPwdUser, setResetPwdUser] = useState<UserView | null>(null);
  const [revokingUser, setRevokingUser] = useState<UserView | null>(null);
  const [resettingTotpUser, setResettingTotpUser] =
    useState<UserView | null>(null);
  const [deletingUser, setDeletingUser] = useState<UserView | null>(null);
  const [togglingUserId, setTogglingUserId] = useState<string | null>(null);

  // Merchant & governance modal triggers
  const [merchantModalOpen, setMerchantModalOpen] = useState(false);
  const [editingMerchant, setEditingMerchant] = useState<MerchantView | null>(
    null,
  );
  const [togglingMerchantId, setTogglingMerchantId] = useState<string | null>(
    null,
  );
  const [suspendingMerchant, setSuspendingMerchant] =
    useState<MerchantView | null>(null);
  const [depositMerchant, setDepositMerchant] = useState<MerchantView | null>(
    null,
  );

  const [merchantPanelView, setMerchantPanelView] =
    useState<MerchantsPanelView>('list');
  const [appFilterStatus, setAppFilterStatus] =
    useState<AppFilterStatus>('pending');
  const [applications, setApplications] = useState<
    AdminMerchantApplicationView[]
  >([]);
  const [pendingAppsCount, setPendingAppsCount] = useState(0);
  const [approvingApp, setApprovingApp] =
    useState<AdminMerchantApplicationView | null>(null);
  const [rejectingApp, setRejectingApp] =
    useState<AdminMerchantApplicationView | null>(null);

  const [leaderboardDays, setLeaderboardDays] = useState<LeaderboardDays>('7');
  const [leaderboardItems, setLeaderboardItems] = useState<
    MerchantLeaderboardItemView[]
  >([]);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);

  // Redeem / invite code triggers
  const [codeModalOpen, setCodeModalOpen] = useState(false);
  const [togglingCodeId, setTogglingCodeId] = useState<string | null>(null);
  const [generatedCodesBatch, setGeneratedCodesBatch] = useState<string[]>([]);
  const [copiedCodeKey, setCopiedCodeKey] = useState<string | null>(null);
  const [viewingCodeUsages, setViewingCodeUsages] =
    useState<RedeemCodeView | null>(null);
  const [deletingCode, setDeletingCode] = useState<RedeemCodeView | null>(null);

  const effectiveCredits = props.credits ?? DEFAULT_CREDITS_SETTINGS;
  const unitName = effectiveCredits.unitName || '积分';
  const defaultRate = props.defaultCommissionRate ?? 0;
  const { onMerchantsChanged } = props;

  const loadAll = useCallback(async () => {
    const reqId = ++loadReqIdRef.current;
    setLoading(true);
    const [uRes, mRes, cRes, appRes, lbRes] = await Promise.allSettled([
      api.listUsers(),
      single ? { merchants: [] } : api.listMerchants(),
      api.listRedeemCodes({ limit: 100 }),
      single ? { items: [], pendingCount: 0 } : api.listMerchantApplications('all'),
      !single && props.featureFlags?.publicMarket
        ? api.getMerchantsLeaderboard(leaderboardDays === '30' ? 30 : 7)
        : Promise.resolve({
            items: [],
            days: leaderboardDays === '30' ? 30 : 7,
          }),
    ]);
    if (reqId !== loadReqIdRef.current) return;

    if (appRes.status === 'fulfilled') {
      const items = Array.isArray(appRes.value.items) ? appRes.value.items : [];
      setApplications(items);
      setPendingAppsCount(
        typeof appRes.value.pendingCount === 'number'
          ? appRes.value.pendingCount
          : items.filter((a) => a.status === 'pending').length,
      );
    }

    if (lbRes.status === 'fulfilled') {
      setLeaderboardItems(
        Array.isArray(lbRes.value.items) ? lbRes.value.items : [],
      );
    }

    if (uRes.status === 'fulfilled') {
      setUsers(Array.isArray(uRes.value.users) ? uRes.value.users : []);
      setUsersError('');
    } else {
      setUsersError(
        formatApiError(
          uRes.reason,
          '账号列表暂不可用',
          '账号管理接口尚未启用',
        ),
      );
    }

    if (mRes.status === 'fulfilled') {
      const list = Array.isArray(mRes.value.merchants)
        ? mRes.value.merchants
        : [];
      setMerchants(list);
      setMerchantsError('');
      onMerchantsChanged(list);
    } else {
      setMerchantsError(
        formatApiError(
          mRes.reason,
          '商家列表暂不可用',
          '商家管理接口尚未启用',
        ),
      );
    }

    if (cRes.status === 'fulfilled') {
      const items = Array.isArray(cRes.value.items) ? cRes.value.items : [];
      setCodes(items);
      setCodesTotal(
        typeof cRes.value.total === 'number' ? cRes.value.total : items.length,
      );
      setCodesError('');
    } else {
      setCodesError(formatApiError(cRes.reason, '卡密列表暂不可用'));
    }

    setLoading(false);
  }, [single, onMerchantsChanged, leaderboardDays, props.featureFlags?.publicMarket]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const reloadLeaderboard = useCallback(async (daysVal: LeaderboardDays) => {
    setLeaderboardLoading(true);
    try {
      const res = await api.getMerchantsLeaderboard(daysVal === '30' ? 30 : 7);
      setLeaderboardItems(Array.isArray(res.items) ? res.items : []);
    } catch {
      // Handled gracefully by empty state
    } finally {
      setLeaderboardLoading(false);
    }
  }, []);

  const memberNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of props.members) {
      map.set(m.id, m.name);
    }
    return map;
  }, [props.members]);

  const userNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of users) {
      map.set(
        u.id,
        u.displayName ? `${u.displayName} (@${u.username})` : `@${u.username}`,
      );
    }
    return map;
  }, [users]);

  const subTabOptions = useMemo(
    () => [
      {
        value: 'users' as const,
        label: `${t('admin.accounts.tabUsers')} (${users.length})`,
      },
      {
        value: 'merchants' as const,
        label:
          pendingAppsCount > 0
            ? `${t('admin.accounts.tabMerchants')} (${merchants.length} · ${pendingAppsCount})`
            : `${t('admin.accounts.tabMerchants')} (${merchants.length})`,
      },
      {
        value: 'codes' as const,
        label: `${t('admin.accounts.tabRedeem')} (${Math.max(codesTotal, codes.length)})`,
      },
      {
        value: 'payments' as const,
        label: t('admin.accounts.tabPayments'),
      },
      {
        value: 'audit' as const,
        label: t('admin.accounts.tabAudit'),
      },
    ].filter((option) => !single || option.value !== 'merchants'),
    [
      single,
      users.length,
      merchants.length,
      pendingAppsCount,
      codesTotal,
      codes.length,
      t,
    ],
  );

  const handleToggleUserStatus = async (u: UserView, enable: boolean) => {
    setTogglingUserId(u.id);
    try {
      await api.updateUser(u.id, { status: enable ? 'active' : 'disabled' });
      props.onToast(
        enable ? `已启用 @${u.username}` : `已禁用 @${u.username}`,
        'info',
      );
      void loadAll();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setTogglingUserId(null);
    }
  };

  const executeMerchantStatusChange = async (
    m: MerchantView,
    active: boolean,
  ) => {
    if (m.id === 'mch_platform') return;
    setTogglingMerchantId(m.id);
    try {
      await api.updateMerchant(m.id, {
        status: active ? 'active' : 'suspended',
      });
      props.onToast(
        active
          ? `已恢复商家「${m.name}」营业`
          : `已停用商家「${m.name}」，名下及下游转卖渠道已级联暂停`,
        'info',
      );
      setSuspendingMerchant(null);
      void loadAll();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setTogglingMerchantId(null);
    }
  };

  const handleToggleMerchantStatus = (m: MerchantView, active: boolean) => {
    if (m.id === 'mch_platform') return;
    if (!active) {
      setSuspendingMerchant(m);
      return;
    }
    void executeMerchantStatusChange(m, true);
  };

  const handleToggleCodeEnabled = async (
    c: RedeemCodeView,
    enabled: boolean,
  ) => {
    setTogglingCodeId(c.id);
    try {
      await api.updateRedeemCode(c.id, { enabled });
      props.onToast(
        enabled ? `已启用卡密 ${c.code}` : `已停用卡密 ${c.code}`,
        'info',
      );
      void loadAll();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setTogglingCodeId(null);
    }
  };

  const copyCodeText = async (text: string, id: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCodeKey(id);
      props.onToast(label, 'success');
      if (typeof window !== 'undefined') {
        window.setTimeout(
          () => setCopiedCodeKey((curr) => (curr === id ? null : curr)),
          1800,
        );
      }
    } catch {
      props.onToast('复制失败，请手动复制', 'error');
    }
  };

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('admin.accounts.title')}</h1>
          <p className="page-subtitle">{t('admin.accounts.subtitle')}</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void loadAll()}
            disabled={loading}
          >
            <RefreshCw
              size={14}
              strokeWidth={1.7}
              className={loading ? 'icon-spin' : ''}
            />
            {t('common.refresh')}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setReconcileModalOpen(true)}
          >
            <FileSpreadsheet size={14} strokeWidth={1.7} />
            {t('admin.overview.exportBtn')}
          </button>
          {subTab === 'users' ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setCreateUserOpen(true)}
              disabled={Boolean(usersError)}
            >
              <Plus size={15} strokeWidth={2} />
              {isEn ? 'New User' : '新建账号'}
            </button>
          ) : subTab === 'merchants' ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setEditingMerchant(null);
                setMerchantModalOpen(true);
              }}
              disabled={Boolean(merchantsError) || users.length === 0}
              title={
                users.length === 0
                  ? isEn
                    ? 'Create a user first'
                    : '请先在账号页创建账号'
                  : undefined
              }
            >
              <Plus size={15} strokeWidth={2} />
              {isEn ? 'Add Merchant' : '开通商家'}
            </button>
          ) : subTab === 'codes' ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setCodeModalOpen(true)}
            >
              <Plus size={15} strokeWidth={2} />
              {isEn ? 'Generate Codes' : '生成卡密'}
            </button>
          ) : null}
        </div>
      </div>

      <div className="card">
        <div className="accounts-toolbar">
          <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
            <SegmentedControl
              options={subTabOptions}
              value={subTab}
              onChange={setSubTab}
              ariaLabel="账号与商家列表切换"
            />
          </div>
          {subTab === 'merchants' && (
            <div className="flex-inline-wrap" style={{ gap: 10 }}>
              <SegmentedControl<MerchantsPanelView>
                value={merchantPanelView}
                onChange={setMerchantPanelView}
                options={[
                  { value: 'list', label: '商家名录' },
                  ...(props.featureFlags?.merchantSelfService ||
                  pendingAppsCount > 0
                    ? [
                        {
                          value: 'applications' as const,
                          label:
                            pendingAppsCount > 0
                              ? `入驻待审（${pendingAppsCount}）`
                              : '入驻审核',
                        },
                      ]
                    : []),
                  ...(!single && props.featureFlags?.publicMarket
                    ? [{ value: 'leaderboard' as const, label: '商家排行榜' }]
                    : []),
                ]}
              />
              <span className="stat-meta tabular" style={{ margin: 0 }}>
                默认抽成 {formatCommissionPercent(defaultRate)}
              </span>
            </div>
          )}
        </div>

        {subTab === 'users' ? (
          <UsersSection
            users={users}
            loading={loading}
            usersError={usersError}
            isMobile={isMobile}
            currentUserId={props.currentUserId}
            togglingUserId={togglingUserId}
            memberNameMap={memberNameMap}
            onRetry={() => void loadAll()}
            onOpenCreateUser={() => setCreateUserOpen(true)}
            onOpenEditUser={(u) => setEditingUser(u)}
            onOpenResetPassword={(u) => setResetPwdUser(u)}
            onResetUserTotp={(u) => setResettingTotpUser(u)}
            onRevokeUser={(u) => setRevokingUser(u)}
            onDeleteUser={(u) => setDeletingUser(u)}
            onToggleUserStatus={(u, enable) =>
              void handleToggleUserStatus(u, enable)
            }
          />
        ) : subTab === 'merchants' ? (
          <MerchantsSection
            merchants={merchants}
            loading={loading}
            merchantsError={merchantsError}
            isMobile={isMobile}
            hasUsers={users.length > 0}
            credits={props.credits}
            effectiveCredits={effectiveCredits}
            defaultRate={defaultRate}
            userNameMap={userNameMap}
            togglingMerchantId={togglingMerchantId}
            merchantPanelView={merchantPanelView}
            onChangePanelView={setMerchantPanelView}
            appFilterStatus={appFilterStatus}
            onChangeAppFilterStatus={setAppFilterStatus}
            applications={applications}
            pendingAppsCount={pendingAppsCount}
            leaderboardDays={leaderboardDays}
            onChangeLeaderboardDays={(next) => {
              setLeaderboardDays(next);
              void reloadLeaderboard(next);
            }}
            leaderboardItems={leaderboardItems}
            leaderboardLoading={leaderboardLoading}
            onRetry={() => void loadAll()}
            onOpenCreateMerchant={() => {
              setEditingMerchant(null);
              setMerchantModalOpen(true);
            }}
            onOpenEditMerchant={(m) => {
              setEditingMerchant(m);
              setMerchantModalOpen(true);
            }}
            onOpenDepositModal={(m) => setDepositMerchant(m)}
            onToggleMerchantStatus={handleToggleMerchantStatus}
            onOpenApproveApp={(app) => setApprovingApp(app)}
            onOpenRejectApp={(app) => setRejectingApp(app)}
          />
        ) : subTab === 'codes' ? (
          <RedeemCodesSection
            codes={codes}
            loading={loading}
            codesError={codesError}
            isMobile={isMobile}
            credits={props.credits}
            effectiveCredits={effectiveCredits}
            unitName={unitName}
            togglingCodeId={togglingCodeId}
            generatedCodesBatch={generatedCodesBatch}
            copiedCodeKey={copiedCodeKey}
            onDismissBatch={() => setGeneratedCodesBatch([])}
            onCopyCodeText={(text, id, label) =>
              void copyCodeText(text, id, label)
            }
            onRetry={() => void loadAll()}
            onOpenCreateCodeModal={() => setCodeModalOpen(true)}
            onOpenCodeUsages={(c) => setViewingCodeUsages(c)}
            onToggleCodeEnabled={(c, enabled) =>
              void handleToggleCodeEnabled(c, enabled)
            }
            onDeleteCode={(c) => setDeletingCode(c)}
          />
        ) : subTab === 'payments' ? (
          <OperatorPaymentsTab />
        ) : (
          <SecurityAuditSection isMobile={isMobile} onToast={props.onToast} />
        )}
      </div>

      <UserModals
        members={props.members}
        currentUserId={props.currentUserId}
        createUserOpen={createUserOpen}
        onCloseCreateUser={() => setCreateUserOpen(false)}
        editingUser={editingUser}
        onCloseEditUser={() => setEditingUser(null)}
        resetPwdUser={resetPwdUser}
        onCloseResetPwd={() => setResetPwdUser(null)}
        revokingUser={revokingUser}
        onCloseRevokeUser={() => setRevokingUser(null)}
        resettingTotpUser={resettingTotpUser}
        onCloseResetTotp={() => setResettingTotpUser(null)}
        deletingUser={deletingUser}
        onCloseDeleteUser={() => setDeletingUser(null)}
        onReloadAll={() => void loadAll()}
        onReloadMembers={props.onReloadMembers}
        onToast={props.onToast}
      />

      <AccountsModals
        users={users}
        credits={props.credits}
        effectiveCredits={effectiveCredits}
        defaultRate={defaultRate}
        merchantModalOpen={merchantModalOpen}
        editingMerchant={editingMerchant}
        onCloseMerchantModal={() => setMerchantModalOpen(false)}
        depositMerchant={depositMerchant}
        onCloseDepositMerchant={() => setDepositMerchant(null)}
        suspendingMerchant={suspendingMerchant}
        togglingMerchantId={togglingMerchantId}
        onConfirmSuspendMerchant={() => {
          if (suspendingMerchant) {
            void executeMerchantStatusChange(suspendingMerchant, false);
          }
        }}
        onCloseSuspendMerchant={() => setSuspendingMerchant(null)}
        approvingApp={approvingApp}
        onCloseApproveApp={() => setApprovingApp(null)}
        rejectingApp={rejectingApp}
        onCloseRejectApp={() => setRejectingApp(null)}
        codeModalOpen={codeModalOpen}
        onCloseCodeModal={() => setCodeModalOpen(false)}
        onCodesCreated={setGeneratedCodesBatch}
        viewingCodeUsages={viewingCodeUsages}
        onCloseCodeUsages={() => setViewingCodeUsages(null)}
        deletingCode={deletingCode}
        onCloseDeleteCode={() => setDeletingCode(null)}
        onReloadAll={() => void loadAll()}
        onReloadMembers={props.onReloadMembers}
        onToast={props.onToast}
      />

      <ReconciliationExportModal
        open={reconcileModalOpen}
        portalMode="operator"
        creditRate={effectiveCredits.perCny}
        creditUnitName={effectiveCredits.unitName}
        merchants={merchants.map((m) => ({ id: m.id, name: m.name }))}
        onClose={() => setReconcileModalOpen(false)}
        onToast={(msg, tone) =>
          props.onToast(msg, tone === 'err' ? 'error' : 'success')
        }
      />
    </div>
  );
}
