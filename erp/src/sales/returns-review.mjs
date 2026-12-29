import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = new Set(['controller', 'sales_manager', 'treasury']);
const exceptions = new Set(['REFUND_DUE', 'RECONCILIATION_PENDING', 'CEILING_UNKNOWN']);
const refundProgressStates = new Set(['NO_REFUND', 'PARTIAL', 'FULL']);
const refundReconciliationStates = new Set(['NO_REFUND', 'PENDING', 'PARTIAL', 'RECONCILED']);
const bankEvidenceIssues = new Set(['NO_RECORDED_LINK', 'STATEMENT_ENTRY_UNAVAILABLE', 'REFUND_LINK_MISMATCH',
  'CURRENCY_MISMATCH', 'DIRECTION_MISMATCH', 'AMOUNT_MISMATCH']);
const lotStockStatuses = new Set(['MATCHED', 'MISSING', 'DIVERGENT', 'NO_LOT']);
const returnMovementStatuses = new Set(['MATCHED', 'MISSING', 'EXTRA', 'DIVERGENT']);
const returnMovementSelections = new Set(['ALL', 'ISSUES', ...returnMovementStatuses]);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const cursorInstant = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{6}Z$/;
const invoiceWorklistCursorScope = 1;

function readCursor(value, scopeKey, exception, windowKey) {
  if (value === undefined) return [null, null, null];
  const maxLength = scopeKey === undefined ? 1200 : 2400;
  if (typeof value === 'string' && value.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(value)) {
    try {
      const bytes = Buffer.from(value, 'base64url');
      const position = JSON.parse(bytes.toString('utf8'));
      const length = windowKey !== undefined ? 6 : scopeKey === undefined ? 3 : exception === undefined ? 4 : 5;
      const exceptionKey = windowKey === undefined ? exception : exception ?? null;
      if (Array.isArray(position) && position.length === length && position[3] === scopeKey && position[4] === exceptionKey
        && position[5] === windowKey
        && bytes.toString('base64url') === value) {
        const [instant, orderId, documentId] = position;
        const date = typeof instant === 'string' && cursorInstant.exec(instant)?.[1];
        if (date && isBusinessDate(date) && typeof orderId === 'string' && uuid.test(orderId)
          && typeof documentId === 'string' && documentId.trim().length > 0 && documentId.length <= 120 && !documentId.includes('\0')) {
          return [instant, orderId, documentId];
        }
      }
    } catch {
      // Fall through to the validation error for a malformed cursor.
    }
  }
  fail(400, 'Informe um cursor válido para esta consulta.', 'SALES_RETURN_REVIEW_INVALID_FILTER');
}

function residualCredit(document, refunds) {
  return `greatest((${document}->>'amountMinor')::numeric - (${refunds}), 0)`;
}

function matchesReturnItem(sku, lotCode) {
  return `((${sku} IS NULL AND ${lotCode} IS NULL) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(document->'items') item
      WHERE (${sku} IS NULL OR item->>'sku' = ${sku})
        AND (${lotCode} IS NULL OR item->>'lotCode' = ${lotCode})
    ))`;
}

