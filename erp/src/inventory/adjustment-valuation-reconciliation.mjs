import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { inventoryAdjustmentTraceJoin, inventoryBranchZone, readInventoryAdjustment, readTracedAdjustment } from './adjustment-review.mjs';
import { verifyInventoryAdjustmentReceiptSource } from './adjustment-cost-sources.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const columns = `record.id, record.count_id AS "countId", record.basis_id AS "basisId",
  record.valuation_reference AS "valuationReference", record.movement_id::text AS "movementId", record.currency,
  record.quantity_delta::text AS "quantityDelta", record.value_delta_minor::text AS "valueDeltaMinor",
  record.reason, record.status, record.created_by AS "createdBy", record.created_at AS "createdAt",
  record.reviewed_by AS "reviewedBy", record.reviewed_at AS "reviewedAt", record.review_reason AS "reviewReason",
  record.supersedes_id AS "supersedesId"`;
const successorColumn = `(SELECT successor.id FROM erp_inventory_adjustment_valuation_reconciliation successor
  WHERE successor.supersedes_id = record.id AND (clock.cutoff IS NULL OR successor.created_at < clock.cutoff)) AS "supersededById"`;
const reconciliationClock = `WITH branch_clock AS (
  SELECT ${inventoryBranchZone} AS zone FROM erp_branch branch
  LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
  WHERE branch.company_id = $1 AND branch.id = $2
), clock AS (
  SELECT zone, (($5::date + 1)::timestamp AT TIME ZONE zone) AS cutoff FROM branch_clock
)`;
const reviewAfterCutoffColumn = `coalesce(record.reviewed_at >= clock.cutoff, false) AS "reviewAfterCutoff"`;
const comparisonFields = `basis.movement_id::text AS "basisMovementId", basis.currency AS "basisCurrency",
  basis.quantity_delta::text AS "basisQuantityDelta", basis.value_delta_minor::text AS "basisValueDeltaMinor"`;
const pageSize = 100;
const statuses = ['PENDING', 'APPROVED', 'REJECTED'];
const comparisons = ['MATCHED', 'MISMATCHED'];
const mismatchFields = {
  MOVEMENT: 'movement_id',
  CURRENCY: 'currency',
  QUANTITY: 'quantity_delta',
  AMOUNT: 'value_delta_minor',
};
const mismatchCases = Object.entries(mismatchFields).map(([code, column]) =>
  `CASE WHEN record.${column} <> basis.${column} THEN '${code}' END`).join(', ');
const mismatchTotals = Object.keys(mismatchFields).map(code =>
  `'${code}', (count(*) FILTER (WHERE '${code}' = ANY(mismatches)))::text`).join(', ');

function branchScope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à conferência de valoração declarada.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function scope(actor, countId, roles) {
  const branch = branchScope(actor, roles);
  if (typeof countId !== 'string' || !uuid.test(countId)) {
    fail(400, 'Informe uma contagem válida.', 'INVALID_INVENTORY_ADJUSTMENT_ID');
  }
  return [...branch, countId];
}

function requiredText(value, limit, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > limit || text.includes('\0')) {
    fail(400, `Informe ${label} com até ${limit} caracteres.`, 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_INPUT');
  }
  return text;
}

function validateCutoff(asOf) {
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida para as conferências.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_CUTOFF');
  }
}

function reviewAtCutoff({ reviewAfterCutoff, ...record }) {
  return reviewAfterCutoff ? { ...record, status: 'PENDING', reviewedBy: null, reviewedAt: null, reviewReason: null } : record;
}

function compareDeclaration(record, basis) {
  return [
    ['MOVEMENT', record.movementId, basis.movementId],
    ['CURRENCY', record.currency, basis.currency],
    ['QUANTITY', record.quantityDelta, basis.quantityDelta],
    ['AMOUNT', record.valueDeltaMinor, basis.valueDeltaMinor],
  ].map(([field, declared, documented]) => ({ field, declared, documented, matches: declared === documented }));
}

function mismatches(record, basis) {
  return compareDeclaration(record, basis).filter(row => !row.matches).map(row => row.field);
}

function exposeComparison({ basisMovementId, basisCurrency, basisQuantityDelta, basisValueDeltaMinor, ...record }) {
  return { ...record, mismatches: mismatches(record, {
    movementId: basisMovementId, currency: basisCurrency, quantityDelta: basisQuantityDelta, valueDeltaMinor: basisValueDeltaMinor,
  }) };
}

async function approvedBasis(client, actor, countId) {
  const adjustment = await readTracedAdjustment(client, actor, countId);
  const { valuationBasis } = adjustment.postingReadiness;
  if (!valuationBasis) fail(409, 'A conferência exige uma base documental aprovada para o movimento atual.',
    'INVENTORY_ADJUSTMENT_RECONCILIATION_BASIS_REQUIRED');
  const { rows: [source] } = await client.query(`SELECT status, source_purchase_id AS "purchaseId", source_receipt_id AS "receiptId",
    source_ledger_entry_id::text AS "entryId" FROM erp_inventory_adjustment_valuation_basis
    WHERE company_id = $1 AND branch_id = $2 AND count_id = $3 AND id = $4 FOR SHARE`,
  [actor.companyId, actor.branchId, countId, valuationBasis.id]);
  if (source?.status !== 'APPROVED') fail(409, 'A base documental não está vigente.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_BASIS_REQUIRED');
  if (source.purchaseId) {
    const current = await verifyInventoryAdjustmentReceiptSource(client, actor, adjustment, source);
    if (current.entryId !== source.entryId || current.currency !== valuationBasis.currency
      || current.unitPriceMinor !== valuationBasis.unitCostMinor) {
      fail(409, 'A referência vigente difere da origem da base documental aprovada.',
        'INVENTORY_ADJUSTMENT_RECONCILIATION_SOURCE_CHANGED');
    }
  }
  return valuationBasis;
}

export async function listInventoryAdjustmentValuationReconciliations(db, actor, countId, { asOf } = {}) {
  const keys = scope(actor, countId, ['accounting_manager', 'controller']);
  validateCutoff(asOf);
  const { rows: [report] } = await db.query(`${reconciliationClock}
    SELECT clock.zone AS "timeZone", ARRAY(
      SELECT row_to_json(entry) FROM (
        SELECT ${columns}, ${comparisonFields}, ${successorColumn}, ${reviewAfterCutoffColumn}
        FROM erp_inventory_adjustment_valuation_reconciliation record
        JOIN erp_inventory_adjustment_valuation_basis basis ON basis.id = record.basis_id
        WHERE record.company_id = $1 AND record.branch_id = $2 AND record.count_id = $3
          AND (clock.cutoff IS NULL OR record.created_at < clock.cutoff)
        ORDER BY record.sequence DESC LIMIT $4
      ) entry
    ) AS reconciliations FROM erp_inventory_count CROSS JOIN clock
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND status = 'APPROVED'`, [...keys, pageSize + 1, asOf ?? null]);
  if (!report) fail(404, 'Contagem aprovada não encontrada nesta filial.', 'INVENTORY_ADJUSTMENT_NOT_FOUND');
  return { ...(asOf === undefined ? {} : { asOf, timeZone: report.timeZone }),
    reconciliations: report.reconciliations.slice(0, pageSize).map(row => exposeComparison(reviewAtCutoff(row))),
    truncated: report.reconciliations.length > pageSize };
}

export async function getInventoryAdjustmentValuationReconciliationDossier(db, actor, countId, reconciliationId, { asOf } = {}) {
  const keys = scope(actor, countId, ['accounting_manager', 'controller']);
  if (typeof reconciliationId !== 'string' || !uuid.test(reconciliationId)) {
    fail(404, 'Conferência de valoração não encontrada.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_NOT_FOUND');
  }
  validateCutoff(asOf);
  const { rows: [stored] } = await db.query(`${reconciliationClock}
    SELECT ${columns}, ${successorColumn}, zone AS "timeZone",
    ${reviewAfterCutoffColumn},
    jsonb_build_object('id', basis.id, 'countId', basis.count_id, 'movementId', basis.movement_id::text,
      'currency', basis.currency, 'unitCostMinor', basis.unit_cost_minor::text, 'quantityDelta', basis.quantity_delta::text,
      'valueDeltaMinor', basis.value_delta_minor::text, 'evidenceReference', basis.evidence_reference,
      'reason', basis.reason, 'status', CASE WHEN basis.reviewed_at >= clock.cutoff THEN 'PENDING'
        WHEN clock.cutoff IS NOT NULL AND basis.status = 'WITHDRAWN' AND NOT EXISTS (
          SELECT 1 FROM erp_inventory_adjustment_basis_withdrawal withdrawal
          WHERE withdrawal.basis_id = basis.id AND withdrawal.status = 'APPROVED' AND withdrawal.reviewed_at < clock.cutoff
        ) THEN 'APPROVED' ELSE basis.status END,
      'createdBy', basis.created_by, 'createdAt', basis.created_at,
      'reviewedBy', CASE WHEN basis.reviewed_at >= clock.cutoff THEN NULL ELSE basis.reviewed_by END,
      'reviewedAt', CASE WHEN basis.reviewed_at >= clock.cutoff THEN NULL ELSE basis.reviewed_at END,
      'reviewReason', CASE WHEN basis.reviewed_at >= clock.cutoff THEN NULL ELSE basis.review_reason END) AS "valuationBasis"
    FROM erp_inventory_adjustment_valuation_reconciliation record CROSS JOIN clock
    JOIN erp_inventory_adjustment_valuation_basis basis ON basis.id = record.basis_id
      AND basis.company_id = record.company_id AND basis.branch_id = record.branch_id AND basis.count_id = record.count_id
    WHERE record.company_id = $1 AND record.branch_id = $2 AND record.count_id = $3 AND record.id = $4
      AND (clock.cutoff IS NULL OR record.created_at < clock.cutoff)`, [...keys, reconciliationId, asOf ?? null]);
  if (!stored) fail(404, 'Conferência de valoração não encontrada.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_NOT_FOUND');

  const { valuationBasis, timeZone, ...storedDeclaration } = stored;
  const declaration = reviewAtCutoff(storedDeclaration);
  const comparison = compareDeclaration(declaration, valuationBasis);
  const adjustment = await readInventoryAdjustment(db, actor, countId);
  return {
    schemaVersion: 1,
    ...(asOf === undefined ? {} : { asOf, timeZone }),
    reconciliation: { ...declaration, mismatches: comparison.filter(row => !row.matches).map(row => row.field) },
    valuationBasis,
    comparison,
    currentTrace: {
      status: adjustment.status,
      movementConfirmed: adjustment.status === 'TRACE_CONFIRMED' && adjustment.movements[0].id === declaration.movementId,
    },
    postingReadiness: { status: 'BLOCKED', blockers: adjustment.postingReadiness.blockers },
  };
}

export async function listInventoryAdjustmentValuationReconciliationQueue(db, actor, {
  status, sku, currency, direction, comparison, mismatch, trace, reference, createdFrom, createdTo, reviewAsOf, cursor, limit = 50,
  reviewAgeBand, reviewedFrom, reviewedTo, minVarianceMinor, maxVarianceMinor, asOf,
} = {}) {
  const scope = branchScope(actor, ['accounting_manager', 'controller']);
  if ((createdFrom !== undefined && !isBusinessDate(createdFrom)) || (createdTo !== undefined && !isBusinessDate(createdTo))
    || (createdFrom && createdTo && createdFrom > createdTo)) {
    fail(400, 'Informe datas de criação válidas e em ordem.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_DATES');
  }
  if ((reviewedFrom !== undefined && !isBusinessDate(reviewedFrom)) || (reviewedTo !== undefined && !isBusinessDate(reviewedTo))
    || (reviewedFrom && reviewedTo && reviewedFrom > reviewedTo)) {
    fail(400, 'Informe datas de parecer válidas e em ordem.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_REVIEW_DATES');
  }
  if (reviewAsOf !== undefined && !isBusinessDate(reviewAsOf)) {
    fail(400, 'Informe uma data válida para contar os dias em revisão.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_REVIEW_DATE');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida para as conferências.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_CUTOFF');
  }
  if (reviewAgeBand !== undefined && !['DAYS_0_TO_2', 'DAYS_3_TO_7', 'DAYS_8_OR_MORE', 'CREATED_AFTER'].includes(reviewAgeBand)) {
    fail(400, 'Informe uma faixa válida de tempo em revisão.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_REVIEW_AGE_BAND');
  }
  if (status !== undefined && !statuses.includes(status)) {
    fail(400, 'Informe uma situação válida da conferência.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_STATUS');
  }
  const product = typeof sku === 'string' ? sku.trim() : '';
  if (sku !== undefined && (!product || product.length > 120 || product.includes('\0'))) {
    fail(400, 'Informe um SKU válido.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_SKU');
  }
  const documentedCurrency = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (currency !== undefined && !/^[A-Z]{3}$/.test(documentedCurrency)) {
    fail(400, 'Informe uma moeda válida da base documental.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_CURRENCY');
  }
  const varianceBounds = [minVarianceMinor, maxVarianceMinor].filter(value => value !== undefined);
  if (varianceBounds.length && (!documentedCurrency ||
      varianceBounds.some(value => typeof value !== 'string' || !/^(0|[1-9]\d{0,42})$/.test(value)) ||
      (varianceBounds.length === 2 && BigInt(minVarianceMinor) > BigInt(maxVarianceMinor)))) {
    fail(400, 'Informe a moeda documental e limites inteiros não negativos em ordem para a diferença de valor.',
      'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_VARIANCE_RANGE');
  }
  if (direction !== undefined && !['SHORTAGE', 'SURPLUS'].includes(direction)) {
    fail(400, 'Informe uma direção válida da diferença física.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_DIRECTION');
  }
  if (comparison !== undefined && !comparisons.includes(comparison)) {
    fail(400, 'Informe uma classificação válida da conferência.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_COMPARISON');
  }
  if (mismatch !== undefined && (typeof mismatch !== 'string' || !Object.hasOwn(mismatchFields, mismatch))) {
    fail(400, 'Informe um tipo válido de divergência.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_MISMATCH');
  }
  if (trace !== undefined && !['CONFIRMED', 'UNCONFIRMED'].includes(trace)) {
    fail(400, 'Informe uma situação válida para o rastreio atual.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_TRACE');
  }
  const referenceTerm = typeof reference === 'string' ? reference.trim() : '';
  if (reference !== undefined && (!referenceTerm || referenceTerm.length > 160 || /[\u0000-\u001f\u007f]/.test(reference))) {
    fail(400, 'Informe um trecho válido da referência da valoração.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_REFERENCE');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9]\d{0,18}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)) {
    fail(400, 'Informe um cursor válido da fila.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_CURSOR');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite inteiro entre 1 e 100.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_LIMIT');
  }
  const filters = { status: status ?? null, sku: product || null, cursor: cursor ?? null, limit: size,
    ...(comparison === undefined ? {} : { comparison }), ...(mismatch === undefined ? {} : { mismatch }),
    ...(trace === undefined ? {} : { trace }), ...(direction === undefined ? {} : { direction }),
    ...(documentedCurrency ? { currency: documentedCurrency } : {}), ...(referenceTerm ? { reference: referenceTerm } : {}),
    ...(minVarianceMinor === undefined ? {} : { minVarianceMinor }), ...(maxVarianceMinor === undefined ? {} : { maxVarianceMinor }),
    ...(createdFrom ? { createdFrom } : {}), ...(createdTo ? { createdTo } : {}),
    ...(reviewedFrom ? { reviewedFrom } : {}), ...(reviewedTo ? { reviewedTo } : {}),
    ...(asOf === undefined ? {} : { asOf }), ...(reviewAsOf ? { reviewAsOf } : {}), ...(reviewAgeBand ? { reviewAgeBand } : {}) };
  const { rows: result } = await db.query(`WITH branch_clock AS (
    SELECT ${inventoryBranchZone} AS zone
    FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
    WHERE branch.company_id = $1 AND branch.id = $2
  ), review_clock AS (
    SELECT zone, coalesce($15::date, $21::date, (statement_timestamp() AT TIME ZONE zone)::date) AS as_of,
      (($21::date + 1)::timestamp AT TIME ZONE zone) AS cutoff
    FROM branch_clock
  ), compared AS (
    SELECT record.id, record.sequence, record.movement_id, count_row.id AS "countId", count_row.sku,
      basis.id AS basis_id, basis.currency, basis.value_delta_minor,
      CASE WHEN record.currency = basis.currency THEN record.value_delta_minor - basis.value_delta_minor END AS amount_variance,
      visible.status, visible.reviewed_at, review_clock.as_of - (record.created_at AT TIME ZONE review_clock.zone)::date AS age_days,
      count_row.counted_quantity - count_row.expected_on_hand AS delta,
      array_remove(ARRAY[${mismatchCases}], NULL) AS mismatches
    FROM erp_inventory_adjustment_valuation_reconciliation record
    JOIN erp_inventory_count count_row ON count_row.company_id = record.company_id
      AND count_row.branch_id = record.branch_id AND count_row.id = record.count_id
    JOIN erp_inventory_adjustment_valuation_basis basis ON basis.id = record.basis_id
    CROSS JOIN review_clock
    CROSS JOIN LATERAL (
      SELECT CASE WHEN record.reviewed_at >= review_clock.cutoff THEN 'PENDING' ELSE record.status END AS status,
        CASE WHEN review_clock.cutoff IS NULL OR record.reviewed_at < review_clock.cutoff THEN record.reviewed_at END AS reviewed_at
    ) visible
    WHERE record.company_id = $1 AND record.branch_id = $2
      AND (review_clock.cutoff IS NULL OR record.created_at < review_clock.cutoff)
      AND ($3::text IS NULL OR visible.status = $3)
      AND ($4::text IS NULL OR count_row.sku = $4)
      AND ($11::text IS NULL OR basis.currency = $11)
      AND ($12::text IS NULL OR strpos(lower(record.valuation_reference), lower($12)) > 0)
      AND ($13::date IS NULL OR record.created_at >= ($13::date::timestamp AT TIME ZONE review_clock.zone))
      AND ($14::date IS NULL OR record.created_at < (($14::date + 1)::timestamp AT TIME ZONE review_clock.zone))
      AND ($17::date IS NULL OR visible.reviewed_at >= ($17::date::timestamp AT TIME ZONE review_clock.zone))
      AND ($18::date IS NULL OR visible.reviewed_at < (($18::date + 1)::timestamp AT TIME ZONE review_clock.zone))
  ), documented AS (
    SELECT * FROM compared
    WHERE ($5::boolean IS NULL OR (cardinality(mismatches) = 0) = $5)
      AND ($8::text IS NULL OR $8 = ANY(mismatches))
      AND ($10::text IS NULL OR ($10 = 'SHORTAGE' AND delta < 0) OR ($10 = 'SURPLUS' AND delta > 0))
      AND ($19::numeric IS NULL OR abs(amount_variance) >= $19)
      AND ($20::numeric IS NULL OR abs(amount_variance) <= $20)
  ), traced AS (
    SELECT candidate."countId", trace.status, trace.movement_id
    FROM (SELECT DISTINCT "countId", sku, delta FROM documented) candidate
    ${inventoryAdjustmentTraceJoin}
  ), verified AS (
    SELECT documented.id, documented.sequence, documented.sku, documented.mismatches, traced.status AS trace_status,
      documented.basis_id, documented.currency, documented.value_delta_minor, documented.amount_variance,
      documented.status, documented.reviewed_at, documented.age_days,
      (traced.status = 'TRACE_CONFIRMED' AND traced.movement_id = documented.movement_id) AS movement_confirmed
    FROM documented JOIN traced USING ("countId")
  ), review_bands AS (
    SELECT *, CASE WHEN status = 'PENDING' THEN CASE
      WHEN age_days < 0 THEN 'CREATED_AFTER'
      WHEN age_days <= 2 THEN 'DAYS_0_TO_2'
      WHEN age_days <= 7 THEN 'DAYS_3_TO_7'
      ELSE 'DAYS_8_OR_MORE'
    END END AS review_age_band
    FROM verified WHERE $9::boolean IS NULL OR movement_confirmed = $9
  ), filtered AS (
    SELECT * FROM review_bands WHERE $16::text IS NULL OR review_age_band = $16
  ), bases AS (
    SELECT basis_id, currency, value_delta_minor, count(*) AS reconciliation_count
    FROM filtered GROUP BY basis_id, currency, value_delta_minor
  ), by_currency AS (
    SELECT currency, sum(reconciliation_count)::text AS "reconciliationCount", count(*)::text AS "basisCount",
      coalesce(sum(-value_delta_minor) FILTER (WHERE value_delta_minor < 0), 0)::text AS "shortageMinor",
      coalesce(sum(value_delta_minor) FILTER (WHERE value_delta_minor > 0), 0)::text AS "surplusMinor"
    FROM bases GROUP BY currency
  ), variance_by_currency AS (
    SELECT currency, count(amount_variance)::text AS "sameCurrencyCount",
      (count(*) FILTER (WHERE amount_variance IS NULL))::text AS "differentCurrencyCount",
      coalesce(sum(amount_variance) FILTER (WHERE amount_variance > 0), 0)::text AS "aboveDocumentedMinor",
      coalesce(sum(-amount_variance) FILTER (WHERE amount_variance < 0), 0)::text AS "belowDocumentedMinor",
      coalesce(sum(amount_variance), 0)::text AS "netMinor"
    FROM filtered GROUP BY currency
  ), counts AS (
    SELECT json_build_object('total', count(*)::text, 'matched', (count(*) FILTER (WHERE cardinality(mismatches) = 0))::text,
      'mismatched', (count(*) FILTER (WHERE cardinality(mismatches) > 0))::text,
      'traceConfirmed', (count(*) FILTER (WHERE movement_confirmed))::text,
      'traceUnconfirmed', (count(*) FILTER (WHERE NOT movement_confirmed))::text,
      'byMismatch', json_build_object(${mismatchTotals})) AS summary,
      coalesce((SELECT json_agg(by_currency ORDER BY currency) FROM by_currency), '[]'::json) AS "totalsByCurrency",
      coalesce((SELECT json_agg(variance_by_currency ORDER BY currency) FROM variance_by_currency), '[]'::json) AS "varianceByCurrency"
    FROM filtered
  ), aging AS (
    SELECT json_build_object(
        'asOf', (SELECT to_char(as_of, 'YYYY-MM-DD') FROM review_clock),
        'timeZone', (SELECT zone FROM review_clock),
        'days0To2', (count(*) FILTER (WHERE review_age_band = 'DAYS_0_TO_2'))::text,
        'days3To7', (count(*) FILTER (WHERE review_age_band = 'DAYS_3_TO_7'))::text,
        'days8OrMore', (count(*) FILTER (WHERE review_age_band = 'DAYS_8_OR_MORE'))::text,
        'createdAfter', (count(*) FILTER (WHERE review_age_band = 'CREATED_AFTER'))::text
      ) AS "pendingAging"
    FROM review_bands
  ), page AS (
    SELECT * FROM filtered
    WHERE $6::bigint IS NULL OR sequence < $6
    ORDER BY sequence DESC LIMIT $7
  )
  SELECT record.id, page.sequence::text, record.count_id AS "countId", page.sku,
    record.valuation_reference AS "valuationReference", page.status, record.created_by AS "createdBy",
    record.created_at AS "createdAt", page.reviewed_at AS "reviewedAt", page.mismatches,
    page.amount_variance::text AS "amountVarianceMinor",
    CASE WHEN page.status = 'PENDING' AND page.age_days >= 0 THEN page.age_days END AS "reviewAgeDays",
    json_build_object('movementId', record.movement_id::text, 'currency', record.currency,
      'quantityDelta', record.quantity_delta::text, 'valueDeltaMinor', record.value_delta_minor::text) AS declared,
    json_build_object('movementId', basis.movement_id::text, 'currency', basis.currency,
      'quantityDelta', basis.quantity_delta::text, 'valueDeltaMinor', basis.value_delta_minor::text) AS documented,
    json_build_object('status', page.trace_status, 'movementConfirmed', page.movement_confirmed) AS "currentTrace",
    counts.summary, counts."totalsByCurrency", counts."varianceByCurrency",
    aging."pendingAging", (SELECT zone FROM branch_clock) AS "timeZone"
  FROM counts CROSS JOIN aging
  LEFT JOIN page ON true
  LEFT JOIN erp_inventory_adjustment_valuation_reconciliation record ON record.id = page.id
  LEFT JOIN erp_inventory_adjustment_valuation_basis basis ON basis.id = page.basis_id
  ORDER BY page.sequence DESC`, [...scope, filters.status, filters.sku,
    comparison === undefined ? null : comparison === 'MATCHED', filters.cursor, size + 1, mismatch ?? null,
    trace === undefined ? null : trace === 'CONFIRMED', direction ?? null, documentedCurrency || null, referenceTerm || null,
    createdFrom ?? null, createdTo ?? null, reviewAsOf ?? null, reviewAgeBand ?? null, reviewedFrom ?? null, reviewedTo ?? null,
    minVarianceMinor ?? null, maxVarianceMinor ?? null, asOf ?? null]);
  const { summary, totalsByCurrency, varianceByCurrency, pendingAging, timeZone } = result[0];
  const rows = result.filter(row => row.id !== null);
  const page = rows.slice(0, size);
  return {
    reconciliations: page.map(({ sequence, summary, totalsByCurrency, varianceByCurrency, pendingAging, timeZone, ...entry }) => entry),
    filters, summary, totalsByCurrency, varianceByCurrency, pendingAging,
    ...(asOf || createdFrom || createdTo || reviewedFrom || reviewedTo ? { timeZone } : {}),
    truncated: rows.length > size,
    nextCursor: rows.length > size ? page.at(-1).sequence : null,
  };
}

export async function exportInventoryAdjustmentValuationReconciliationQueue(db, actor, filters) {
  return { schemaVersion: 1, ...await listInventoryAdjustmentValuationReconciliationQueue(db, actor, filters) };
}

export async function createInventoryAdjustmentValuationReconciliation(client, actor, countId, input = {}) {
  const keys = scope(actor, countId, ['accounting_manager']);
  const valuationReference = requiredText(input.valuationReference, 160, 'a referência de valoração');
  const reason = requiredText(input.reason, 400, 'a justificativa');
  const { movementId, quantityDelta, valueDeltaMinor, supersedesId } = input;
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  if (typeof movementId !== 'string' || !/^[1-9]\d{0,18}$/.test(movementId) || !/^[A-Z]{3}$/.test(currency)
    || typeof quantityDelta !== 'string' || !/^(?:0|-?[1-9]\d{0,15})$/.test(quantityDelta)
    || typeof valueDeltaMinor !== 'string' || !/^(?:0|-?[1-9]\d{0,41})$/.test(valueDeltaMinor)
    || (supersedesId !== undefined && (typeof supersedesId !== 'string' || !uuid.test(supersedesId)))) {
    fail(400, 'Informe movimento e valores inteiros exatos em texto e uma moeda de três letras.',
      'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_INPUT');
  }
  const basis = await approvedBasis(client, actor, countId);
  if (supersedesId !== undefined) {
    const { rows: [previous] } = await client.query(`SELECT status, basis_id AS "basisId"
      FROM erp_inventory_adjustment_valuation_reconciliation
      WHERE company_id = $1 AND branch_id = $2 AND count_id = $3 AND id = $4`, [...keys, supersedesId]);
    if (!previous) fail(404, 'Conferência anterior de valoração não encontrada nesta contagem.',
      'INVENTORY_ADJUSTMENT_RECONCILIATION_NOT_FOUND');
    if (previous.status !== 'REJECTED' || previous.basisId !== basis.id) {
      fail(409, 'A reapresentação exige uma conferência rejeitada da mesma base documental.',
        'INVENTORY_ADJUSTMENT_RECONCILIATION_PREDECESSOR');
    }
  }
  const { rows: [record] } = await client.query(`INSERT INTO erp_inventory_adjustment_valuation_reconciliation AS record
      (company_id, branch_id, count_id, id, basis_id, valuation_reference, movement_id, currency, quantity_delta, value_delta_minor,
        reason, created_by, supersedes_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), basis.id, valuationReference, movementId, currency, quantityDelta, valueDeltaMinor, reason, actor.id,
    supersedesId ?? null]);
  if (!record) fail(409, 'A contagem já possui uma conferência em revisão ou aprovada, ou o registro anterior já foi reapresentado.',
    'INVENTORY_ADJUSTMENT_RECONCILIATION_EXISTS');
  return { ...record, mismatches: mismatches(record, basis) };
}

