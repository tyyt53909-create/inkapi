import type { WithdrawalRequestRecord } from '../../db/withdrawal-repo.js';

export interface PayoutExecutionContext {
  request: WithdrawalRequestRecord;
  payoutAccountPlain: string;
  actorUserId: string | null;
  externalPayoutRef?: string;
  note?: string;
}

export interface PayoutExecutionResult {
  externalPayoutRef: string;
  settledImmediately: boolean;
  providerMeta?: Record<string, unknown>;
}

/**
 * Pluggable PayoutProvider abstraction.
 * Phase 1 uses ManualPayoutProvider (operator verifies risk snapshot, sends funds
 * off-platform via bank/Alipay/WeChat, and records the reference number).
 * Phase 2 can drop in automated providers (e.g. alipay_transfer / stripe_connect)
 * without changing WithdrawalService or ledger invariants.
 */
export interface PayoutProvider {
  readonly id: string;
  executePayout(ctx: PayoutExecutionContext): Promise<PayoutExecutionResult>;
}

export class ManualPayoutProvider implements PayoutProvider {
  public readonly id = 'manual' as const;

  public async executePayout(
    ctx: PayoutExecutionContext,
  ): Promise<PayoutExecutionResult> {
    const ref = (ctx.externalPayoutRef ?? '').trim();
    return {
      externalPayoutRef: ref || `manual_${ctx.request.id}`,
      settledImmediately: true,
      providerMeta: {
        mode: 'manual',
        note: ctx.note ?? '',
      },
    };
  }
}
