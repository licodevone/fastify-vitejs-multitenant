import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const exactInteger = /^(?:0|[1-9][0-9]{0,39})$/;
const currencyCode = /^[A-Z]{3}$/;

function text(value) {
  return typeof value === 'string' && value.length <= 160 && value.trim() === value && value.length > 0 && !value.includes('\0');
}

export function compareValuationScenario(actor, { selectedDraft, postingReadiness }, valuation) {
  const {
    companyId, branchId, orderId, sku, currency, period, netQuantity, costMinor,
    basisEvidenceReference, valuationReference, validFrom, validThrough = null,
  } = valuation ?? {};
  if (![companyId, branchId, sku, basisEvidenceReference, valuationReference].every(text)
      || typeof orderId !== 'string' || !uuid.test(orderId)
      || typeof currency !== 'string' || !currencyCode.test(currency)
      || typeof period !== 'string' || !isBusinessDate(`${period}-01`)
      || ![netQuantity, costMinor].every(value => typeof value === 'string' && exactInteger.test(value))
      || !isBusinessDate(validFrom) || (validThrough !== null && (!isBusinessDate(validThrough) || validThrough < validFrom))) {
    fail(400, 'Informe os dados do cenário de valoração, os valores inteiros em texto e uma vigência válida.',
      'MAINTENANCE_PART_VALUATION_SCENARIO_INVALID');
  }

  const { accountingPeriod, row } = selectedDraft.snapshot;
  const checks = {
    companyId: companyId === actor.companyId,
    branchId: branchId === actor.branchId,
    orderId: orderId.toLowerCase() === selectedDraft.orderId,
    sku: sku === selectedDraft.sku,
    currency: currency === row.basis.currency,
    period: period === accountingPeriod.period,
    netQuantity: netQuantity === row.netQuantity,
    costMinor: costMinor === row.basis.costMinor,
    basisEvidenceReference: basisEvidenceReference === row.basis.evidenceReference,
    validity: validFrom <= accountingPeriod.date && (validThrough === null || validThrough >= accountingPeriod.date),
    currentEvidence: !postingReadiness.blockers.includes('EVIDENCE_CHANGED'),
  };
  const differences = Object.keys(checks).filter(field => !checks[field]);
  return {
    schemaVersion: 1, orderId: selectedDraft.orderId, draftId: selectedDraft.id,
    status: differences.length ? 'DIVERGENT' : 'MATCHED', differences, valuationReference, postingReadiness,
  };
}