function reviewedQuery(invoiceId, {
  returnId = 'NULL::text', refundId = 'NULL::text', refundFrom = 'NULL::date', refundTo = 'NULL::date',
  sku = 'NULL::text', lotCode = 'NULL::text', pendingAging = false, bankEvidence,
} = {}) {
  const refundDay = "(refund->>'occurredAt')::timestamptz AT TIME ZONE selected.zone";
  const pendingAtMinimumAge = `$15::integer IS NOT NULL AND bank.id IS NULL
      AND (${refundDay})::date <= selected.aging_day - $15::integer
      AND ($13::text IS NULL OR ($13 = 'LINK_UNCONFIRMED') = (refund->'reconciliation'->>'statementEntryId' IS NOT NULL))`;
  return `WITH scope AS (
  SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
              ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
                                                  THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
  FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
  WHERE branch.company_id = $1 AND branch.id = $2
), last_day AS (
  SELECT zone, coalesce($4::date, (statement_timestamp() AT TIME ZONE zone)::date) AS through
    ${pendingAging ? ", coalesce($16::date, (statement_timestamp() AT TIME ZONE zone)::date) AS aging_day" : ''}
  FROM scope
), bounds AS (
  SELECT zone, coalesce($3::date, greatest(date '0001-01-01', through - 29)) AS since, through
    ${pendingAging ? ', aging_day' : ''} FROM last_day
), invoice_dossier AS (
  SELECT jsonb_build_object('currency', sale.snapshot->>'currency',
    'totalMinor', invoice->>'totalMinor', 'outstandingMinor', invoice->>'outstandingMinor',
    'refundableMinor', invoice->>'refundableMinor') AS info, invoice->'items' AS items
  FROM erp_sales_order sale CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'invoices') invoice
  WHERE ${invoiceId} IS NOT NULL AND sale.company_id = $1 AND sale.branch_id = $2 AND sale.id = $8
    AND invoice->>'id' = ${invoiceId}
  LIMIT 1
), selected AS MATERIALIZED (
  SELECT sale.id AS order_id, sale.snapshot->>'currency' AS currency, sale.snapshot->'refunds' AS refunds,
         sale.snapshot->'invoices' AS invoices,
         document, (document->>'occurredAt')::timestamptz AS occurred_at, bounds.zone ${pendingAging ? ', bounds.aging_day' : ''}
  FROM erp_sales_order sale CROSS JOIN bounds
  CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'returns') document
  WHERE sale.company_id = $1 AND sale.branch_id = $2 AND ($5::text IS NULL OR sale.snapshot->>'currency' = $5)
    AND ($8::uuid IS NULL OR sale.id = $8)
    AND (${returnId} IS NULL OR document->>'id' = ${returnId})
    AND (${invoiceId} IS NOT NULL OR ${matchesReturnItem(sku, lotCode)})
    AND ((${refundId} IS NULL AND ${refundFrom} IS NULL AND ${refundTo} IS NULL) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(sale.snapshot->'refunds') refund
      WHERE refund->>'returnId' = document->>'id'
        AND (${refundId} IS NULL OR refund->>'id' = ${refundId})
        AND (${refundFrom} IS NULL OR (refund->>'occurredAt')::timestamptz >= (${refundFrom}::timestamp AT TIME ZONE bounds.zone))
        AND (${refundTo} IS NULL OR (refund->>'occurredAt')::timestamptz < ((${refundTo} + 1)::timestamp AT TIME ZONE bounds.zone))
    ))
    AND ((${invoiceId} IS NULL
      AND (document->>'occurredAt')::timestamptz >= (bounds.since::timestamp AT TIME ZONE bounds.zone)
      AND (document->>'occurredAt')::timestamptz < ((bounds.through + 1)::timestamp AT TIME ZONE bounds.zone))
      OR (EXISTS (SELECT 1 FROM invoice_dossier) AND document->>'invoiceId' = ${invoiceId}))
), reviewed AS MATERIALIZED (
  SELECT selected.*, totals.rows, totals.pending, totals.reconciled, totals.unconfirmed
    ${pendingAging ? ', totals.aged_pending, totals.oldest_aged_pending' : ''}
  FROM selected CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_agg(jsonb_build_object('refundId', refund->>'id', 'amountMinor', refund->>'amountMinor',
        'occurredAt', refund->>'occurredAt', 'statementEntryId', bank.id,
        'status', CASE WHEN bank.id IS NOT NULL THEN 'RECONCILED'
                       WHEN refund->'reconciliation'->>'statementEntryId' IS NOT NULL THEN 'LINK_UNCONFIRMED'
                       ELSE 'PENDING' END)
        || CASE WHEN ${invoiceId} IS NULL THEN '{}'::jsonb
                ELSE jsonb_build_object('reconciliation', refund->'reconciliation',
                  'reconciliationHistory', coalesce(nullif(refund->'reconciliationHistory', 'null'::jsonb), '[]'::jsonb)) END
        ${bankEvidence ? `|| CASE WHEN ${bankEvidence} THEN jsonb_build_object('bankEvidence', jsonb_build_object(
          'recordedStatementEntryId', refund->'reconciliation'->>'statementEntryId',
          'issues', CASE
            WHEN bank.id IS NOT NULL THEN ARRAY[]::text[]
            WHEN refund->'reconciliation'->>'statementEntryId' IS NULL THEN ARRAY['NO_RECORDED_LINK']
            WHEN observed.id IS NULL THEN ARRAY['STATEMENT_ENTRY_UNAVAILABLE']
            ELSE array_remove(ARRAY[
              CASE WHEN observed.matched_sale_id IS DISTINCT FROM selected.order_id
                OR observed.matched_refund_id IS DISTINCT FROM refund->>'id' THEN 'REFUND_LINK_MISMATCH' END,
              CASE WHEN observed.currency IS DISTINCT FROM selected.currency THEN 'CURRENCY_MISMATCH' END,
              CASE WHEN observed.direction IS DISTINCT FROM 'DEBIT' THEN 'DIRECTION_MISMATCH' END,
              CASE WHEN observed.amount_minor IS DISTINCT FROM (refund->>'amountMinor')::numeric THEN 'AMOUNT_MISMATCH' END
            ], NULL)
          END)) ELSE '{}'::jsonb END` : ''}
        ORDER BY (refund->>'occurredAt')::timestamptz, refund->>'id'), '[]') AS rows,
      coalesce(sum((refund->>'amountMinor')::numeric) FILTER (WHERE bank.id IS NULL), 0) AS pending,
      coalesce(sum((refund->>'amountMinor')::numeric) FILTER (
        WHERE bank.id IS NULL AND refund->'reconciliation'->>'statementEntryId' IS NOT NULL), 0) AS unconfirmed,
      coalesce(sum((refund->>'amountMinor')::numeric) FILTER (WHERE bank.id IS NOT NULL), 0) AS reconciled
      ${pendingAging ? `, coalesce(sum((refund->>'amountMinor')::numeric) FILTER (WHERE ${pendingAtMinimumAge}), 0) AS aged_pending,
      min((${refundDay})::date) FILTER (WHERE ${pendingAtMinimumAge}) AS oldest_aged_pending` : ''}
    FROM jsonb_array_elements(selected.refunds) refund
    LEFT JOIN erp_bank_statement_entry bank ON bank.company_id = $1 AND bank.branch_id = $2
      AND bank.matched_sale_id = selected.order_id AND bank.matched_refund_id = refund->>'id'
      AND bank.id::text = refund->'reconciliation'->>'statementEntryId'
      AND bank.currency = selected.currency AND bank.direction = 'DEBIT' AND bank.amount_minor = (refund->>'amountMinor')::numeric
    ${bankEvidence ? `LEFT JOIN erp_bank_statement_entry observed ON ${bankEvidence} AND bank.id IS NULL
      AND observed.company_id = $1 AND observed.branch_id = $2
      AND observed.id::text = refund->'reconciliation'->>'statementEntryId'` : ''}
    WHERE refund->>'returnId' = document->>'id'
  ) totals
), classified AS (
  SELECT reviewed.*, balance.residual, invoice.refundable, invoice.found AS invoice_found,
    CASE WHEN invoice.refundable IS NOT NULL THEN least(balance.residual, invoice.refundable) END AS eligible,
    CASE WHEN pending + reconciled = 0 THEN 'NO_REFUND'
         WHEN balance.residual > 0 THEN 'PARTIAL' ELSE 'FULL' END AS progress,
    CASE WHEN pending + reconciled = 0 THEN 'NO_REFUND'
         WHEN reconciled = 0 THEN 'PENDING'
         WHEN pending = 0 THEN 'RECONCILED' ELSE 'PARTIAL' END AS reconciliation_status
  FROM reviewed CROSS JOIN LATERAL (
    SELECT ${residualCredit('document', 'pending + reconciled')} AS residual
  ) balance
  LEFT JOIN LATERAL (
    SELECT (row->>'refundableMinor')::numeric AS refundable, true AS found FROM jsonb_array_elements(reviewed.invoices) row
    WHERE row->>'id' = document->>'invoiceId' LIMIT 1
  ) invoice ON true
)`;
}

function returnLotEvidence(items, returnId) {
  return `WITH expected AS (
    SELECT item->>'sku' AS sku, item->>'lotCode' AS lot_code, sum((item->>'quantity')::numeric) AS quantity
    FROM jsonb_array_elements(${items}) item WHERE item->>'lotCode' IS NOT NULL
    GROUP BY 1, 2
  ), recorded AS (
    SELECT report.lot_sku AS sku, report.lot_code, sum(event.quantity) AS quantity,
      jsonb_agg(event.id ORDER BY event.id) AS events
    FROM (
      SELECT DISTINCT effect->>'id' AS id
      FROM jsonb_array_elements(sale.snapshot->'stockEffects') effect
      WHERE effect->>'kind' = 'RETURN' AND effect->>'reference' = ${returnId}
    ) effects
    JOIN erp_production_lot_stock_event event ON event.sale_order_id = sale.id
      AND event.sale_stock_effect_id = effects.id AND event.action = 'sale_return'
    JOIN erp_production_report report ON report.id = event.report_id
      AND report.company_id = $1 AND report.lot_branch_id = $2
    GROUP BY 1, 2
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('sku', sku, 'lotCode', lot_code,
    'expectedQuantity', coalesce(expected.quantity, 0)::text, 'recordedQuantity', coalesce(recorded.quantity, 0)::text,
    'differenceQuantity', (coalesce(recorded.quantity, 0) - coalesce(expected.quantity, 0))::text,
    'status', CASE WHEN recorded.quantity IS NULL THEN 'MISSING'
      WHEN expected.quantity = recorded.quantity THEN 'MATCHED' ELSE 'DIVERGENT' END,
    'eventIds', coalesce(recorded.events, '[]'::jsonb)) ORDER BY sku, lot_code), '[]'::jsonb)
  FROM expected FULL JOIN recorded USING (sku, lot_code)`;
}

