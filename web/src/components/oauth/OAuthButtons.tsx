import { AlertTriangle, Github, Globe, ShieldCheck, Terminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  oauthReferralApi,
  type OAuthProviderId,
  type OAuthProvidersResponse,
} from '../../api/oauth-referral-api';
import { useI18n, type TranslateFn } from '../../i18n';
import '../../styles/phase2a-pricing.css';

export interface OAuthButtonsProps {
  initialData?: OAuthProvidersResponse | null;
  redirectTo?: string;
  inviteCode?: string;
  registrationMode?: 'closed' | 'invite' | 'open';
  mode?: 'login' | 'register';
}

function getProviderIcon(id: OAuthProviderId) {
  if (id === 'github') return <Github size={15} strokeWidth={1.9} />;
  if (id === 'linuxdo') return <Terminal size={15} strokeWidth={1.9} />;
  return <Globe size={15} strokeWidth={1.9} />;
}

function readOAuthCallbackParams(): {
  oauthError: string | null;
  provider: string | null;
  refCode: string | null;
} {
  if (typeof window === 'undefined' || !window.location) {
    return { oauthError: null, provider: null, refCode: null };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    oauthError: params.get('oauth_error'),
    provider: params.get('provider'),
    refCode: params.get('ref'),
  };
}

function describeOAuthError(
  code: string,
  provider: string | null,
  t: TranslateFn,
): string {
  const name =
    provider === 'github'
      ? 'GitHub'
      : provider === 'linuxdo'
        ? 'LinuxDO'
        : provider === 'google'
          ? 'Google'
          : t('oauth.providerFallbackName');
  switch (code) {
    case 'oauth_email_conflict_manual_bind_required':
      return t('oauth.errors.emailConflict', { provider: name });
    case 'oauth_invalid_or_expired_state':
      return t('oauth.errors.invalidState');
    case 'oauth_csrf_mismatch':
      return t('oauth.errors.csrfMismatch');
    case 'invite_code_required':
      return t('oauth.errors.inviteRequired');
    case 'invalid_invite_code':
      return t('oauth.errors.invalidInvite');
    case 'oauth_registration_closed':
      return t('oauth.errors.registrationClosed');
    case 'oauth_provider_denied':
      return t('oauth.errors.providerDenied', { provider: name });
    default:
      return t('oauth.errors.generic', { provider: name, code });
  }
}

