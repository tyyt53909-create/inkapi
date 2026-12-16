import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  formatApiError,
  type AdminMerchantApplicationView,
  type CreditsSettings,
  type MerchantView,
  type RedeemCodeKind,
  type RedeemCodeUsageView,
  type RedeemCodeView,
  type UpdateMerchantPayload,
  type UserView,
} from '../../api';
import {
  ConfirmDialog,
  Modal,
  SegmentedControl,
} from '../../components/UiPrimitives';
import {
  formatCommissionPercent,
  formatCreditsParts,
  formatTimeShort,
} from '../../utils/format';

export interface AccountsModalsProps {
  users: UserView[];
  credits?: CreditsSettings;
  effectiveCredits: CreditsSettings;
  defaultRate: number;
  merchantModalOpen: boolean;
  editingMerchant: MerchantView | null;
  onCloseMerchantModal: () => void;
  depositMerchant: MerchantView | null;
  onCloseDepositMerchant: () => void;
  suspendingMerchant: MerchantView | null;
  togglingMerchantId: string | null;
  onConfirmSuspendMerchant: () => void;
  onCloseSuspendMerchant: () => void;
  approvingApp: AdminMerchantApplicationView | null;
  onCloseApproveApp: () => void;
  rejectingApp: AdminMerchantApplicationView | null;
  onCloseRejectApp: () => void;
  codeModalOpen: boolean;
  onCloseCodeModal: () => void;
  onCodesCreated: (codes: string[]) => void;
  viewingCodeUsages: RedeemCodeView | null;
  onCloseCodeUsages: () => void;
  deletingCode: RedeemCodeView | null;
  onCloseDeleteCode: () => void;
  onReloadAll: () => void;
  onReloadMembers: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function AccountsModals(props: AccountsModalsProps) {
  const {
    users,
    credits,
    effectiveCredits,
    defaultRate,
    merchantModalOpen,
    editingMerchant,
    depositMerchant,
    suspendingMerchant,
    togglingMerchantId,
    approvingApp,
    rejectingApp,
    codeModalOpen,
    viewingCodeUsages,
    deletingCode,
  } = props;

  const perCny = effectiveCredits.perCny > 0 ? effectiveCredits.perCny : 100;
  const unitName = effectiveCredits.unitName || '积分';

  // Create / edit merchant modal state
  const [mchOwnerUserId, setMchOwnerUserId] = useState('');
  const [mchName, setMchName] = useState('');
  const [mchCommissionPctStr, setMchCommissionPctStr] = useState('');
  const [mchNotes, setMchNotes] = useState('');
  const [savingMerchant, setSavingMerchant] = useState(false);
  const [merchantFormErr, setMerchantFormErr] = useState('');

  useEffect(() => {
    if (!merchantModalOpen) return;
    if (editingMerchant) {
      setMchOwnerUserId(editingMerchant.ownerUserId);
      setMchName(editingMerchant.name);
      setMchCommissionPctStr(
        editingMerchant.commissionRate !== null &&
          editingMerchant.commissionRate !== undefined
          ? String(Math.round(editingMerchant.commissionRate * 10000) / 100)
          : '',
      );
      setMchNotes(editingMerchant.notes ?? '');
    } else {
      setMchOwnerUserId(users[0]?.id ?? '');
      setMchName('');
      setMchCommissionPctStr('');
      setMchNotes('');
    }
    setMerchantFormErr('');
  }, [merchantModalOpen, editingMerchant, users]);

  // Deposit modal state
  const [depositAction, setDepositAction] = useState<'lock' | 'unlock'>('lock');
  const [depositAmountStr, setDepositAmountStr] = useState('50');
  const [depositNote, setDepositNote] = useState('');
  const [depositBusy, setDepositBusy] = useState(false);

  useEffect(() => {
    if (depositMerchant) {
      setDepositAction('lock');
      setDepositAmountStr(
        String(
          Math.max(
            1,
            (depositMerchant.requiredDepositCny ?? 50) -
              (depositMerchant.depositBalanceCny ?? 0),
          ),
        ),
      );
      setDepositNote('');
    }
  }, [depositMerchant]);

  // Approve / Reject application state
  const [approveCommPctStr, setApproveCommPctStr] = useState('');
  const [approveDepositCnyStr, setApproveDepositCnyStr] = useState('');
  const [approveNote, setApproveNote] = useState('');
  const [approvingBusy, setApprovingBusy] = useState(false);

  useEffect(() => {
    if (approvingApp) {
      setApproveCommPctStr('');
      setApproveDepositCnyStr('');
      setApproveNote('');
    }
  }, [approvingApp]);

  const [rejectNote, setRejectNote] = useState('');
  const [rejectingBusy, setRejectingBusy] = useState(false);

  useEffect(() => {
    if (rejectingApp) {
      setRejectNote('');
    }
  }, [rejectingApp]);

  // Code generation modal state
  const [codeKind, setCodeKind] = useState<RedeemCodeKind>('credits');
  const [codeCreditsStr, setCodeCreditsStr] = useState('1000');
  const [codeCountStr, setCodeCountStr] = useState('1');
  const [codeCustomStr, setCodeCustomStr] = useState('');
  const [codeMaxUsesStr, setCodeMaxUsesStr] = useState('1');
  const [codeExpiryDays, setCodeExpiryDays] = useState<number | null>(null);
  const [codeNote, setCodeNote] = useState('');
  const [creatingCodes, setCreatingCodes] = useState(false);
  const [codeFormErr, setCodeFormErr] = useState('');

  useEffect(() => {
    if (codeModalOpen) {
      setCodeKind('credits');
      setCodeCreditsStr('1000');
      setCodeCountStr('1');
      setCodeCustomStr('');
      setCodeMaxUsesStr('1');
      setCodeExpiryDays(null);
      setCodeNote('');
      setCodeFormErr('');
    }
  }, [codeModalOpen]);

  // Code usages state
  const [codeUsages, setCodeUsages] = useState<RedeemCodeUsageView[]>([]);
  const [codeUsagesLoading, setCodeUsagesLoading] = useState(false);

  useEffect(() => {
    if (!viewingCodeUsages) return;
    let active = true;
    setCodeUsages([]);
    setCodeUsagesLoading(true);
    void api
      .listRedeemCodeUsages(viewingCodeUsages.id)
      .then((res) => {
        if (active) setCodeUsages(res.usages ?? []);
      })
      .catch((err) => {
        if (active) {
          props.onToast(
            err instanceof Error ? err.message : '加载核销记录失败',
            'error',
          );
        }
      })
      .finally(() => {
        if (active) setCodeUsagesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [viewingCodeUsages, props.onToast]);

  // Delete code confirm
  const [deletingCodeBusy, setDeletingCodeBusy] = useState(false);

  const handleSaveMerchant = async (e: FormEvent) => {
    e.preventDefault();
    setMerchantFormErr('');

    const trimmedName = mchName.trim();
    if (!trimmedName) {
      setMerchantFormErr('请填写商家名称');
      return;
    }

    let commissionRate: number | null = null;
    if (mchCommissionPctStr.trim() !== '') {
      const pct = Number(mchCommissionPctStr.trim());
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        setMerchantFormErr('抽成比例需为 0–100 之间的百分比数字，或留空跟随全站');
        return;
      }
      commissionRate = Math.round(pct * 100) / 10000;
    }

    setSavingMerchant(true);
    try {
      if (editingMerchant) {
        const updatePayload: UpdateMerchantPayload = {
          name: trimmedName,
          notes: mchNotes.trim(),
          ...(commissionRate !== null || editingMerchant.commissionRate !== null
            ? { commissionRate }
            : {}),
        };
        await api.updateMerchant(editingMerchant.id, updatePayload);
        props.onToast(`已更新商家「${trimmedName}」`, 'success');
      } else {
        if (!mchOwnerUserId) {
          setMerchantFormErr('请选择所属账号');
          setSavingMerchant(false);
          return;
        }
        await api.createMerchant({
          ownerUserId: mchOwnerUserId,
          name: trimmedName,
          ...(commissionRate !== null ? { commissionRate } : {}),
          notes: mchNotes.trim(),
        });
        props.onToast(`已开通商家「${trimmedName}」`, 'success');
        props.onReloadMembers();
      }
      props.onCloseMerchantModal();
      props.onReloadAll();
    } catch (err) {
      setMerchantFormErr(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingMerchant(false);
    }
  };

  const handleDepositSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!depositMerchant) return;
    const amt = Number(depositAmountStr.trim());
    if (!Number.isFinite(amt) || amt <= 0) {
      props.onToast('请输入大于 0 的金额（元）', 'error');
      return;
    }
    setDepositBusy(true);
    try {
      if (depositAction === 'lock') {
        await api.lockMerchantDeposit(depositMerchant.id, {
          amountCny: amt,
          note: depositNote.trim() || undefined,
        });
        props.onToast(
          `已为 ${depositMerchant.name} 质押 ¥${amt} 保证金`,
          'success',
        );
      } else {
        await api.unlockMerchantDeposit(depositMerchant.id, {
          amountCny: amt,
          note: depositNote.trim() || undefined,
        });
        props.onToast(
          `已为 ${depositMerchant.name} 退回 ¥${amt} 保证金`,
          'success',
        );
      }
      props.onCloseDepositMerchant();
      setDepositNote('');
      props.onReloadMembers();
      props.onReloadAll();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '押金操作失败', 'error');
    } finally {
      setDepositBusy(false);
    }
  };

  const handleApproveSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!approvingApp) return;