const invoiceQuantityEvidenceQuery = `WITH billed AS (
  SELECT item->>'shipmentId' AS shipment_id, item->>'sku' AS sku, sum((item->>'quantity')::numeric) AS quantity
  FROM invoice_dossier
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(items) = 'array' THEN items END) item
  GROUP BY 1, 2
), returned AS (
  SELECT item->>'shipmentId' AS shipment_id, item->>'sku' AS sku, sum((item->>'quantity')::numeric) AS quantity
  FROM selected CROSS JOIN LATERAL jsonb_array_elements(document->'items') item
  GROUP BY 1, 2
), coverage AS (
  SELECT shipment_id AS "shipmentId", sku, coalesce(billed.quantity, 0)::text AS "billedQuantity",
    coalesce(returned.quantity, 0)::text AS "returnedQuantity",
    (coalesce(billed.quantity, 0) - coalesce(returned.quantity, 0))::text AS "balanceQuantity",
    CASE WHEN billed.quantity IS NULL THEN 'NOT_BILLED'
      WHEN returned.quantity > billed.quantity THEN 'EXCESS_RETURN'
      WHEN returned.quantity = billed.quantity THEN 'FULLY_RETURNED'
      ELSE 'AVAILABLE' END AS status
  FROM billed FULL JOIN returned USING (shipment_id, sku)
)
SELECT jsonb_build_object('scope', 'INVOICE', 'billedItemsAvailable', EXISTS (SELECT 1 FROM billed), 'rows',
  CASE WHEN EXISTS (SELECT 1 FROM billed)
    THEN ARRAY(SELECT to_jsonb(coverage) FROM coverage ORDER BY "shipmentId" COLLATE "C", sku COLLATE "C")
    ELSE ARRAY[]::jsonb[] END)`;

const query = `${reviewedQuery('$12::text', {
  returnId: '$16::text', refundId: '$17::text', refundFrom: '$20::date', refundTo: '$21::date', bankEvidence: '$22::boolean',
  sku: '$25::text', lotCode: '$26::text',
})}, invoice_allocations AS (
  SELECT order_id, occurred_at, document->>'id' AS return_id,
    CASE WHEN refundable IS NOT NULL THEN least(residual, greatest(0, refundable -
      coalesce(sum(residual) OVER (ORDER BY occurred_at, document->>'id'
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))) END AS allocated
  FROM classified WHERE $12::text IS NOT NULL
), scoped AS MATERIALIZED (
  SELECT *, ($7::text IS NULL
    OR ($7 = 'REFUND_DUE' AND eligible > 0)
    OR ($7 = 'RECONCILIATION_PENDING' AND pending > 0)
    OR ($7 = 'CEILING_UNKNOWN' AND invoice_found AND refundable IS NULL AND residual > 0))
    AND ($13::date IS NULL OR occurred_at < ($13::date::timestamp AT TIME ZONE zone))
    AND ($14::date IS NULL OR occurred_at >= ($14::date::timestamp AT TIME ZONE zone))
    AND ($15::date IS NULL OR occurred_at < (($15::date + 1)::timestamp AT TIME ZONE zone))
    AND ($18::text IS NULL OR progress = $18)
    AND ($19::text IS NULL OR reconciliation_status = $19)
    AND ($29::numeric IS NULL OR (document->>'amountMinor')::numeric >= $29)
    AND ($30::numeric IS NULL OR (document->>'amountMinor')::numeric <= $30)
    AND ($12::text IS NULL OR ${matchesReturnItem('$25::text', '$26::text')}) AS included
  FROM classified
), issue_scope AS (
  SELECT *, included AND ($23::text IS NULL OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(scoped.rows) refund WHERE (refund->'bankEvidence'->'issues') ? $23
    )) AS selected
  FROM scoped
), selected_lot_evidence AS (
  SELECT candidate.*, CASE WHEN $24::text IS NOT NULL OR $27::boolean
    THEN (${returnLotEvidence("candidate.document->'items'", "candidate.document->>'id'")}) END AS lot_evidence
  FROM issue_scope candidate
  LEFT JOIN erp_sales_order sale ON ($24::text IS NOT NULL OR $27::boolean)
    AND sale.id = candidate.order_id AND sale.company_id = $1 AND sale.branch_id = $2
  WHERE candidate.selected
), lot_status AS (
  SELECT *, CASE
    WHEN lot_evidence IS NULL THEN NULL
    WHEN lot_evidence = '[]'::jsonb THEN ARRAY['NO_LOT']
    WHEN NOT missing AND NOT divergent THEN ARRAY['MATCHED']
    ELSE array_remove(ARRAY[CASE WHEN missing THEN 'MISSING' END, CASE WHEN divergent THEN 'DIVERGENT' END], NULL)
  END AS lot_statuses
  FROM selected_lot_evidence
  CROSS JOIN LATERAL (SELECT lot_evidence @> '[{"status":"MISSING"}]'::jsonb AS missing,
    lot_evidence @> '[{"status":"DIVERGENT"}]'::jsonb AS divergent) flags
), filtered AS (
  SELECT * FROM lot_status WHERE $24::text IS NULL OR $24 = ANY(lot_statuses)
), lot_stock_summary AS (
  SELECT currency, status, count(*)::text AS "returnCount",
    sum((document->>'amountMinor')::numeric)::text AS "creditMinor"
  FROM lot_status CROSS JOIN LATERAL unnest(lot_statuses) AS classification(status)
  WHERE $27::boolean GROUP BY currency, status
), bank_issue_summary AS (
  SELECT issue.code, count(*)::text AS "refundCount", sum((refund->>'amountMinor')::numeric)::text AS "amountMinor"
  FROM scoped CROSS JOIN LATERAL jsonb_array_elements(scoped.rows) refund
  CROSS JOIN LATERAL jsonb_array_elements_text(refund->'bankEvidence'->'issues') issue(code)
  WHERE $22::boolean AND included GROUP BY issue.code
), summary AS (
  SELECT order_id AS "orderId", currency, count(*)::text AS "returnCount", sum((document->>'amountMinor')::numeric)::text AS "creditMinor",
    sum(pending)::text AS "pendingRefundMinor", sum(reconciled)::text AS "reconciledRefundMinor",
    sum(residual)::text AS "residualCreditMinor",
    count(*) FILTER (WHERE progress = 'NO_REFUND')::text AS "noRefundCount",
    count(*) FILTER (WHERE progress = 'PARTIAL')::text AS "partialRefundCount",
    count(*) FILTER (WHERE progress = 'FULL')::text AS "fullRefundCount"
  FROM filtered GROUP BY GROUPING SETS ((currency), (order_id, currency))
), invoice_summary AS (
  SELECT count(*)::text AS "returnCount",
    coalesce(sum((document->>'amountMinor')::numeric), 0)::text AS "creditMinor",
    coalesce(sum(pending), 0)::text AS "pendingRefundMinor",
    coalesce(sum(reconciled), 0)::text AS "reconciledRefundMinor",
    coalesce(sum(residual), 0)::text AS "residualCreditMinor"
  FROM scoped WHERE $12::text IS NOT NULL
), invoice_refunds AS (
  SELECT refund->>'status' AS status, count(*) AS total_count, sum((refund->>'amountMinor')::numeric) AS total_amount,
    count(*) FILTER (WHERE selected) AS filtered_count,
    sum((refund->>'amountMinor')::numeric) FILTER (WHERE selected) AS filtered_amount
  FROM issue_scope CROSS JOIN LATERAL jsonb_array_elements(issue_scope.rows) refund
  WHERE $12::text IS NOT NULL GROUP BY refund->>'status'
), invoice_refund_summary AS (
  SELECT jsonb_agg(jsonb_build_object('status', kind.status, 'refundCount', coalesce(total_count, 0)::text,
      'amountMinor', coalesce(total_amount, 0)::text) ORDER BY kind.position) AS all_rows,
    jsonb_agg(jsonb_build_object('status', kind.status, 'refundCount', coalesce(filtered_count, 0)::text,
      'amountMinor', coalesce(filtered_amount, 0)::text) ORDER BY kind.position) AS filtered_rows
  FROM (VALUES ('PENDING', 1), ('LINK_UNCONFIRMED', 2), ('RECONCILED', 3)) kind(status, position)
  LEFT JOIN invoice_refunds USING (status)
), page AS (
  SELECT filtered.order_id AS "orderId", document->>'id' AS "returnId", document->>'invoiceId' AS "invoiceId", currency,
    filtered.occurred_at AS "occurredAt", to_char(filtered.occurred_at AT TIME ZONE zone, 'YYYY-MM-DD') AS "returnedOn",
    to_char(filtered.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt",
    document->>'amountMinor' AS "creditMinor", document->>'reason' AS reason,
    progress AS "refundProgress", reconciliation_status AS "refundReconciliationStatus", residual::text AS "residualCreditMinor",
    eligible::text AS "eligibleRefundMinor", allocation.allocated::text AS "allocatedRefundMinor",
    document->>'lotInspectionReference' AS "lotInspectionReference", items.rows AS items, filtered.rows AS refunds, lot_evidence
  FROM filtered LEFT JOIN invoice_allocations allocation ON allocation.order_id = filtered.order_id
    AND allocation.occurred_at = filtered.occurred_at AND allocation.return_id = document->>'id'
  CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_agg(jsonb_build_object('shipmentId', item->>'shipmentId', 'sku', item->>'sku', 'positionId', item->>'positionId',
      'lotCode', item->>'lotCode', 'quantity', item->>'quantity') ORDER BY ordinal), '[]') AS rows
    FROM jsonb_array_elements(document->'items') WITH ORDINALITY AS detail(item, ordinal)
  ) items
  WHERE $9::timestamptz IS NULL OR filtered.occurred_at < $9
    OR (filtered.occurred_at = $9 AND (filtered.order_id, document->>'id') > ($10::uuid, $11::text))
  ORDER BY filtered.occurred_at DESC, filtered.order_id, document->>'id' LIMIT $6
), page_with_stock AS (
  SELECT to_jsonb(page) - 'lot_evidence' || jsonb_build_object('lotStockEvidence',
    coalesce(page.lot_evidence, (${returnLotEvidence('page.items', 'page."returnId"')}))) AS row,
    page."occurredAt", page."orderId", page."returnId"
  FROM page
  JOIN erp_sales_order sale ON sale.id = page."orderId" AND sale.company_id = $1 AND sale.branch_id = $2
)
SELECT to_char(since, 'YYYY-MM-DD') AS "from", to_char(through, 'YYYY-MM-DD') AS "to", zone AS "timeZone",
  (SELECT info FROM invoice_dossier) AS "invoiceInfo",
  CASE WHEN $28::boolean THEN (${invoiceQuantityEvidenceQuery}) END AS "invoiceQuantities",
  (SELECT to_jsonb(invoice_summary) FROM invoice_summary) AS "invoiceSummary",
  (SELECT all_rows FROM invoice_refund_summary) AS "invoiceRefundSummaryByStatus",
  (SELECT filtered_rows FROM invoice_refund_summary) AS "refundSummaryByStatus",
  CASE WHEN $22::boolean THEN coalesce((SELECT jsonb_agg(to_jsonb(bank_issue_summary) ORDER BY code) FROM bank_issue_summary), '[]') END AS "bankIssueSummary",
  CASE WHEN $27::boolean THEN coalesce((SELECT jsonb_agg(to_jsonb(lot_stock_summary) ORDER BY currency, status)
    FROM lot_stock_summary), '[]') END AS "lotStockSummary",
  CASE WHEN $12::text IS NOT NULL AND ($13::date IS NOT NULL OR $14::date IS NOT NULL
    OR $25::text IS NOT NULL OR $26::text IS NOT NULL) THEN (
    SELECT coalesce(sum(allocation.allocated), 0)::text FROM filtered
    JOIN invoice_allocations allocation ON allocation.order_id = filtered.order_id
      AND allocation.occurred_at = filtered.occurred_at AND allocation.return_id = document->>'id'
  ) END AS "selectedAllocatedMinor",
  coalesce((SELECT jsonb_agg(to_jsonb(summary) - 'orderId' ORDER BY currency) FROM summary WHERE "orderId" IS NULL), '[]') AS summary,
  coalesce((SELECT jsonb_agg(to_jsonb(summary) ORDER BY "orderId") FROM summary
    WHERE "orderId" IN (SELECT "orderId" FROM page ORDER BY "occurredAt" DESC, "orderId", "returnId" LIMIT ($6 - 1))), '[]') AS "orderSummary",
  coalesce((SELECT jsonb_agg(row ORDER BY "occurredAt" DESC, "orderId", "returnId")
    FROM page_with_stock), '[]') AS returns
FROM bounds`;