export function OAuthButtons(props: OAuthButtonsProps) {
  const { isEn, t } = useI18n();
  const [data, setData] = useState<OAuthProvidersResponse | null>(
    props.initialData ?? null,
  );
  const [showNotice, setShowNotice] = useState(false);
  const isRegisterIntent = props.mode === 'register';

  const callbackParams = readOAuthCallbackParams();

  useEffect(() => {
    if (props.initialData) return;
    let cancelled = false;
    oauthReferralApi
      .getOAuthProviders()
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch(() => {
        // Keep login form clean when OAuth is unconfigured or offline
      });
    return () => {
      cancelled = true;
    };
  }, [props.initialData]);

  const allProviders = data?.providers ?? [];
  const registerProviderOrder: OAuthProviderId[] = ['google', 'github'];
  const visibleProviders = isRegisterIntent
    ? registerProviderOrder
        .map((id) => allProviders.find((p) => p.id === id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p))
    : allProviders.filter((p) => p.enabled);

  if (visibleProviders.length === 0 && !callbackParams.oauthError) {
    return null;
  }

  const buildStartHref = (startUrl: string) => {
    const qs = new URLSearchParams();
    qs.set('mode', 'login');
    qs.set('redirect', props.redirectTo || '/app/overview');
    if (callbackParams.refCode) {
      qs.set('ref', callbackParams.refCode);
    }
    const cleanInvite = props.inviteCode?.trim();
    if (cleanInvite) {
      qs.set('inviteCode', cleanInvite);
    }
    return `${startUrl}?${qs.toString()}`;
  };

  return (
    <div className="p2a-oauth-box">
      {callbackParams.oauthError && (
        <div className="p2a-oauth-error-banner" role="alert">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontWeight: 600,
              marginBottom: 4,
            }}
          >
            <AlertTriangle size={14} strokeWidth={2} />
            <span>{t('oauth.securityBannerTitle')}</span>
          </div>
          <div>
            {describeOAuthError(
              callbackParams.oauthError,
              callbackParams.provider,
              t,
            )}
          </div>
        </div>
      )}

      {visibleProviders.length > 0 && (
        <>
          <div className="p2a-oauth-divider">
            {isRegisterIntent ? t('oauth.dividerRegister') : t('oauth.divider')}
          </div>

          {isRegisterIntent && (
            <div
              style={{
                fontSize: 11.5,
                color: 'var(--meta)',
                lineHeight: 1.5,
              }}
            >
              {t('oauth.registerNoEmailVerifyHint')}
            </div>
          )}

          {props.registrationMode === 'invite' && !props.inviteCode?.trim() && (
            <div
              style={{
                fontSize: 11.5,
                color: 'var(--muted)',
                marginBottom: 8,
                lineHeight: 1.5,
              }}
            >
              {t('oauth.inviteModeHint')}
            </div>
          )}

          <div className="p2a-oauth-btn-list">
            {visibleProviders.map((provider) => {
              const label = isRegisterIntent
                ? provider.id === 'github'
                  ? t('oauth.providers.githubRegister')
                  : t('oauth.providers.googleRegister')
                : isEn
                  ? provider.id === 'github'
                    ? t('oauth.providers.github')
                    : provider.id === 'google'
                      ? t('oauth.providers.google')
                      : provider.id === 'linuxdo'
                        ? t('oauth.providers.linuxdo')
                        : provider.buttonLabel
                  : provider.buttonLabel;
              if (!provider.enabled) {
                return (
                  <button
                    key={provider.id}
                    type="button"
                    className="p2a-oauth-btn p2a-oauth-btn-disabled"
                    disabled
                    title={
                      provider.id === 'google'
                        ? 'OAUTH_GOOGLE_CLIENT_ID / OAUTH_GOOGLE_CLIENT_SECRET'
                        : 'OAUTH_GITHUB_CLIENT_ID / OAUTH_GITHUB_CLIENT_SECRET'
                    }
                  >
                    <span className="p2a-oauth-btn-left">
                      {getProviderIcon(provider.id)}
                      <span>{label}</span>
                    </span>
                    <span className="p2a-oauth-btn-hint">
                      {t('oauth.providerNotConfigured')}
                    </span>
                  </button>
                );
              }
              return (
                <a
                  key={provider.id}
                  href={buildStartHref(provider.startUrl)}
                  className="p2a-oauth-btn"
                >
                  <span className="p2a-oauth-btn-left">
                    {getProviderIcon(provider.id)}
                    <span>{label}</span>
                  </span>
                  <span className="p2a-oauth-btn-hint">
                    {isRegisterIntent
                      ? t('oauth.noEmailVerifyBadge')
                      : isEn
                        ? 'OAuth'
                        : provider.shortHint}
                  </span>
                </a>
              );
            })}
          </div>

          {isRegisterIntent &&
            visibleProviders.some((provider) => !provider.enabled) && (
              <div
                style={{
                  fontSize: 11.5,
                  color: 'var(--meta)',
                  lineHeight: 1.5,
                }}
              >
                {t('oauth.providersNotConfiguredHint')}
              </div>
            )}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 11.5,
              color: 'var(--meta)',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <ShieldCheck size={13} strokeWidth={1.8} />
              <span>{t('oauth.pkceBadge')}</span>
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 24, padding: '0 6px', fontSize: 11.5 }}
              onClick={() => setShowNotice((prev) => !prev)}
            >
              {showNotice ? t('oauth.hideNoticeBtn') : t('oauth.showNoticeBtn')}
            </button>
          </div>

          {showNotice && data?.noEmailAutoMergeWarning && (
            <div className="p2a-oauth-notice">
              <strong>
                {isEn
                  ? t('oauth.securityPolicyBadge')
                  : data.noEmailAutoMergeWarning.title}
              </strong>
              <div>
                {isEn
                  ? t('oauth.securityNotice')
                  : data.noEmailAutoMergeWarning.body}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