    let commissionRate: number | null | undefined = undefined;
    if (approveCommPctStr.trim() !== '') {
      const pct = Number(approveCommPctStr.trim());
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        props.onToast('单独抽成比例需为 0–100 之间的数字', 'error');
        return;
      }
      commissionRate = Math.round(pct * 100) / 10000;
    }

    let requiredDepositCny: number | undefined = undefined;
    if (approveDepositCnyStr.trim() !== '') {
      const dep = Number(approveDepositCnyStr.trim());
      if (!Number.isFinite(dep) || dep < 0 || dep > 100_000) {
        props.onToast('保证金门槛需为 0–100,000 之间的数字', 'error');
        return;
      }
      requiredDepositCny = Math.round(dep * 100) / 100;
    }

    setApprovingBusy(true);
    try {
      await api.approveMerchantApplication(approvingApp.id, {
        ...(commissionRate !== undefined ? { commissionRate } : {}),
        ...(requiredDepositCny !== undefined ? { requiredDepositCny } : {}),
        ...(approveNote.trim() ? { reviewNote: approveNote.trim() } : {}),
      });
      props.onToast(`已批准开通「${approvingApp.proposedName}」`, 'success');
      props.onCloseApproveApp();
      props.onReloadMembers();
      props.onReloadAll();
    } catch (err) {
      props.onToast(formatApiError(err, '批准开通失败'), 'error');
    } finally {
      setApprovingBusy(false);
    }
  };

  const handleRejectSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!rejectingApp) return;
    setRejectingBusy(true);
    try {
      await api.rejectMerchantApplication(rejectingApp.id, {
        reviewNote: rejectNote.trim(),
      });
      props.onToast(`已驳回「${rejectingApp.proposedName}」的入驻申请`, 'info');
      props.onCloseRejectApp();
      setRejectNote('');
      props.onReloadAll();
    } catch (err) {
      props.onToast(formatApiError(err, '驳回申请失败'), 'error');
    } finally {
      setRejectingBusy(false);
    }
  };

  const handleCreateCodes = async (e: FormEvent) => {
    e.preventDefault();
    setCodeFormErr('');
    const creditsVal = Number(codeCreditsStr.trim() || '0');
    if (
      !Number.isFinite(creditsVal) ||
      (codeKind === 'credits' && creditsVal <= 0) ||
      creditsVal < 0
    ) {
      setCodeFormErr(
        codeKind === 'credits'
          ? `兑换码面额必须大于 0 ${unitName}`
          : `初始赠金不能小于 0`,
      );
      return;
    }

    const maxUses = Number(codeMaxUsesStr.trim() || '1');
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10_000) {
      setCodeFormErr('可用次数需为 1–10,000 的整数');
      return;
    }

    const custom = codeCustomStr.trim();
    const count = custom ? 1 : Number(codeCountStr.trim() || '1');
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      setCodeFormErr('单次批量生成张数需在 1–50 之间');
      return;
    }

    const creditCny = Math.round((creditsVal / perCny) * 1_000_000) / 1_000_000;
    const expiresAt =
      codeExpiryDays !== null
        ? Date.now() + codeExpiryDays * 24 * 60 * 60 * 1000
        : null;

    setCreatingCodes(true);
    try {
      const res = await api.createRedeemCodes({
        kind: codeKind,
        ...(custom ? { code: custom } : { count }),
        creditCny,
        maxUses,
        expiresAt,
        note: codeNote.trim(),
      });
      const createdList = res.codes.map((c) => c.code);
      props.onCodesCreated(createdList);
      props.onCloseCodeModal();
      props.onToast(`已生成 ${createdList.length} 张卡密`, 'success');
      props.onReloadAll();
    } catch (err) {
      setCodeFormErr(err instanceof Error ? err.message : '生成卡密失败');
    } finally {
      setCreatingCodes(false);
    }
  };

  const handleDeleteCodeConfirm = async () => {
    if (!deletingCode) return;
    setDeletingCodeBusy(true);
    try {
      await api.deleteRedeemCode(deletingCode.id);
      props.onToast(`已删除卡密 ${deletingCode.code}`, 'info');
      props.onCloseDeleteCode();
      props.onReloadAll();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '删除失败', 'error');
    } finally {
      setDeletingCodeBusy(false);
    }
  };

  return (
    <>
      <Modal
        open={merchantModalOpen}
        title={editingMerchant ? '编辑商家' : '开通商家'}
        onClose={props.onCloseMerchantModal}
        size="sm"
      >
        <form onSubmit={handleSaveMerchant}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {!editingMerchant && (
              <div className="form-field">
                <label className="form-label" htmlFor="mch-owner">
                  所属账号
                </label>
                <select
                  id="mch-owner"
                  className="select"
                  value={mchOwnerUserId}
                  onChange={(e) => setMchOwnerUserId(e.target.value)}
                  required
                >
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.displayName
                        ? `${u.displayName} (@${u.username})`
                        : `@${u.username}`}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="form-field">
              <label className="form-label" htmlFor="mch-name">
                商家名称
              </label>
              <input
                id="mch-name"
                className="input"
                value={mchName}
                onChange={(e) => setMchName(e.target.value)}
                placeholder="例如：星火算力"
                maxLength={80}
                autoFocus
                required
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="mch-commission">
                单独抽成比例（%，可选）
              </label>
              <input
                id="mch-commission"
                className="input tabular"
                type="number"
                step="any"
                min={0}
                max={100}
                value={mchCommissionPctStr}
                onChange={(e) => setMchCommissionPctStr(e.target.value)}
                placeholder={`留空跟随全站默认（${formatCommissionPercent(defaultRate)}）`}
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="mch-notes">
                备注（可选）
              </label>
              <input
                id="mch-notes"
                className="input"
                value={mchNotes}
                onChange={(e) => setMchNotes(e.target.value)}
                placeholder="例如：合作渠道商"
                maxLength={300}
              />
            </div>
          </div>

          {merchantFormErr && (
            <div className="field-error" style={{ marginTop: 12 }}>
              {merchantFormErr}
            </div>
          )}

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseMerchantModal}
              disabled={savingMerchant}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={savingMerchant}
            >
              {savingMerchant && <span className="spinner" />}
              {editingMerchant ? '保存修改' : '确认开通'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={codeModalOpen}
        title="生成邀请码 / 兑换码"
        onClose={props.onCloseCodeModal}
      >
        <form onSubmit={handleCreateCodes}>
          <div style={{ marginBottom: 14 }}>
            <SegmentedControl
              options={[
                {
                  value: 'credits' as const,
                  label: `${unitName}兑换码（充值）`,
                },
                {
                  value: 'invite' as const,
                  label: '注册邀请码（准入+赠金）',
                },
              ]}
              value={codeKind}
              onChange={(next) => {
                setCodeKind(next);
                setCodeFormErr('');
              }}
            />
          </div>

          <div className="form-grid">
            <div className="form-field">
              <label className="form-label" htmlFor="cd-credits">
                {codeKind === 'invite'
                  ? `注册附赠${unitName}（可填 0）`
                  : `兑换到账${unitName}`}
              </label>
              <input
                id="cd-credits"
                className="input tabular"
                type="number"
                step="any"
                min={0}
                value={codeCreditsStr}
                onChange={(e) => setCodeCreditsStr(e.target.value)}
                required
              />
              <div className="chip-row" style={{ marginTop: 4 }}>
                {[500, 1000, 5000, 10000].map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`chip tabular ${codeCreditsStr === String(v) ? 'selected' : ''}`}
                    style={{ height: 25, fontSize: 11.5 }}
                    onClick={() => setCodeCreditsStr(String(v))}
                  >
                    {v.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="cd-max-uses">
                单张最大可用人数
              </label>
              <input
                id="cd-max-uses"
                className="input tabular"
                type="number"
                min={1}
                max={10000}
                value={codeMaxUsesStr}
                onChange={(e) => setCodeMaxUsesStr(e.target.value)}
                required
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="cd-count">
                批量生成张数（1–50）
              </label>
              <input
                id="cd-count"
                className="input tabular"
                type="number"
                min={1}
                max={50}
                value={codeCountStr}
                onChange={(e) => setCodeCountStr(e.target.value)}
                disabled={Boolean(codeCustomStr.trim())}
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="cd-custom">
                自定义卡密（可选，留空随机生成）
              </label>
              <input
                id="cd-custom"
                className="input mono"
                value={codeCustomStr}
                onChange={(e) => setCodeCustomStr(e.target.value.toUpperCase())}
                placeholder="例如：TEAM-2026"
                maxLength={48}
              />
            </div>

            <div className="form-field full">
              <label className="form-label">有效期</label>
              <div className="chip-row">
                {[
                  { label: '永不过期', days: null },
                  { label: '7 天', days: 7 },
                  { label: '30 天', days: 30 },
                  { label: '90 天', days: 90 },
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    className={`chip ${codeExpiryDays === p.days ? 'selected' : ''}`}
                    style={{ height: 27, fontSize: 12 }}
                    onClick={() => setCodeExpiryDays(p.days)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="form-field full">
              <label className="form-label" htmlFor="cd-note">
                备注（可选）
              </label>
              <input
                id="cd-note"
                className="input"
                value={codeNote}
                onChange={(e) => setCodeNote(e.target.value)}
                placeholder="例如：12月外部内测批次"
                maxLength={200}
              />
            </div>
          </div>

          {codeFormErr && (
            <div className="field-error" style={{ marginTop: 10 }}>
              {codeFormErr}
            </div>
          )}

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseCodeModal}
              disabled={creatingCodes}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={creatingCodes}
            >
              {creatingCodes && <span className="spinner" />}
              立即生成
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(viewingCodeUsages)}
        title={`核销明细 · ${viewingCodeUsages?.code ?? ''}`}
        onClose={props.onCloseCodeUsages}
      >
        {codeUsagesLoading ? (
          <div className="skeleton" style={{ height: 96 }} />
        ) : codeUsages.length === 0 ? (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            <span>尚无用户核销此卡密</span>
          </div>
        ) : (
          <div className="adj-history-list tabular">
            {codeUsages.map((u) => (
              <div key={u.id} className="adj-history-item">
                <div className="adj-history-top">
                  <strong>
                    {u.displayName
                      ? `${u.displayName} (@${u.username ?? u.userId})`
                      : `@${u.username ?? u.userId}`}
                  </strong>
                  <span className="adj-history-time">
                    {formatTimeShort(u.createdAt)}
                  </span>
                </div>
                <div className="adj-history-sub">
                  到账{' '}
                  {u.creditCny > 0
                    ? formatCreditsParts(u.creditCny, effectiveCredits).primary
                    : '仅准入注册'}
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(depositMerchant)}
        title={`保证金管理 · ${depositMerchant?.name ?? ''}`}
        onClose={props.onCloseDepositMerchant}
        size="sm"
      >
        <form onSubmit={(e) => void handleDepositSubmit(e)}>
          <div className="form-grid" style={{ gap: 14 }}>
            <div className="meta-text tabular">
              当前保证金：
              {
                formatCreditsParts(
                  depositMerchant?.depositBalanceCny ?? 0,
                  credits,
                ).primary
              }{' '}
              / 门槛{' '}
              {
                formatCreditsParts(
                  depositMerchant?.requiredDepositCny ?? 50,
                  credits,
                ).primary
              }
            </div>
            <SegmentedControl<'lock' | 'unlock'>
              value={depositAction}
              onChange={setDepositAction}
              options={[
                { value: 'lock', label: '质押保证金' },
                { value: 'unlock', label: '退回保证金' },
              ]}
            />
            <div className="form-field">
              <label className="form-label" htmlFor="mch-deposit-amt">
                金额（元，1 元 = {effectiveCredits.perCny}{' '}
                {effectiveCredits.unitName}）
              </label>
              <input
                id="mch-deposit-amt"
                className="input tabular"
                type="number"
                min="0.01"
                step="0.01"
                value={depositAmountStr}
                onChange={(e) => setDepositAmountStr(e.target.value)}
                required
              />
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="mch-deposit-note">
                备注（可选）
              </label>
              <input
                id="mch-deposit-note"
                className="input"
                value={depositNote}
                onChange={(e) => setDepositNote(e.target.value)}
                placeholder="例如：上架公开渠道保证金"
              />
            </div>
          </div>
          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseDepositMerchant}
              disabled={depositBusy}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={depositBusy}
            >
              {depositBusy && <span className="spinner" />}
              {depositAction === 'lock' ? '确认质押' : '确认退保'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deletingCode)}
        title="删除卡密"
        message={`确认删除卡密「${deletingCode?.code ?? ''}」吗？已有核销记录和已到账余额不受影响。`}
        confirmLabel="确认删除"
        danger
        busy={deletingCodeBusy}
        onConfirm={() => void handleDeleteCodeConfirm()}
        onClose={props.onCloseDeleteCode}
      />

      <ConfirmDialog
        open={Boolean(suspendingMerchant)}
        title={`停用商家 · ${suspendingMerchant?.name ?? ''}`}
        message={`确认停用商家「${suspendingMerchant?.name ?? ''}」吗？停用后，该商家名下全部自有渠道及所有下游包装转卖渠道将立即级联暂停路由调度；恢复营业后自动解除。`}
        confirmLabel="确认停用"
        danger
        busy={Boolean(
          suspendingMerchant && togglingMerchantId === suspendingMerchant.id,
        )}
        onConfirm={props.onConfirmSuspendMerchant}
        onClose={props.onCloseSuspendMerchant}
      />

      <Modal
        open={Boolean(approvingApp)}
        title={`批准入驻 · ${approvingApp?.proposedName ?? ''}`}
        onClose={props.onCloseApproveApp}
        size="sm"
      >
        <form onSubmit={handleApproveSubmit}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="form-field">
              <label className="form-label" htmlFor="app-comm-pct">
                单独抽成比例（%，留空跟随全站{' '}
                {formatCommissionPercent(defaultRate)}）
              </label>
              <input
                id="app-comm-pct"
                className="input tabular"
                type="number"
                step="any"
                min={0}
                max={100}
                value={approveCommPctStr}
                onChange={(e) => setApproveCommPctStr(e.target.value)}
                placeholder="留空跟随全站默认"
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="app-req-deposit">
                公开渠道保证金门槛（元，可选）
              </label>
              <input
                id="app-req-deposit"
                className="input tabular"
                type="number"
                step="1"
                min={0}
                max={100000}
                value={approveDepositCnyStr}
                onChange={(e) => setApproveDepositCnyStr(e.target.value)}
                placeholder="留空使用系统默认押金门槛"
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="app-review-note">
                审核备注（可选）
              </label>
              <input
                id="app-review-note"
                className="input"
                value={approveNote}
                onChange={(e) => setApproveNote(e.target.value)}
                placeholder="例如：欢迎入驻，已核验机房资质"
                maxLength={200}
              />
            </div>
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseApproveApp}
              disabled={approvingBusy}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={approvingBusy}
            >
              {approvingBusy && <span className="spinner" />}
              批准并开通店铺
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(rejectingApp)}
        title={`驳回申请 · ${rejectingApp?.proposedName ?? ''}`}
        onClose={props.onCloseRejectApp}
        size="sm"
      >
        <form onSubmit={handleRejectSubmit}>
          <div className="form-field">
            <label className="form-label" htmlFor="app-reject-note">
              驳回原因（展示给申请人）
            </label>
            <textarea
              id="app-reject-note"
              className="textarea"
              rows={3}
              maxLength={300}
              value={rejectNote}
              onChange={(e) => setRejectNote(e.target.value)}
              placeholder="请填写补充材料要求或驳回说明"
              autoFocus
              required
            />
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={props.onCloseRejectApp}
              disabled={rejectingBusy}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-danger"
              disabled={rejectingBusy}
            >
              {rejectingBusy && <span className="spinner" />}
              确认驳回
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