const invoiceWorklistQuery = `${reviewedQuery('NULL::text', { pendingAging: true, bankEvidence: '$18::boolean' })}, invoice_groups AS (
  SELECT order_id, document->>'invoiceId' AS invoice_id, currency, zone, max(occurred_at) AS last_returned_at,
    count(*) AS return_count, sum((document->>'amountMinor')::numeric) AS credit,
    sum(residual) AS residual, least(sum(residual), max(refundable)) AS eligible,
    sum(pending) AS pending, sum(unconfirmed) AS unconfirmed, sum(reconciled) AS reconciled, max(refundable) AS refundable,
    sum(aged_pending) AS aged_pending, min(oldest_aged_pending) AS oldest_aged_pending,
    count(refundable) > 0 AS ceiling_known, bool_or(invoice_found) AS invoice_found
  FROM classified
  WHERE document->>'invoiceId' IS NOT NULL
  GROUP BY order_id, document->>'invoiceId', currency, zone
), cases AS MATERIALIZED (
  SELECT order_id AS "orderId", invoice_id AS "invoiceId", currency,
    to_char(last_returned_at AT TIME ZONE invoice_groups.zone, 'YYYY-MM-DD') AS "lastReturnedOn",
    last_returned_at AS last_returned_at, return_count::text AS "returnCount", credit::text AS "creditMinor",
    residual::text AS "residualCreditMinor", CASE WHEN ceiling_known THEN eligible::text END AS "eligibleRefundMinor",
    pending::text AS "pendingRefundMinor", reconciled::text AS "reconciledRefundMinor",
    CASE WHEN $14::boolean THEN (pending - unconfirmed)::text END AS "unlinkedRefundMinor",
    CASE WHEN $14::boolean THEN unconfirmed::text END AS "unconfirmedRefundMinor",
    CASE WHEN $15::integer IS NOT NULL THEN aged_pending::text END AS "agedPendingRefundMinor",
    to_char(oldest_aged_pending, 'YYYY-MM-DD') AS "oldestAgedPendingRefundOn",
    CASE WHEN ceiling_known THEN least(residual, greatest(0, refundable - prior.residual_credit))::text END AS "allocatedEligibleRefundMinor"
  FROM invoice_groups
  CROSS JOIN bounds
  CROSS JOIN LATERAL (
    -- Every return before the window precedes all selected returns in the invoice allocation.
    SELECT coalesce(sum(${residualCredit('document', 'refunded.total')}), 0) AS residual_credit
    FROM erp_sales_order sale
    CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'returns') document
    CROSS JOIN LATERAL (
      SELECT coalesce(sum((refund->>'amountMinor')::numeric), 0) AS total
      FROM jsonb_array_elements(sale.snapshot->'refunds') refund
      WHERE refund->>'returnId' = document->>'id'
    ) refunded
    WHERE invoice_groups.ceiling_known AND invoice_groups.eligible > 0
      AND sale.company_id = $1 AND sale.branch_id = $2 AND sale.id = invoice_groups.order_id
      AND document->>'invoiceId' = invoice_groups.invoice_id
      AND (document->>'occurredAt')::timestamptz < (bounds.since::timestamp AT TIME ZONE bounds.zone)
  ) prior
  WHERE (($7::text IS NULL OR $7 = 'REFUND_DUE') AND ceiling_known AND eligible > 0)
     OR (($7::text IS NULL OR $7 = 'RECONCILIATION_PENDING') AND pending > 0)
     OR ($7 = 'CEILING_UNKNOWN' AND invoice_found AND NOT ceiling_known AND residual > 0)
), scoped_cases AS MATERIALIZED (
  SELECT *, ("eligibleRefundMinor"::numeric - "allocatedEligibleRefundMinor"::numeric)::text AS "deferredEligibleRefundMinor"
  FROM cases
  WHERE ($12::text IS NULL
    OR ($12 = 'AVAILABLE' AND "allocatedEligibleRefundMinor"::numeric > 0)
    OR ($12 = 'PARTIAL' AND "allocatedEligibleRefundMinor"::numeric > 0
      AND "allocatedEligibleRefundMinor"::numeric < "eligibleRefundMinor"::numeric)
    OR ($12 = 'DEFERRED' AND "eligibleRefundMinor"::numeric > 0 AND "allocatedEligibleRefundMinor"::numeric = 0)
    OR ($12 = 'UNKNOWN' AND "allocatedEligibleRefundMinor" IS NULL))
    AND ($13::text IS NULL
      OR ($13 = 'PENDING' AND "unlinkedRefundMinor"::numeric > 0)
      OR ($13 = 'LINK_UNCONFIRMED' AND "unconfirmedRefundMinor"::numeric > 0)
      OR ($13 = 'RECONCILED' AND "reconciledRefundMinor"::numeric > 0))
    AND ($15::integer IS NULL OR "agedPendingRefundMinor"::numeric > 0)
), affected_refunds AS MATERIALIZED (
  SELECT classified.order_id, classified.document->>'invoiceId' AS invoice_id, classified.currency,
    (refund->>'amountMinor')::numeric AS amount_minor, refund->'bankEvidence'->'issues' AS issues
  FROM classified
  JOIN scoped_cases ON scoped_cases."orderId" = classified.order_id
    AND scoped_cases."invoiceId" = classified.document->>'invoiceId'
  CROSS JOIN LATERAL jsonb_array_elements(classified.rows) refund
  WHERE $18::boolean AND ($13::text IS NULL OR refund->>'status' = $13)
    AND jsonb_array_length(refund->'bankEvidence'->'issues') > 0
    AND ($15::integer IS NULL
      OR ((refund->>'occurredAt')::timestamptz AT TIME ZONE classified.zone)::date <= classified.aging_day - $15::integer)
), invoice_bank_issues AS MATERIALIZED (
  SELECT order_id, invoice_id, currency, issue.code, count(*) AS refund_count, sum(amount_minor) AS amount_minor
  FROM affected_refunds CROSS JOIN LATERAL jsonb_array_elements_text(issues) issue(code)
  GROUP BY order_id, invoice_id, currency, issue.code
), invoice_affected_refunds AS MATERIALIZED (
  SELECT order_id, invoice_id, currency, count(*) AS refund_count, sum(amount_minor) AS amount_minor
  FROM affected_refunds GROUP BY order_id, invoice_id, currency
), bank_affected_summary AS (
  SELECT currency, count(*)::text AS "invoiceCount", sum(refund_count)::text AS "refundCount",
    sum(amount_minor)::text AS "amountMinor"
  FROM invoice_affected_refunds GROUP BY currency
), bank_issue_summary AS (
  SELECT currency, code, count(*)::text AS "invoiceCount", sum(refund_count)::text AS "refundCount",
    sum(amount_minor)::text AS "amountMinor"
  FROM invoice_bank_issues GROUP BY currency, code
), selected_cases AS (
  SELECT * FROM scoped_cases
  WHERE $17::text IS NULL OR EXISTS (
    SELECT 1 FROM invoice_bank_issues issue
    WHERE issue.order_id = scoped_cases."orderId" AND issue.invoice_id = scoped_cases."invoiceId" AND issue.code = $17
  )
), page AS (
  SELECT *, to_char(last_returned_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
  FROM selected_cases
  WHERE $9::timestamptz IS NULL OR last_returned_at < $9
    OR (last_returned_at = $9 AND ("orderId", "invoiceId") > ($10::uuid, $11::text))
  ORDER BY last_returned_at DESC, "orderId", "invoiceId" LIMIT $6
), summary AS (
  SELECT currency, count(*)::text AS "invoiceCount", sum("returnCount"::numeric)::text AS "returnCount",
    sum("creditMinor"::numeric)::text AS "creditMinor", sum("residualCreditMinor"::numeric)::text AS "residualCreditMinor",
    coalesce(sum("eligibleRefundMinor"::numeric), 0)::text AS "eligibleRefundMinor",
    coalesce(sum("allocatedEligibleRefundMinor"::numeric), 0)::text AS "allocatedEligibleRefundMinor",
    coalesce(sum("deferredEligibleRefundMinor"::numeric), 0)::text AS "deferredEligibleRefundMinor",
    count(*) FILTER (WHERE "allocatedEligibleRefundMinor"::numeric > 0
      AND "deferredEligibleRefundMinor"::numeric > 0)::text AS "partialAllocationInvoiceCount",
    count(*) FILTER (WHERE "allocatedEligibleRefundMinor" IS NULL)::text AS "unknownCeilingInvoiceCount",
    sum("pendingRefundMinor"::numeric)::text AS "pendingRefundMinor",
    sum("reconciledRefundMinor"::numeric)::text AS "reconciledRefundMinor",
    sum("unlinkedRefundMinor"::numeric)::text AS "unlinkedRefundMinor",
    sum("unconfirmedRefundMinor"::numeric)::text AS "unconfirmedRefundMinor",
    sum("agedPendingRefundMinor"::numeric)::text AS "agedPendingRefundMinor",
    min("oldestAgedPendingRefundOn") AS "oldestAgedPendingRefundOn"
  FROM selected_cases GROUP BY currency
)
SELECT to_char(since, 'YYYY-MM-DD') AS "from", to_char(through, 'YYYY-MM-DD') AS "to", zone AS "timeZone",
  to_char(aging_day, 'YYYY-MM-DD') AS "agingAsOf",
  coalesce((SELECT jsonb_agg((to_jsonb(page) - 'last_returned_at') ||
    CASE WHEN $18::boolean THEN jsonb_build_object('bankIssues', coalesce((
      SELECT jsonb_agg(jsonb_build_object('code', issue.code, 'refundCount', issue.refund_count::text,
        'amountMinor', issue.amount_minor::text) ORDER BY issue.code)
      FROM invoice_bank_issues issue WHERE issue.order_id = page."orderId" AND issue.invoice_id = page."invoiceId"
    ), '[]'::jsonb), 'bankAffected', jsonb_build_object('refundCount', coalesce(affected.refund_count, 0)::text,
      'amountMinor', coalesce(affected.amount_minor, 0)::text)) ELSE '{}'::jsonb END
    ORDER BY last_returned_at DESC, "orderId", "invoiceId")
    FROM page LEFT JOIN invoice_affected_refunds affected ON affected.order_id = page."orderId"
      AND affected.invoice_id = page."invoiceId"), '[]') AS invoices,
  coalesce((SELECT jsonb_agg(to_jsonb(summary) ORDER BY currency) FROM summary), '[]') AS summary,
  CASE WHEN $18::boolean THEN coalesce((
    SELECT jsonb_agg(to_jsonb(bank_issue_summary) ORDER BY currency, code) FROM bank_issue_summary
  ), '[]'::jsonb) END AS "bankIssueSummary",
  CASE WHEN $18::boolean THEN coalesce((
    SELECT jsonb_agg(to_jsonb(bank_affected_summary) ORDER BY currency) FROM bank_affected_summary
  ), '[]'::jsonb) END AS "bankAffectedSummary"
FROM bounds`;

