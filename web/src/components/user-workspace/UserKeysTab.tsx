import {
  BarChart3,
  Edit3,
  KeyRound,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type { ApiKeyView, CreditsSettings } from '../../api';
import { Sparkline } from '../charts/VisualCharts';
import { formatCacheRate } from '../../utils/cache';
import {
  formatCreditsParts,
  formatExpiryLabel,
  formatTimeShort,
  formatTokens,
  reconcileTodayAndTotalCostCny,
} from '../../utils/format';
import { KeyConnectivityTestButton } from '../KeyConnectivityTestButton';
import { OnboardingGuide } from '../OnboardingGuide';
import { CreditsAmount, ToggleSwitch } from '../UiPrimitives';
import { useI18n } from '../../i18n';
import {
  renderKeyScopeBadges,
  renderKeySourceBadge,
} from './user-workspace-helpers';

export interface UserKeysTabProps {
  keys: ApiKeyView[];
  keysLoading: boolean;
  isMobile: boolean;
  effectiveCredits: CreditsSettings;
  publicModelId?: string;
  exposedModels?: string[];
  recentPlaintextKey?: string | null;
  onOpenCreateKeyModal: () => void;
  onOpenEditKeyModal: (key: ApiKeyView) => void;
  onRotateKey: (key: ApiKeyView) => void;
  onToggleKey: (key: ApiKeyView, enabled: boolean) => void;
  onDeleteKey: (key: ApiKeyView) => void;
  onOpenCache?: (key: ApiKeyView) => void;
  onToast?: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function UserKeysTab(props: UserKeysTabProps) {
  const { isEn, t } = useI18n();
  const { keys, keysLoading, isMobile, effectiveCredits } = props;
  const showOnboarding = Boolean(props.publicModelId && props.onToast);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {showOnboarding && (
        <div className="page-header" style={{ marginBottom: 0 }}>
          <div>
            <h1 className="page-title">{t('workspace.keys.title')}</h1>
            <p className="page-subtitle">{t('workspace.keys.subtitle')}</p>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={props.onOpenCreateKeyModal}
          >
            <Plus size={15} strokeWidth={2} />
            {t('workspace.keys.createBtn')}
          </button>
        </div>
      )}

      <div className="card">
        <div className="section-header">
          <div>
            <h2 className="section-title">
              {t('workspace.keys.myKeysTitle', { count: keys.length })}
            </h2>
          </div>
          {!showOnboarding && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={props.onOpenCreateKeyModal}
            >
              <Plus size={14} strokeWidth={2} />
              {t('workspace.keys.createBtn')}
            </button>
          )}
        </div>

      {keysLoading && keys.length === 0 ? (
        <div className="skeleton" style={{ height: 120 }} />
      ) : keys.length === 0 ? (
        <div className="empty-state" style={{ padding: '36px 16px' }}>
          <KeyRound size={28} strokeWidth={1.5} color="var(--meta)" />
          <span>{t('workspace.keys.emptyDesc')}</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={props.onOpenCreateKeyModal}
          >
            {t('workspace.keys.createBtn')}
          </button>
        </div>
      ) : isMobile ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {keys.map((k) => {
            const expiryText = formatExpiryLabel(k.expiresAt);
            const safeToday = reconcileTodayAndTotalCostCny(
              k.todayEstimatedCostCny ?? 0,
              k.usedCostCny,
            );
            return (
              <div key={k.id} className="mobile-entity-card">
                <div className="mobile-entity-top">
                  <div>
                    <div className="flex-inline-wrap" style={{ gap: 6 }}>
                      <strong style={{ fontSize: 14 }}>{k.name}</strong>
                      {renderKeySourceBadge(k.allowedSourceTypes)}
                      {renderKeyScopeBadges(k.scopes)}
                    </div>
                    <div
                      className="mono"
                      style={{
                        fontSize: 12,
                        color: 'var(--meta)',
                        marginTop: 2,
                      }}
                    >
                      {k.keyPrefix}••••
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={k.enabled}
                    onChange={(v) => props.onToggleKey(k, v)}
                    ariaLabel={`启停 ${k.name}`}
                  />
                </div>

                <div className="mobile-entity-meta tabular">
                  <span>
                    今日{' '}
                    {formatCreditsParts(safeToday, effectiveCredits).primary}
                  </span>
                  <span>
                    累计{' '}
                    {formatCreditsParts(k.usedCostCny, effectiveCredits).primary}
                  </span>
                  <span>
                    缓存{' '}
                    <button
                      type="button"
                      className="cache-mobile-link"
                      onClick={() => props.onOpenCache?.(k)}
                    >
                      {formatCacheRate(k.cacheHitRate7d, k.inputTokens7d)}
                    </button>
                  </span>
                  <span>{expiryText}</span>
                </div>

                <div className="mobile-entity-actions">
                  <span className="stat-meta tabular" style={{ margin: 0 }}>
                    {k.lastUsedAt
                      ? `最近调用 ${formatTimeShort(k.lastUsedAt)}`
                      : '尚未使用'}
                  </span>
                  <div className="mobile-entity-btn-group">
                    <KeyConnectivityTestButton
                      keyId={k.id}
                      keyName={k.name}
                      mode="user"
                      onToast={props.onToast}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => props.onRotateKey(k)}
                    >
                      <RotateCcw size={13} strokeWidth={1.7} />
                      重置密钥
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => props.onOpenEditKeyModal(k)}
                    >
                      <Edit3 size={13} strokeWidth={1.7} />
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ color: 'var(--danger)' }}
                      onClick={() => props.onDeleteKey(k)}
                    >
                      <Trash2 size={13} strokeWidth={1.7} />
                      吊销
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>{t('workspace.keys.colName')}</th>
                <th>{isEn ? 'Source Policy' : '来源偏好'}</th>
                <th>{t('workspace.overview.spentToday')}</th>
                <th>{isEn ? '7d Cache Hit' : '近 7 天缓存'}</th>
                <th>{t('workspace.keys.colLimits')}</th>
                <th>{isEn ? 'Expiry / Last Used' : '有效期 / 最近使用'}</th>
                <th style={{ textAlign: 'right' }}>{t('workspace.keys.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => {
                const expiryText = formatExpiryLabel(k.expiresAt);
                const isExpired = expiryText === '已过期';
                const hasLimit =
                  k.totalCostLimitCny !== null && k.totalCostLimitCny >= 0;
                const pct =
                  hasLimit && k.totalCostLimitCny !== null
                    ? k.totalCostLimitCny === 0
                      ? 100
                      : Math.min(
                          100,
                          Math.round(
                            (k.usedCostCny / k.totalCostLimitCny) * 100,
                          ),
                        )
                    : null;
                const safeToday = reconcileTodayAndTotalCostCny(
                  k.todayEstimatedCostCny ?? 0,
                  k.usedCostCny,
                );

                return (
                  <tr
                    key={k.id}
                    className={k.enabled && !isExpired ? '' : 'row-disabled'}
                  >
                    <td>
                      <div style={{ fontWeight: 600 }}>{k.name}</div>
                      <div
                        className="mono"
                        style={{ fontSize: 12, color: 'var(--meta)' }}
                      >
                        {k.keyPrefix}••••
                      </div>
                    </td>
                    <td>
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        {renderKeySourceBadge(k.allowedSourceTypes)}
                        {renderKeyScopeBadges(k.scopes)}
                        {k.allowedModels && k.allowedModels.length > 0 && (
                          <span className="pill pill-neutral pill-xs tabular">
                            限 {k.allowedModels.length} 模型
                          </span>
                        )}
                        {k.rpmLimit ? (
                          <span className="pill pill-neutral pill-xs tabular">
                            {k.rpmLimit} RPM
                          </span>
                        ) : null}
                        {k.tpmLimit ? (
                          <span className="pill pill-neutral pill-xs tabular">
                            {formatTokens(k.tpmLimit)} TPM
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="tabular">
                      <div>
                        <CreditsAmount
                          cny={safeToday}
                          credits={effectiveCredits}
                        />
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        {k.todayRequests} 次 · {formatTokens(k.todayTokens)}
                      </div>
                    </td>
                    <td className="tabular">
                      <button
                        type="button"
                        className="cache-cell"
                        onClick={() => props.onOpenCache?.(k)}
                        title="查看该子 Key 的缓存趋势"
                      >
                        <span className="cache-rate">
                          {formatCacheRate(k.cacheHitRate7d, k.inputTokens7d)}
                        </span>
                        <span className="cache-spark">
                          <Sparkline
                            values={k.cacheHitSpark7d ?? []}
                            height={18}
                            color="var(--accent)"
                            ariaLabel={`${k.name} 近 7 天缓存命中趋势`}
                          />
                        </span>
                        <span className="cache-sub">
                          缓存读 {formatTokens(k.cacheReadTokens7d ?? 0)}
                        </span>
                      </button>
                    </td>
                    <td className="tabular">
                      <div>
                        <CreditsAmount
                          cny={k.usedCostCny}
                          credits={effectiveCredits}
                        />
                        {hasLimit && k.totalCostLimitCny !== null && (
                          <span
                            style={{
                              fontSize: 12,
                              color: 'var(--muted)',
                              marginLeft: 4,
                            }}
                          >
                            /{' '}
                            {
                              formatCreditsParts(
                                k.totalCostLimitCny,
                                effectiveCredits,
                              ).primary
                            }
                          </span>
                        )}
                      </div>
                      {pct !== null && (
                        <div
                          className="wallet-progress-track"
                          style={{ maxWidth: 150, marginTop: 5 }}
                        >
                          <div
                            className={`wallet-progress-bar ${pct >= 100 ? 'danger' : pct >= 80 ? 'warn' : ''}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </td>
                    <td className="tabular">
                      <div
                        style={{
                          fontSize: 12.5,
                          color: isExpired ? 'var(--danger)' : 'var(--fg-2)',
                        }}
                      >
                        {expiryText}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        {k.lastUsedAt
                          ? formatTimeShort(k.lastUsedAt)
                          : '尚未使用'}
                      </div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="table-actions">
                        <KeyConnectivityTestButton
                          keyId={k.id}
                          keyName={k.name}
                          mode="user"
                          variant="icon"
                          onToast={props.onToast}
                        />
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onOpenCache?.(k)}
                          title="查看缓存明细"
                          aria-label={`查看 ${k.name} 缓存明细`}
                        >
                          <BarChart3 size={15} strokeWidth={1.65} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onRotateKey(k)}
                          title="重置密钥（保留限额与白名单）"
                          aria-label={`重置 ${k.name} 密钥`}
                        >
                          <RotateCcw size={15} strokeWidth={1.65} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onOpenEditKeyModal(k)}
                          title="编辑限额与偏好"
                          aria-label={`编辑 ${k.name}`}
                        >
                          <Edit3 size={15} strokeWidth={1.65} />
                        </button>
                        <ToggleSwitch
                          checked={k.enabled}
                          onChange={(v) => props.onToggleKey(k, v)}
                          ariaLabel={`启停 ${k.name}`}
                        />
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          onClick={() => props.onDeleteKey(k)}
                          title="吊销子 Key"
                          aria-label={`吊销 ${k.name}`}
                        >
                          <Trash2 size={15} strokeWidth={1.65} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      </div>

      {showOnboarding && props.publicModelId && props.onToast && (
        <OnboardingGuide
          publicModelId={props.publicModelId}
          exposedModels={props.exposedModels ?? []}
          keys={keys}
          recentPlaintextKey={props.recentPlaintextKey ?? null}
          onRequestCreateKey={props.onOpenCreateKeyModal}
          onToast={props.onToast}
        />
      )}
    </div>
  );
}
