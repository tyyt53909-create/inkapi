import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  EyeOff,
  Rocket,
  Sparkles,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ApiKeyView, MeUsageSummary, MeWalletSummary } from '../../api';
import { ONBOARDING_CHECKLIST_COPY } from '../../content/phase1-ux-presets';
import { useI18n } from '../../i18n';
import type { WorkspaceTab } from './user-workspace-helpers';

const DISMISS_STORAGE_KEY = 'fs_quickstart_checklist_hidden_v1';

function readInitialHidden(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function QuickstartChecklistCard(props: {
  wallet: MeWalletSummary | null;
  keys: ApiKeyView[];
  usage?: MeUsageSummary;
  meLoading?: boolean;
  onOpenRedeemModal: () => void;
  onOpenCreateKeyModal: () => void;
  onNavigateTab: (tab: WorkspaceTab) => void;
}) {
  const { isEn, t } = useI18n();
  const { wallet, keys, usage, meLoading } = props;

  const [hidden, setHidden] = useState<boolean>(readInitialHidden);
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);

  const creditsReady = Boolean(
    wallet &&
      (wallet.spendableCny === null ||
        wallet.spendableCny > 0 ||
        wallet.usedCostCny > 0),
  );
  const keyMinted = keys.length > 0;
  const firstCallDone = Boolean(
    (usage?.totalRequests ?? 0) > 0 ||
      (usage?.todayRequests ?? 0) > 0 ||
      (wallet?.usedCostCny ?? 0) > 0 ||
      keys.some((k) => k.totalRequests > 0 || k.lastUsedAt !== null),
  );

  const stepDoneMap: Record<
    'step_credits_ready' | 'step_mint_key' | 'step_first_call',
    boolean
  > = {
    step_credits_ready: creditsReady,
    step_mint_key: keyMinted,
    step_first_call: firstCallDone,
  };

  const completedCount =
    Number(creditsReady) + Number(keyMinted) + Number(firstCallDone);
  const allDone = completedCount === 3;

  // Auto-collapse when all 3 steps complete unless user explicitly expanded
  const isCollapsed = manualExpanded !== null ? !manualExpanded : allDone;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      if (hidden) {
        window.localStorage.setItem(DISMISS_STORAGE_KEY, '1');
      } else {
        window.localStorage.removeItem(DISMISS_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota errors
    }
  }, [hidden]);

  if (meLoading && !wallet && keys.length === 0) {
    return null;
  }

  if (hidden) {
    return (
      <div className="p1-checklist-collapsed">
        <span className="flex-inline-wrap" style={{ gap: 8, color: 'var(--muted)' }}>
          <Rocket size={14} strokeWidth={1.8} />
          <span>
            {t('workspace.quickstart.title')} ({completedCount}/3)
          </span>
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => {
            setHidden(false);
            setManualExpanded(true);
          }}
        >
          <ChevronDown size={13} strokeWidth={1.8} />
          {t('common.expand')}
        </button>
      </div>
    );
  }

  if (isCollapsed) {
    return (
      <div className="p1-checklist-collapsed">
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <CheckCircle2 size={16} strokeWidth={2} color="var(--success)" />
          <strong style={{ fontSize: 13 }}>
            {allDone
              ? t('workspace.quickstart.allDoneBadge')
              : t('workspace.quickstart.title')}
          </strong>
          <span className="pill pill-success pill-xs tabular">
            {t('workspace.quickstart.progressLabel', {
              done: completedCount,
              total: 3,
            })}
          </span>
        </div>
        <div className="flex-inline-wrap" style={{ gap: 6 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setManualExpanded(true)}
          >
            <ChevronDown size={13} strokeWidth={1.8} />
            {t('common.expand')}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setHidden(true)}
          >
            <EyeOff size={13} strokeWidth={1.7} />
            {t('workspace.quickstart.hideBtn')}
          </button>
        </div>
      </div>
    );
  }

  const localizedSteps = ONBOARDING_CHECKLIST_COPY.steps.map((step) => {
    if (!isEn) return step;
    if (step.id === 'step_credits_ready') {
      return {
        ...step,
        title: t('workspace.quickstart.step1Title'),
        description: t('workspace.quickstart.step1Desc'),
        doneDescription: t('workspace.quickstart.step1Desc'),
        doneLabel: t('workspace.quickstart.doneTag'),
        ctaLabel: t('workspace.quickstart.step1Action'),
        secondaryCtaLabel: undefined,
      };
    }
    if (step.id === 'step_mint_key') {
      return {
        ...step,
        title: t('workspace.quickstart.step2Title'),
        description: t('workspace.quickstart.step2Desc'),
        doneDescription: t('workspace.quickstart.step2Desc'),
        doneLabel: t('workspace.quickstart.doneTag'),
        ctaLabel: t('workspace.quickstart.step2Action'),
        secondaryCtaLabel: undefined,
      };
    }
    return {
      ...step,
      title: t('workspace.quickstart.step3Title'),
      description: t('workspace.quickstart.step3Desc'),
      doneDescription: t('workspace.quickstart.step3Desc'),
      doneLabel: t('workspace.quickstart.doneTag'),
      ctaLabel: t('workspace.quickstart.step3Action'),
      secondaryCtaLabel: t('workspace.overview.openPlaygroundBtn'),
    };
  });

  return (
    <section
      className="p1-checklist-card"
      aria-label={t('workspace.quickstart.title')}
    >
      <div className="p1-checklist-header">
        <div>
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <Rocket size={16} strokeWidth={1.8} color="var(--accent)" />
            <h2 className="section-title" style={{ margin: 0 }}>
              {t('workspace.quickstart.title')}
            </h2>
            <span
              className={`pill pill-xs tabular ${allDone ? 'pill-success' : 'pill-accent'}`}
            >
              {t('workspace.quickstart.progressLabel', {
                done: completedCount,
                total: 3,
              })}
            </span>
          </div>
          <p
            style={{
              margin: '4px 0 0',
              fontSize: 12.5,
              color: 'var(--muted)',
            }}
          >
            {allDone
              ? t('workspace.quickstart.allDoneBadge')
              : t('workspace.quickstart.subtitle')}
          </p>
        </div>

        <div className="flex-inline-wrap" style={{ gap: 6 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setManualExpanded(false)}
          >
            <ChevronUp size={13} strokeWidth={1.8} />
            {t('common.collapse')}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setHidden(true)}
          >
            {t('workspace.quickstart.hideBtn')}
          </button>
        </div>
      </div>

      <div className="p1-checklist-steps">
        {localizedSteps.map((step) => {
          const done = stepDoneMap[step.id];
          const handlePrimary = () => {
            if (step.actionType === 'open_redeem_modal') {
              props.onOpenRedeemModal();
            } else if (step.actionType === 'open_create_key_modal') {
              props.onOpenCreateKeyModal();
            } else {
              props.onNavigateTab('keys');
            }
          };

          return (
            <div
              key={step.id}
              className={`p1-checklist-step ${done ? 'done' : ''}`}
            >
              <div>
                <div
                  className="flex-inline-wrap"
                  style={{
                    justifyContent: 'space-between',
                    gap: 8,
                    marginBottom: 8,
                  }}
                >
                  <div className="flex-inline-wrap" style={{ gap: 8 }}>
                    <span className="p1-checklist-step-num">
                      {done ? <Check size={12} strokeWidth={2.4} /> : step.order}
                    </span>
                    <strong style={{ fontSize: 13.5 }}>{step.title}</strong>
                  </div>
                  {done && (
                    <span className="pill pill-success pill-xs">
                      {step.doneLabel}
                    </span>
                  )}
                </div>
                <div
                  style={{
                    fontSize: 12.5,
                    color: 'var(--muted)',
                    lineHeight: 1.55,
                  }}
                >
                  {done ? step.doneDescription : step.description}
                </div>
              </div>

              <div className="flex-inline-wrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className={`btn btn-sm ${done ? 'btn-secondary' : 'btn-primary'}`}
                  onClick={handlePrimary}
                >
                  {step.ctaLabel}
                  <ArrowRight size={12} strokeWidth={2} />
                </button>
                {step.secondaryCtaLabel && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => props.onNavigateTab('models')}
                  >
                    <Sparkles size={12} strokeWidth={1.8} />
                    {step.secondaryCtaLabel}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