function authorize(actor) {
  if (!roles.has(actor?.role) || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso à conferência de devoluções.', 'SALES_RETURN_REVIEW_ACCESS_DENIED');
  }
}

function pageLimit(limit) {
  return typeof limit === 'string' && /^(?:[1-9]\d?|100)$/.test(limit) ? Number(limit) : limit;
}

function pageOf(returns, size, invoiceId, exception, windowKey) {
  const page = returns.slice(0, size);
  const truncated = returns.length > size;
  const last = page.at(-1);
  const nextCursor = truncated
    ? Buffer.from(JSON.stringify([last.cursorAt, last.orderId, last.returnId, ...(invoiceId === undefined ? [] : [invoiceId]),
      ...(windowKey !== undefined ? [exception ?? null, windowKey] : exception === undefined ? [] : [exception])])).toString('base64url')
    : null;
  return { returns: page.map(({ cursorAt, allocatedRefundMinor, ...row }) =>
    invoiceId === undefined ? row : { ...row, allocatedRefundMinor }), truncated, nextCursor };
}

function validDocumentId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 120 && value === value.trim() && !value.includes('\0');
}

function returnItemCode(value, label) {
  if (value === undefined) return undefined;
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!/^[A-Z0-9][A-Z0-9._/-]{0,79}$/.test(code)) {
    fail(400, `Informe ${label} com até 80 caracteres válidos.`, 'SALES_RETURN_REVIEW_INVALID_FILTER');
  }
  return code;
}

