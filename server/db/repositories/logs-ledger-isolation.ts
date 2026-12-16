import { SUBSCRIPTION_POOL_ACCOUNT_ID } from '../../core/subscriptions/dual-track-billing.js';
import type { InsertLedgerEntryInput } from '../ledger-repo.js';
import { PLATFORM_MERCHANT_ID } from '../sqlite.js';

/**
 * P0-1 hard ledger invariant: a billing batch containing a `platform_subscription_pool`
 * debit MUST NEVER co-settle with a third-party (non-`mch_platform`) `merchant_earning` entry.
 * Throws inside the SQLite savepoint so the entire transaction rolls back atomically.
 */
export function assertSubscriptionPoolLedgerIsolation(
  entries: readonly InsertLedgerEntryInput[],
): void {
  const hasSubscriptionPoolDebit = entries.some(
    (entry) =>
      entry.accountId === SUBSCRIPTION_POOL_ACCOUNT_ID &&
      entry.amountCny !== 0,
  );
  if (!hasSubscriptionPoolDebit) return;

  const thirdPartyMerchantEntry = entries.find(
    (entry) =>
      entry.kind === 'merchant_earning' &&
      entry.amountCny !== 0 &&
      (entry.merchantId?.trim() || '') !== PLATFORM_MERCHANT_ID,
  );
  if (thirdPartyMerchantEntry) {
    throw new Error(
      `Subscription pool ledger isolation violation: ${SUBSCRIPTION_POOL_ACCOUNT_ID} cannot co-settle with non-platform merchant_earning (${thirdPartyMerchantEntry.merchantId ?? thirdPartyMerchantEntry.accountId})`,
    );
  }
}
