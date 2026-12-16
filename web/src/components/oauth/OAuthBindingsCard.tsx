import {
  Github,
  Globe,
  Link2,
  ShieldAlert,
  Terminal,
  Unlink,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { formatApiError } from '../../api/http';
import {
  oauthReferralApi,
  type MyOAuthBindingsResponse,
  type OAuthProviderId,
} from '../../api/oauth-referral-api';
import { useI18n } from '../../i18n';
import '../../styles/phase2a-pricing.css';

export interface OAuthBindingsCardProps {
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
  initialData?: MyOAuthBindingsResponse | null;
}

function providerIcon(id: OAuthProviderId) {
  if (id === 'github') return <Github size={15} strokeWidth={1.8} />;
  if (id === 'linuxdo') return <Terminal size={15} strokeWidth={1.8} />;
  return <Globe size={15} strokeWidth={1.8} />;
}

export function OAuthBindingsCard(props: OAuthBindingsCardProps) {
  const { isEn, t } = useI18n();
  const [data, setData] = useState<MyOAuthBindingsResponse | null>(
    props.initialData ?? null,
  );
  const [loading, setLoading] = useState(!props.initialData);
  const [unbinding, setUnbinding] = useState<OAuthProviderId | null>(null);

  const loadBindings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await oauthReferralApi.getMyOAuthBindings();
      setData(res);
    } catch {
      // Non-blocking in settings view
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (props.initialData) return;
    void loadBindings();
  }, [props.initialData, loadBindings]);

  const handleUnbind = async (provider: OAuthProviderId, displayName: string) => {
    setUnbinding(provider);
    try {
      await oauthReferralApi.unbindOAuthProvider(provider);
      props.onToast(
        t('oauth.unbindSuccessToast', { provider: displayName }),
        'success',
      );
      await loadBindings();
    } catch (err) {
      props.onToast(formatApiError(err, t('oauth.unbindFailedToast')), 'error');
    } finally {
      setUnbinding(null);
    }
  };

  const bindingsByProvider = new Map(
    (data?.bindings ?? []).map((b) => [b.provider, b]),
  );

  return (
    <div className="card">
      <div className="section-header" style={{ marginBottom: 8 }}>
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <Link2 size={16} strokeWidth={1.7} color="var(--muted)" />
          <h2 className="section-title">{t('oauth.securitySectionTitle')}</h2>
        </div>
        <span className="pill pill-neutral pill-xs">
          {t('oauth.securityPolicyBadge')}
        </span>
      </div>

      <p
        style={{
          margin: '0 0 14px',
          fontSize: 12.5,
          lineHeight: 1.55,
          color: 'var(--muted)',
        }}
      >
        {t('oauth.securityNotice')}
      </p>

      {loading ? (
        <div className="skeleton" style={{ height: 96 }} />
      ) : (
        <div className="p2a-binding-list">
          {(data?.providers ?? []).map((provider) => {
            const bound = bindingsByProvider.get(provider.id);
            const unbindBlocked = Boolean(bound && !data?.canUnbind);
            return (
              <div key={provider.id} className="p2a-binding-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="uwp-icon-chip">{providerIcon(provider.id)}</span>
                  <div>
                    <div
                      style={{
                        fontSize: 13.5,
                        fontWeight: 600,
                        color: 'var(--fg)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      <span>{provider.displayName}</span>
                      {bound ? (
                        <span className="pill pill-success pill-xs">
                          {t('oauth.statusBound')}
                        </span>
                      ) : provider.enabled ? (
                        <span className="pill pill-neutral pill-xs">
                          {t('oauth.statusUnbound')}
                        </span>
                      ) : (
                        <span className="pill pill-neutral pill-xs">
                          {t('oauth.statusDisabled')}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                      {bound
                        ? `${t('oauth.statusBound')} ${provider.displayName} (ID: ${bound.providerSubjectId}${
                            bound.providerUsername ? ` · @${bound.providerUsername}` : ''
                          }${
                            bound.trustLevel !== null ? ` · TL${bound.trustLevel}` : ''
                          })`
                        : isEn
                          ? `Link your ${provider.displayName} account`
                          : provider.shortHint}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {bound ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={unbindBlocked || unbinding === provider.id}
                      title={
                        unbindBlocked
                          ? t('oauth.unbindBlockedTip')
                          : `${t('oauth.unbindButton')} ${provider.displayName}`
                      }
                      onClick={() =>
                        void handleUnbind(provider.id, provider.displayName)
                      }
                    >
                      {unbinding === provider.id ? (
                        <span className="spinner" />
                      ) : (
                        <Unlink size={13} strokeWidth={1.8} />
                      )}
                      {t('oauth.unbindButton')}
                    </button>
                  ) : provider.enabled && provider.bindUrl ? (
                    <a href={provider.bindUrl} className="btn btn-primary btn-sm">
                      {t('oauth.bindButton')} {provider.displayName}
                    </a>
                  ) : (
                    <span style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                      {t('oauth.statusDisabled')}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {data && !data.canUnbind && data.bindings.length > 0 && (
        <div
          className="p2a-oauth-notice"
          style={{ marginTop: 12, display: 'flex', alignItems: 'flex-start', gap: 8 }}
        >
          <ShieldAlert size={15} strokeWidth={1.9} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>{t('oauth.unbindBlockedTip')}</div>
        </div>
      )}
    </div>
  );
}