export async function listSalesReturnsReview(db, actor, {
  from, to, currency, exception, orderId, returnId, refundId, refundFrom, refundTo,
  minCreditMinor, maxCreditMinor,
  refundProgress, refundReconciliationStatus, lotStockStatus, lotStockBreakdown, sku, lotCode, cursor, limit = 50,
} = {}) {
  authorize(actor);
  const size = pageLimit(limit);
  for (const bound of [minCreditMinor, maxCreditMinor]) {
    if (bound !== undefined && (typeof bound !== 'string' || !/^(0|[1-9][0-9]{0,29})$/.test(bound) || bound.trim() !== bound)) {
      fail(400, 'Informe limites inteiros de até 30 dígitos em unidades monetárias mínimas.', 'SALES_RETURN_REVIEW_INVALID_CREDIT_RANGE');
    }
  }
  if (minCreditMinor !== undefined && maxCreditMinor !== undefined && BigInt(minCreditMinor) > BigInt(maxCreditMinor)) {
    fail(400, 'O crédito mínimo deve ser menor ou igual ao máximo.', 'SALES_RETURN_REVIEW_INVALID_CREDIT_RANGE');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)
    || (currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)))
    || (exception !== undefined && !exceptions.has(exception))
    || (orderId !== undefined && (typeof orderId !== 'string' || !uuid.test(orderId)))
    || (returnId !== undefined && !validDocumentId(returnId)) || (refundId !== undefined && !validDocumentId(refundId))
    || (refundFrom !== undefined && !isBusinessDate(refundFrom)) || (refundTo !== undefined && !isBusinessDate(refundTo))
    || (refundFrom && refundTo && refundFrom > refundTo)
    || (refundProgress !== undefined && !refundProgressStates.has(refundProgress))
    || (refundReconciliationStatus !== undefined && !refundReconciliationStates.has(refundReconciliationStatus))
    || (lotStockStatus !== undefined && !lotStockStatuses.has(lotStockStatus))
    || (lotStockBreakdown !== undefined && lotStockBreakdown !== '1')
    || !Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe filtros de devolução válidos. Use o UUID do pedido e IDs de devolução ou reembolso de até 120 caracteres.',
      'SALES_RETURN_REVIEW_INVALID_FILTER');
  }
  const normalizedOrderId = orderId?.toLowerCase();
  const itemSku = returnItemCode(sku, 'o SKU');
  const itemLot = returnItemCode(lotCode, 'o código do lote');
  const position = readCursor(cursor);
  const { rows: [report] } = await db.query(query, [actor.companyId, actor.branchId, from ?? null, to ?? null, currency ?? null, size + 1,
    exception ?? null, normalizedOrderId ?? null, ...position, null, null, null, null, returnId ?? null, refundId ?? null,
    refundProgress ?? null, refundReconciliationStatus ?? null, refundFrom ?? null, refundTo ?? null, false, null, lotStockStatus ?? null,
    itemSku ?? null, itemLot ?? null, lotStockBreakdown === '1', false, minCreditMinor ?? null, maxCreditMinor ?? null]);
  if (!report) fail(404, 'Filial não encontrada.', 'SALES_RETURN_REVIEW_BRANCH_NOT_FOUND');
  if (report.from > report.to) fail(400, 'Informe datas em ordem.', 'SALES_RETURN_REVIEW_INVALID_FILTER');
  const { from: reportFrom, to: reportTo, timeZone, summary, orderSummary, returns } = report;
  return { from: reportFrom, to: reportTo, timeZone, summary, orderSummary, ...(exception === undefined ? {} : { exception }),
    ...(normalizedOrderId === undefined ? {} : { orderId: normalizedOrderId }),
    ...(returnId === undefined ? {} : { returnId }), ...(refundId === undefined ? {} : { refundId }),
    ...(refundFrom === undefined ? {} : { refundFrom }), ...(refundTo === undefined ? {} : { refundTo }),
    ...(minCreditMinor === undefined ? {} : { minCreditMinor }), ...(maxCreditMinor === undefined ? {} : { maxCreditMinor }),
    ...(refundProgress === undefined ? {} : { refundProgress }),
    ...(refundReconciliationStatus === undefined ? {} : { refundReconciliationStatus }),
    ...(lotStockStatus === undefined ? {} : { lotStockStatus }),
    ...(lotStockBreakdown === '1' ? { lotStockSummary: report.lotStockSummary } : {}),
    ...(itemSku === undefined ? {} : { sku: itemSku }), ...(itemLot === undefined ? {} : { lotCode: itemLot }),
    ...(cursor === undefined ? {} : { cursor }),
    ...pageOf(returns, size) };
}