export async function reviewInventoryAdjustmentValuationReconciliation(client, actor, countId, reconciliationId, input = {}) {
  const keys = scope(actor, countId, ['controller']);
  if (typeof reconciliationId !== 'string' || !uuid.test(reconciliationId)) {
    fail(404, 'Conferência de valoração não encontrada.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_NOT_FOUND');
  }
  if (!['approve', 'reject'].includes(input.decision)) {
    fail(400, 'Informe aprovação ou rejeição.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_INVALID_DECISION');
  }
  const reason = requiredText(input.reason, 400, 'a justificativa');
  const params = [...keys, reconciliationId];
  const { rows: [stored] } = await client.query(`SELECT ${columns}, ${comparisonFields}
    FROM erp_inventory_adjustment_valuation_reconciliation record
    JOIN erp_inventory_adjustment_valuation_basis basis ON basis.id = record.basis_id
    WHERE record.company_id = $1 AND record.branch_id = $2 AND record.count_id = $3 AND record.id = $4
    FOR UPDATE OF record`, params);
  if (!stored) fail(404, 'Conferência de valoração não encontrada.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_NOT_FOUND');
  const current = exposeComparison(stored);
  if (current.createdBy === actor.id) fail(403, 'A conferência exige revisão independente.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_SEGREGATION');
  if (current.status !== 'PENDING') fail(409, 'A conferência já recebeu uma decisão.', 'INVENTORY_ADJUSTMENT_RECONCILIATION_REVIEWED');
  if (input.decision === 'approve') {
    const basis = await approvedBasis(client, actor, countId);
    if (basis.id !== current.basisId || mismatches(current, basis).length) {
      fail(409, 'A valoração declarada diverge da base documental do movimento conferido.',
        'INVENTORY_ADJUSTMENT_RECONCILIATION_MISMATCH');
    }
  }
  const { rows: [record] } = await client.query(`UPDATE erp_inventory_adjustment_valuation_reconciliation AS record
    SET status = $5, review_reason = $6, reviewed_by = $7, reviewed_at = greatest(clock_timestamp(), created_at)
    WHERE company_id = $1 AND branch_id = $2 AND count_id = $3 AND id = $4 RETURNING ${columns}`,
  [...params, input.decision === 'approve' ? 'APPROVED' : 'REJECTED', reason, actor.id]);
  return { ...record, mismatches: current.mismatches };
}
