import { readInventoryAdjustment } from './adjustment-review.mjs';
import { exportInventoryAdjustmentValuationBasis } from './adjustment-valuation-basis.mjs';

export async function inspectInventoryAdjustmentPostingEvidence(client, actor, countId) {
  const adjustment = await readInventoryAdjustment(client, actor, countId);
  const { blockers: postingBlockers, period, periodStatus, rule, valuationBasis, valuationReconciliation, ledgerAmount } = adjustment.postingReadiness;
  const common = {
    schemaVersion: 1, countId: adjustment.countId, sku: adjustment.sku, traceStatus: adjustment.status,
    quantityDelta: adjustment.expectedDelta, period, periodStatus,
  };
  if (adjustment.status === 'ZERO_DIFFERENCE') {
    return { ...common, status: 'NOT_REQUIRED', blockers: [], officialValuation: 'NOT_REQUIRED' };
  }

  const blockers = postingBlockers.filter(code => code !== 'STOCK_VALUATION_REQUIRED');
  if (!valuationBasis) blockers.push('DOCUMENTARY_BASIS_REQUIRED');
  if (valuationBasis && !valuationReconciliation) blockers.push('VALUATION_RECONCILIATION_REQUIRED');
  if (ledgerAmount?.status === 'ZERO_VALUE') blockers.push('ZERO_DOCUMENTED_AMOUNT');
  const dossier = valuationBasis
    ? await exportInventoryAdjustmentValuationBasis(client, actor, countId, valuationBasis.id) : null;
  const basis = dossier?.basis ?? null;
  if (basis?.receiptSource && basis.receiptSourceStatus !== 'CONFIRMED_REFERENCE') {
    blockers.push('RECEIPT_SOURCE_UNCONFIRMED');
  }
  const pendingWithdrawalId = dossier?.withdrawals?.find(withdrawal => withdrawal.status === 'PENDING')?.id ?? null;
  if (pendingWithdrawalId) blockers.push('BASIS_WITHDRAWAL_PENDING');
  return { ...common, status: blockers.length ? 'BLOCKED' : 'DOCUMENTARY_READY', blockers,
    officialValuation: 'PENDING', rule, basis, reconciliation: valuationReconciliation, ledgerAmount: ledgerAmount ?? null, pendingWithdrawalId };
}