export async function exportSalesReturnsReview(db, actor, filters) {
  const report = await listSalesReturnsReview(db, actor, filters);
  return { schemaVersion: 1, ...report };
}

export async function listSalesInvoiceRefundWorklist(db, actor, {
  from, to, currency, orderId, exception, allocation, bankStatus, bankBreakdown, minimumPendingDays, agingAsOf, cursor, limit = 50,
  bankEvidence, bankIssue,
} = {}) {
  authorize(actor);
  const size = pageLimit(limit);
  const minimum = typeof minimumPendingDays === 'string' && /^(?:0|[1-9][0-9]{0,3})$/.test(minimumPendingDays)
    ? Number(minimumPendingDays) : minimumPendingDays;
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)
    || (currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)))
    || (orderId !== undefined && (typeof orderId !== 'string' || !uuid.test(orderId)))
    || (exception !== undefined && !exceptions.has(exception))
    || (allocation !== undefined && !['AVAILABLE', 'PARTIAL', 'DEFERRED', 'UNKNOWN'].includes(allocation))
    || (bankStatus !== undefined && !['PENDING', 'LINK_UNCONFIRMED', 'RECONCILED'].includes(bankStatus))
    || (bankBreakdown !== undefined && bankBreakdown !== '1')
    || (bankEvidence !== undefined && bankEvidence !== '1')
    || (bankIssue !== undefined && !bankEvidenceIssues.has(bankIssue))
    || (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 0 || minimum > 3650 || bankStatus === 'RECONCILED'))
    || (agingAsOf !== undefined && (minimum === undefined || !isBusinessDate(agingAsOf)))
    || !Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe filtros válidos para a fila de reembolsos por fatura.', 'SALES_RETURN_REVIEW_INVALID_FILTER');
  }
  const normalizedOrderId = orderId?.toLowerCase();
  const position = readCursor(cursor, invoiceWorklistCursorScope, undefined, bankIssue);
  const { rows: [result] } = await db.query(invoiceWorklistQuery, [
    actor.companyId, actor.branchId, from ?? null, to ?? null, currency ?? null, size + 1, exception ?? null, normalizedOrderId ?? null,
    ...position, allocation ?? null, bankStatus ?? null, bankBreakdown === '1' || bankStatus !== undefined,
    minimum ?? null, agingAsOf ?? null, bankIssue ?? null, bankEvidence === '1' || bankIssue !== undefined,
  ]);
  if (!result) fail(404, 'Filial não encontrada.', 'SALES_RETURN_REVIEW_BRANCH_NOT_FOUND');
  const { agingAsOf: referenceDay, bankIssueSummary, bankAffectedSummary, ...report } = result;
  if (report.from > report.to) fail(400, 'Informe datas em ordem.', 'SALES_RETURN_REVIEW_INVALID_FILTER');
  const page = report.invoices.slice(0, size);
  const truncated = report.invoices.length > size;
  const last = page.at(-1);
  const includeBankBreakdown = bankBreakdown === '1' || bankStatus !== undefined;
  const withBankAmounts = ({ unlinkedRefundMinor, unconfirmedRefundMinor, agedPendingRefundMinor, oldestAgedPendingRefundOn, ...row }) => ({
    ...row, ...(includeBankBreakdown ? { unlinkedRefundMinor, unconfirmedRefundMinor } : {}),
    ...(minimum === undefined ? {} : { agedPendingRefundMinor, oldestAgedPendingRefundOn }),
  });
  return {
    ...report,
    ...(normalizedOrderId === undefined ? {} : { orderId: normalizedOrderId }),
    ...(currency === undefined ? {} : { currency }),
    ...(exception === undefined ? {} : { exception }),
    ...(allocation === undefined ? {} : { allocation }),
    ...(bankStatus === undefined ? {} : { bankStatus }),
    ...(bankBreakdown === undefined ? {} : { bankBreakdown }),
    ...(bankEvidence === undefined ? {} : { bankEvidence }),
    ...(bankIssue === undefined ? {} : { bankIssue }),
    ...(bankIssueSummary === null ? {} : { bankIssueSummary, bankAffectedSummary }),
    ...(minimum === undefined ? {} : { minimumPendingDays: minimum, agingAsOf: referenceDay }),
    ...(cursor === undefined ? {} : { cursor }),
    summary: report.summary.map(withBankAmounts),
    invoices: page.map(({ cursorAt, ...row }) => withBankAmounts(row)),
    truncated,
    nextCursor: truncated
      ? Buffer.from(JSON.stringify([last.cursorAt, last.orderId, last.invoiceId, invoiceWorklistCursorScope,
        ...(bankIssue === undefined ? [] : [null, bankIssue])])).toString('base64url')
      : null,
  };
}

export async function exportSalesInvoiceRefundWorklist(db, actor, filters) {
  return { schemaVersion: 1, ...await listSalesInvoiceRefundWorklist(db, actor, filters) };
}

async function readOrderReturnMovements(db, actor, orderId, selection) {
  const { rows } = await db.query(`WITH expected AS (
    SELECT item->>'sku' AS sku, sum((item->>'quantity')::numeric) AS quantity
    FROM erp_sales_order sale
    CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'returns') document
    CROSS JOIN LATERAL jsonb_array_elements(document->'items') item
    WHERE sale.company_id = $1 AND sale.branch_id = $2 AND sale.id = $3
    GROUP BY 1
  ), recorded AS (
    SELECT sku, sum(on_hand_delta) AS quantity, count(*)::text AS count
    FROM erp_stock_movement
    WHERE company_id = $1 AND branch_id = $2 AND source_type = 'sales' AND source_id = $3
      AND on_hand_delta > 0 AND reserved_delta = 0
    GROUP BY sku
  ) SELECT sku, coalesce(expected.quantity, 0)::text AS "expectedQuantity",
    coalesce(recorded.quantity, 0)::text AS "recordedQuantity",
    (coalesce(recorded.quantity, 0) - coalesce(expected.quantity, 0))::text AS "differenceQuantity",
    coalesce(recorded.count, '0') AS "movementCount",
    CASE WHEN expected.quantity IS NULL THEN 'EXTRA' WHEN recorded.quantity IS NULL THEN 'MISSING'
      WHEN expected.quantity = recorded.quantity THEN 'MATCHED' ELSE 'DIVERGENT' END AS status
  FROM expected FULL JOIN recorded USING (sku) ORDER BY sku COLLATE "C"`, [actor.companyId, actor.branchId, orderId]);
  if (selection === undefined) return { scope: 'ORDER', rows };
  const statusCounts = Object.fromEntries([...returnMovementStatuses].map(status => [status, 0]));
  for (const row of rows) statusCounts[row.status]++;
  const selectedRows = selection === 'ALL' ? rows
    : rows.filter(row => selection === 'ISSUES' ? row.status !== 'MATCHED' : row.status === selection);
  return { scope: 'ORDER', statusFilter: selection, countsByStatus: statusCounts, rows: selectedRows };
}

