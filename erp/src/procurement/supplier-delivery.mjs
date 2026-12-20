import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const readers = ['controller', 'accounting_manager', 'approver'];
const pageSize = 100;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const dayMillis = 86400000;

const cohortQuery = `
WITH scope AS MATERIALIZED (
  SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
    ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
      THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
  FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
  WHERE branch.company_id = $1 AND branch.id = $2
), bounds AS MATERIALIZED (
  SELECT zone, $3::date::timestamp AT TIME ZONE zone AS start_at, ($4::date + 1)::timestamp AT TIME ZONE zone AS end_at
  FROM scope
), cohort AS (
  SELECT purchase.snapshot, approval.at AS approved_at, to_char(approval.at AT TIME ZONE bounds.zone, 'YYYY-MM-DD') AS approved_on,
    purchase.id
  FROM bounds JOIN erp_purchase purchase ON purchase.company_id = $1 AND purchase.branch_id = $2
  CROSS JOIN LATERAL (
    SELECT (event->>'occurredAt')::timestamptz AS at
    FROM jsonb_array_elements(purchase.snapshot->'timeline') WITH ORDINALITY timeline(event, position)
    WHERE event->>'action' = 'approve'
    ORDER BY position DESC LIMIT 1
  ) approval
  WHERE purchase.updated_at >= bounds.start_at AND approval.at >= bounds.start_at AND approval.at < bounds.end_at
    AND purchase.snapshot->>'status' IN ('APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED')
    AND ($5::text IS NULL OR purchase.snapshot->'supplierPartner'->>'id' = $5)
  ORDER BY approval.at DESC, purchase.id DESC LIMIT $6
)
SELECT bounds.zone AS "timeZone", to_char(statement_timestamp() AT TIME ZONE bounds.zone, 'YYYY-MM-DD') AS "asOf",
    coalesce((SELECT jsonb_agg(jsonb_build_object('snapshot', snapshot, 'approvedAt', approved_at, 'approvedOn', approved_on)
      ORDER BY approved_at DESC, id DESC) FROM cohort), '[]'::jsonb) AS orders
FROM bounds`;

function deliveryView({ snapshot, approvedAt, approvedOn }, today, formatter) {
  const receivedBySku = new Map();
  let first = null;
  let last = null;
  for (const receipt of snapshot.receipts) {
    if (receipt.status !== 'RECORDED') continue;
    const instant = Date.parse(receipt.occurredAt);
    first = first === null ? instant : Math.min(first, instant);
    last = last === null ? instant : Math.max(last, instant);
    for (const { sku, quantity } of receipt.items) {
      receivedBySku.set(sku, (receivedBySku.get(sku) ?? 0n) + BigInt(quantity));
    }
  }
  const items = snapshot.items.map(({ sku, quantity }) => ({
    sku, orderedQuantity: String(quantity), receivedQuantity: String(receivedBySku.get(sku) ?? 0n),
  }));
  const complete = last !== null && items.every(item => item.orderedQuantity === item.receivedQuantity);
  const deliveryDueDate = snapshot.deliveryDueDate ?? null;
  let deliveryStatus = 'NO_TARGET';
  if (deliveryDueDate) {
    deliveryStatus = complete ? (formatter.format(last) <= deliveryDueDate ? 'ON_TIME' : 'LATE')
      : (today > deliveryDueDate ? 'OVERDUE' : 'OPEN');
  }
  const elapsedMinutes = instant => String(Math.floor((instant - Date.parse(approvedAt)) / 60000));
  return {
    id: snapshot.id, supplierId: snapshot.supplierPartner?.id ?? null, supplierName: snapshot.supplier,
    approvedOn, deliveryDueDate, firstReceiptMinutes: first === null ? null : elapsedMinutes(first),
    completeReceiptMinutes: complete ? elapsedMinutes(last) : null, deliveryStatus, items,
  };
}

export async function getSupplierDeliveryPerformance(db, actor, { from, to, supplierId } = {}) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !readers.includes(actor.role)) {
    fail(403, 'Perfil sem acesso ao desempenho de entregas.', 'SUPPLIER_DELIVERY_ACCESS_DENIED');
  }
  if (!isBusinessDate(from) || !isBusinessDate(to) || from > to || Date.parse(to) - Date.parse(from) >= 366 * dayMillis) {
    fail(400, 'Informe um intervalo inclusivo de até 366 datas de aprovação.', 'INVALID_SUPPLIER_DELIVERY_RANGE');
  }
  if (supplierId !== undefined && (typeof supplierId !== 'string' || !uuid.test(supplierId))) {
    fail(400, 'Informe um identificador de fornecedor válido.', 'INVALID_SUPPLIER_DELIVERY_SUPPLIER');
  }
  const { rows: [report] } = await db.query(cohortQuery, [actor.companyId, actor.branchId, from, to,
    supplierId?.toLowerCase() ?? null, pageSize + 1]);
  if (!report) fail(404, 'Filial não encontrada.', 'SUPPLIER_DELIVERY_BRANCH_NOT_FOUND');
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: report.timeZone });
  return { from, to, timeZone: report.timeZone,
    orders: report.orders.slice(0, pageSize).map(order => deliveryView(order, report.asOf, formatter)),
    truncated: report.orders.length > pageSize };
}
