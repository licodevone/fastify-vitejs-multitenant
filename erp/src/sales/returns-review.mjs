import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = new Set(['controller', 'sales_manager', 'treasury']);
const exceptions = new Set(['REFUND_DUE', 'RECONCILIATION_PENDING']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const query = `WITH scope AS (
  SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
              ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
                                                  THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
  FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
  WHERE branch.company_id = $1 AND branch.id = $2
), last_day AS (
  SELECT zone, coalesce($4::date, (statement_timestamp() AT TIME ZONE zone)::date) AS through FROM scope
), bounds AS (
  SELECT zone, coalesce($3::date, greatest(date '0001-01-01', through - 29)) AS since, through FROM last_day
), selected AS MATERIALIZED (
  SELECT sale.id AS order_id, sale.snapshot->>'currency' AS currency, sale.snapshot->'refunds' AS refunds,
         sale.snapshot->'invoices' AS invoices,
         document, (document->>'occurredAt')::timestamptz AS occurred_at, bounds.zone
  FROM erp_sales_order sale CROSS JOIN bounds
  CROSS JOIN LATERAL jsonb_array_elements(sale.snapshot->'returns') document
  WHERE sale.company_id = $1 AND sale.branch_id = $2 AND ($5::text IS NULL OR sale.snapshot->>'currency' = $5)
    AND ($8::uuid IS NULL OR sale.id = $8)
    AND (document->>'occurredAt')::timestamptz >= (bounds.since::timestamp AT TIME ZONE bounds.zone)
    AND (document->>'occurredAt')::timestamptz < ((bounds.through + 1)::timestamp AT TIME ZONE bounds.zone)
), reviewed AS MATERIALIZED (
  SELECT selected.*, totals.rows, totals.pending, totals.reconciled
  FROM selected CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_agg(jsonb_build_object('refundId', refund->>'id', 'amountMinor', refund->>'amountMinor',
        'occurredAt', refund->>'occurredAt', 'statementEntryId', bank.id,
        'status', CASE WHEN bank.id IS NOT NULL THEN 'RECONCILED'
                       WHEN refund->'reconciliation'->>'statementEntryId' IS NOT NULL THEN 'LINK_UNCONFIRMED'
                       ELSE 'PENDING' END) ORDER BY (refund->>'occurredAt')::timestamptz, refund->>'id'), '[]') AS rows,
      coalesce(sum((refund->>'amountMinor')::numeric) FILTER (WHERE bank.id IS NULL), 0) AS pending,
      coalesce(sum((refund->>'amountMinor')::numeric) FILTER (WHERE bank.id IS NOT NULL), 0) AS reconciled
    FROM jsonb_array_elements(selected.refunds) refund
    LEFT JOIN erp_bank_statement_entry bank ON bank.company_id = $1 AND bank.branch_id = $2
      AND bank.matched_sale_id = selected.order_id AND bank.matched_refund_id = refund->>'id'
      AND bank.id::text = refund->'reconciliation'->>'statementEntryId'
      AND bank.currency = selected.currency AND bank.direction = 'DEBIT' AND bank.amount_minor = (refund->>'amountMinor')::numeric
    WHERE refund->>'returnId' = document->>'id'
  ) totals
), classified AS (
  SELECT reviewed.*, balance.residual,
    CASE WHEN invoice.refundable IS NOT NULL THEN least(balance.residual, invoice.refundable) END AS eligible,
    CASE WHEN pending + reconciled = 0 THEN 'NO_REFUND'
         WHEN balance.residual > 0 THEN 'PARTIAL' ELSE 'FULL' END AS progress,
    CASE WHEN pending + reconciled = 0 THEN 'NO_REFUND'
         WHEN reconciled = 0 THEN 'PENDING'
         WHEN pending = 0 THEN 'RECONCILED' ELSE 'PARTIAL' END AS reconciliation_status
  FROM reviewed CROSS JOIN LATERAL (
    SELECT greatest((document->>'amountMinor')::numeric - pending - reconciled, 0) AS residual
  ) balance
  LEFT JOIN LATERAL (
    SELECT (row->>'refundableMinor')::numeric AS refundable FROM jsonb_array_elements(reviewed.invoices) row
    WHERE row->>'id' = document->>'invoiceId' LIMIT 1
  ) invoice ON true
), filtered AS MATERIALIZED (
  SELECT * FROM classified
  WHERE $7::text IS NULL
    OR ($7 = 'REFUND_DUE' AND eligible > 0)
    OR ($7 = 'RECONCILIATION_PENDING' AND pending > 0)
), summary AS (
  SELECT order_id AS "orderId", currency, count(*)::text AS "returnCount", sum((document->>'amountMinor')::numeric)::text AS "creditMinor",
    sum(pending)::text AS "pendingRefundMinor", sum(reconciled)::text AS "reconciledRefundMinor",
    sum(residual)::text AS "residualCreditMinor",
    count(*) FILTER (WHERE progress = 'NO_REFUND')::text AS "noRefundCount",
    count(*) FILTER (WHERE progress = 'PARTIAL')::text AS "partialRefundCount",
    count(*) FILTER (WHERE progress = 'FULL')::text AS "fullRefundCount"
  FROM filtered GROUP BY GROUPING SETS ((currency), (order_id, currency))
), page AS (
  SELECT order_id AS "orderId", document->>'id' AS "returnId", document->>'invoiceId' AS "invoiceId", currency,
    occurred_at AS "occurredAt", to_char(occurred_at AT TIME ZONE zone, 'YYYY-MM-DD') AS "returnedOn",
    document->>'amountMinor' AS "creditMinor", document->>'reason' AS reason,
    progress AS "refundProgress", reconciliation_status AS "refundReconciliationStatus", residual::text AS "residualCreditMinor",
    eligible::text AS "eligibleRefundMinor",
    document->>'lotInspectionReference' AS "lotInspectionReference", items.rows AS items, filtered.rows AS refunds
  FROM filtered CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_agg(jsonb_build_object('shipmentId', item->>'shipmentId', 'sku', item->>'sku', 'positionId', item->>'positionId',
      'lotCode', item->>'lotCode', 'quantity', item->>'quantity') ORDER BY ordinal), '[]') AS rows
    FROM jsonb_array_elements(document->'items') WITH ORDINALITY AS detail(item, ordinal)
  ) items
  ORDER BY occurred_at DESC, order_id, document->>'id' LIMIT $6
)
SELECT to_char(since, 'YYYY-MM-DD') AS "from", to_char(through, 'YYYY-MM-DD') AS "to", zone AS "timeZone",
  coalesce((SELECT jsonb_agg(to_jsonb(summary) - 'orderId' ORDER BY currency) FROM summary WHERE "orderId" IS NULL), '[]') AS summary,
  coalesce((SELECT jsonb_agg(to_jsonb(summary) ORDER BY "orderId") FROM summary
    WHERE "orderId" IN (SELECT "orderId" FROM page ORDER BY "occurredAt" DESC, "orderId", "returnId" LIMIT ($6 - 1))), '[]') AS "orderSummary",
  coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY "occurredAt" DESC, "orderId", "returnId") FROM page), '[]') AS returns
FROM bounds`;

export async function listSalesReturnsReview(db, actor, { from, to, currency, exception, orderId, limit = 50 } = {}) {
  if (!roles.has(actor?.role) || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso à conferência de devoluções.', 'SALES_RETURN_REVIEW_ACCESS_DENIED');
  }
  const size = typeof limit === 'string' && /^(?:[1-9]\d?|100)$/.test(limit) ? Number(limit) : limit;
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to)) || (from && to && from > to)
    || (currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)))
    || (exception !== undefined && !exceptions.has(exception))
    || (orderId !== undefined && (typeof orderId !== 'string' || !uuid.test(orderId)))
    || !Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe filtros de devolução válidos. O pedido deve ser um UUID e o limite deve estar entre 1 e 100.',
      'SALES_RETURN_REVIEW_INVALID_FILTER');
  }
  const normalizedOrderId = orderId?.toLowerCase();
  const { rows: [report] } = await db.query(query, [actor.companyId, actor.branchId, from ?? null, to ?? null, currency ?? null, size + 1,
    exception ?? null, normalizedOrderId ?? null]);
  if (!report) fail(404, 'Filial não encontrada.', 'SALES_RETURN_REVIEW_BRANCH_NOT_FOUND');
  if (report.from > report.to) fail(400, 'Informe datas em ordem.', 'SALES_RETURN_REVIEW_INVALID_FILTER');
  return { ...report, ...(exception === undefined ? {} : { exception }),
    ...(normalizedOrderId === undefined ? {} : { orderId: normalizedOrderId }),
    returns: report.returns.slice(0, size), truncated: report.returns.length > size };
}

export async function exportSalesReturnsReview(db, actor, filters) {
  const report = await listSalesReturnsReview(db, actor, filters);
  return { schemaVersion: 1, ...report };
}