export async function getSalesInvoiceReturnsDossier(db, actor, orderId, invoiceId, {
  cursor, exception, before, from, to, refundProgress, refundReconciliationStatus, bankEvidence, bankIssue, sku, lotCode,
  returnMovementEvidence, returnMovementStatus, invoiceQuantityEvidence, limit = 50,
} = {}) {
  authorize(actor);
  const size = pageLimit(limit);
  const hasPeriod = from !== undefined || to !== undefined;
  if (typeof orderId !== 'string' || !uuid.test(orderId) || typeof invoiceId !== 'string' || !invoiceId.trim()
    || invoiceId.length > 120 || invoiceId.includes('\0') || (exception !== undefined && !exceptions.has(exception))
    || (before !== undefined && !isBusinessDate(before))
    || (hasPeriod && (before !== undefined || !isBusinessDate(from) || !isBusinessDate(to) || from > to))
    || (refundProgress !== undefined && !refundProgressStates.has(refundProgress))
    || (refundReconciliationStatus !== undefined && !refundReconciliationStates.has(refundReconciliationStatus))
    || (bankEvidence !== undefined && bankEvidence !== '1')
    || (returnMovementEvidence !== undefined && returnMovementEvidence !== '1')
    || (invoiceQuantityEvidence !== undefined && invoiceQuantityEvidence !== '1')
    || (returnMovementStatus !== undefined && !returnMovementSelections.has(returnMovementStatus))
    || (bankIssue !== undefined && !bankEvidenceIssues.has(bankIssue))
    || !Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe filtros válidos para o dossiê da fatura.', 'SALES_RETURN_REVIEW_INVALID_FILTER');
  }
  const normalizedOrderId = orderId.toLowerCase();
  const dateWindow = hasPeriod ? `${from}/${to}` : before;
  const itemSku = returnItemCode(sku, 'o SKU');
  const itemLot = returnItemCode(lotCode, 'o código do lote');
  const hasItemFilter = itemSku !== undefined || itemLot !== undefined;
  let windowKey = bankIssue !== undefined ? JSON.stringify([dateWindow, refundProgress, refundReconciliationStatus, bankIssue])
    : refundProgress === undefined && refundReconciliationStatus === undefined
      ? dateWindow : JSON.stringify([dateWindow, refundProgress, refundReconciliationStatus]);
  if (hasItemFilter) windowKey = JSON.stringify([dateWindow, refundProgress, refundReconciliationStatus, bankIssue, itemSku, itemLot]);
  const position = readCursor(cursor, invoiceId, exception, windowKey);
  if (position[1] !== null && position[1] !== normalizedOrderId) {
    fail(400, 'Informe um cursor válido para o pedido.', 'SALES_RETURN_REVIEW_INVALID_FILTER');
  }
  const { rows: [report] } = await db.query(query,
    [actor.companyId, actor.branchId, null, null, null, size + 1, exception ?? null, normalizedOrderId,
      ...position, invoiceId, before ?? null, from ?? null, to ?? null, null, null, refundProgress ?? null, refundReconciliationStatus ?? null,
      null, null, bankEvidence === '1' || bankIssue !== undefined, bankIssue ?? null, null, itemSku ?? null, itemLot ?? null, false,
      invoiceQuantityEvidence === '1', null, null]);
  if (!report?.invoiceInfo) fail(404, 'Fatura não encontrada neste pedido e filial.', 'SALES_RETURN_INVOICE_NOT_FOUND');
  const { currency, ...invoice } = report.invoiceInfo;
  const invoiceSummary = invoiceTotals(report.invoiceSummary, invoice.refundableMinor);
  const totalAllocatedMinor = invoiceSummary.eligibleRefundMinor;
  const returnMovements = returnMovementEvidence === '1' || returnMovementStatus !== undefined
    ? await readOrderReturnMovements(db, actor, normalizedOrderId, returnMovementStatus) : undefined;
  return {
    schemaVersion: 1, orderId: normalizedOrderId, invoiceId, currency, timeZone: report.timeZone, invoice,
    summary: invoiceTotals(report.summary[0], invoice.refundableMinor),
    invoiceSummary,
    refundAllocation: {
      strategy: 'OLDEST_FIRST',
      scope: 'INVOICE',
      totalAllocatedMinor,
      unallocatedCeilingMinor: totalAllocatedMinor === null ? null : (BigInt(invoice.refundableMinor) - BigInt(totalAllocatedMinor)).toString(),
    },
    refundSummaryByStatus: report.refundSummaryByStatus, invoiceRefundSummaryByStatus: report.invoiceRefundSummaryByStatus,
    ...(returnMovements === undefined ? {} : { returnMovements }),
    ...(invoiceQuantityEvidence === '1' ? { invoiceQuantities: report.invoiceQuantities } : {}),
    ...(exception === undefined ? {} : { exception }),
    ...(refundProgress === undefined ? {} : { refundProgress }),
    ...(refundReconciliationStatus === undefined ? {} : { refundReconciliationStatus }),
    ...(bankEvidence === undefined ? {} : { bankEvidence }),
    ...(bankIssue === undefined ? {} : { bankIssue }),
    ...(report.bankIssueSummary === null ? {} : { bankIssueSummary: report.bankIssueSummary }),
    ...(before === undefined ? {} : { before }),
    ...(hasPeriod ? { from, to } : {}),
    ...(itemSku === undefined ? {} : { sku: itemSku }), ...(itemLot === undefined ? {} : { lotCode: itemLot }),
    ...(dateWindow !== undefined || hasItemFilter
      ? { selectedAllocatedMinor: totalAllocatedMinor === null ? null : report.selectedAllocatedMinor } : {}),
    ...(cursor === undefined ? {} : { cursor }),
    ...pageOf(report.returns, size, invoiceId, exception, windowKey),
  };
}

function invoiceTotals(totals, ceiling) {
  const { returnCount = '0', creditMinor = '0', residualCreditMinor = '0', pendingRefundMinor = '0', reconciledRefundMinor = '0' } = totals ?? {};
  const eligibleRefundMinor = ceiling === null ? null : BigInt(residualCreditMinor) < BigInt(ceiling) ? residualCreditMinor : ceiling;
  return { returnCount, creditMinor, residualCreditMinor, eligibleRefundMinor, pendingRefundMinor, reconciledRefundMinor };
}
