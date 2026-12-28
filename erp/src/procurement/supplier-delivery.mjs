import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const readers = ['controller', 'accounting_manager', 'approver'];
const pageSize = 100;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const dayMillis = 86400000;
const overdueDaysLimit = (Date.parse('9999-12-31') - Date.parse('0001-01-01')) / dayMillis;
const pendingStatuses = new Set(['OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_TARGET']);
const receiptProgressStates = new Set(['AWAITING_FIRST_RECEIPT', 'PARTIALLY_RECEIVED']);
const receiptReversalStates = new Map([['WITH_REVERSAL', true], ['WITHOUT_REVERSAL', false]]);

const scopeQuery = `
  SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
    ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
      THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
  FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
  WHERE branch.company_id = $1 AND branch.id = $2`;

const cohortQuery = `
WITH scope AS MATERIALIZED (${scopeQuery}), bounds AS MATERIALIZED (
  SELECT zone, $3::date::timestamp AT TIME ZONE zone AS start_at, ($4::date + 1)::timestamp AT TIME ZONE zone AS end_at
  FROM scope
), cohort AS NOT MATERIALIZED (
  SELECT purchase.snapshot, approval.at AS approved_at, to_char(approval.at AT TIME ZONE bounds.zone, 'YYYY-MM-DD') AS approved_on,
    purchase.id, to_char(receipts.day, 'YYYY-MM-DD') AS last_receipt_on, receipts.reversed_count
  FROM bounds JOIN erp_purchase purchase ON purchase.company_id = $1 AND purchase.branch_id = $2
  CROSS JOIN LATERAL (
    SELECT (event->>'occurredAt')::timestamptz AS at
    FROM jsonb_array_elements(purchase.snapshot->'timeline') WITH ORDINALITY timeline(event, position)
    WHERE event->>'action' = 'approve'
    ORDER BY position DESC LIMIT 1
  ) approval
  LEFT JOIN LATERAL (
    SELECT (max((receipt->>'occurredAt')::timestamptz) FILTER (
      WHERE receipt->>'status' = 'RECORDED' AND ($11::date IS NOT NULL OR $12::date IS NOT NULL)
    ) AT TIME ZONE bounds.zone)::date AS day,
      CASE WHEN $13::boolean IS NOT NULL THEN count(*) FILTER (WHERE receipt->>'status' = 'REVERSED')::text END AS reversed_count
    FROM jsonb_array_elements(purchase.snapshot->'receipts') delivery(receipt)
    WHERE $11::date IS NOT NULL OR $12::date IS NOT NULL OR $13::boolean IS NOT NULL
  ) receipts ON true
  WHERE purchase.updated_at >= bounds.start_at AND approval.at >= bounds.start_at AND approval.at < bounds.end_at
    AND purchase.snapshot->>'status' IN ('APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED')
    AND ($5::text IS NULL OR purchase.snapshot->'supplierPartner'->>'id' = $5)
    AND ($8::date IS NULL OR (purchase.snapshot->>'deliveryDueDate')::date >= $8)
    AND ($9::date IS NULL OR (purchase.snapshot->>'deliveryDueDate')::date <= $9)
    AND ($10::boolean IS NULL OR (purchase.snapshot->>'deliveryDueDate' IS NOT NULL) = $10)
    AND ($11::date IS NULL OR receipts.day >= $11)
    AND ($12::date IS NULL OR receipts.day <= $12)
    AND ($13::boolean IS NULL OR (receipts.reversed_count <> '0') = $13)
), anchor AS (
  SELECT approved_at, id FROM cohort WHERE id = $7
), page AS (
  SELECT * FROM cohort
  WHERE $7::uuid IS NULL OR (approved_at, id) < (SELECT approved_at, id FROM anchor)
  ORDER BY approved_at DESC, id DESC LIMIT $6
)
SELECT bounds.zone AS "timeZone", to_char(statement_timestamp() AT TIME ZONE bounds.zone, 'YYYY-MM-DD') AS "asOf",
    ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
    CASE WHEN $8::date IS NOT NULL OR $9::date IS NOT NULL OR $10::boolean IS NOT NULL OR $11::date IS NOT NULL
      OR $12::date IS NOT NULL OR $13::boolean IS NOT NULL
      THEN (SELECT count(*)::text FROM cohort) END AS total,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'snapshot', snapshot, 'approvedAt', approved_at, 'approvedOn', approved_on,
        'lastReceiptOn', last_receipt_on, 'reversedReceiptCount', reversed_count)
      ORDER BY approved_at DESC, id DESC) FROM page), '[]'::jsonb) AS orders
FROM bounds`;

const worklistQuery = `
WITH scope AS MATERIALIZED (${scopeQuery}), local_clock AS (
  SELECT zone, to_char(statement_timestamp() AT TIME ZONE zone, 'YYYY-MM-DD') AS day FROM scope
), candidates AS (
  SELECT purchase.id, purchase.snapshot, purchase.snapshot->'supplierPartner'->>'id' AS "supplierId",
    purchase.snapshot->>'supplier' AS "supplierName", due.day AS "deliveryDueDate", local_clock.day, local_clock.zone,
    CASE WHEN due.day < local_clock.day THEN local_clock.day::date - due.day::date
         WHEN due.day IS NOT NULL THEN 0 END AS "daysOverdue",
    CASE WHEN due.day IS NULL THEN 'NO_TARGET' WHEN due.day < local_clock.day THEN 'OVERDUE'
         WHEN due.day = local_clock.day THEN 'DUE_TODAY' ELSE 'UPCOMING' END AS "deliveryStatus"
  FROM local_clock JOIN erp_purchase purchase ON purchase.company_id = $1 AND purchase.branch_id = $2
  CROSS JOIN LATERAL (SELECT purchase.snapshot->>'deliveryDueDate' AS day) due
  WHERE purchase.snapshot->>'status' IN ('APPROVED', 'PARTIALLY_RECEIVED')
    AND ($3::text IS NULL OR purchase.snapshot->'supplierPartner'->>'id' = $3)
    AND ($6::uuid IS NULL OR purchase.id = $6)
    AND ($12::text IS NULL OR due.day >= $12) AND ($13::text IS NULL OR due.day <= $13)
), filtered AS (
  SELECT order_row.id, order_row."supplierId", order_row."supplierName", order_row."deliveryDueDate",
    order_row."deliveryStatus", order_row."daysOverdue", progress."receiptProgress", details."activeReceiptCount",
    details."reversedReceiptCount", details."lastReceiptAt", details.items, details.selected_sku_pending,
    to_char(activity.day, 'YYYY-MM-DD') AS "receiptActivityOn", activity.source AS "receiptActivitySource",
    elapsed.days AS "receiptIdleDays"
  FROM candidates order_row
  CROSS JOIN LATERAL (
    WITH receipts AS (
      SELECT receipt->>'status' AS status, receipt->'items' AS items,
        (receipt->>'occurredAt')::timestamptz AS occurred_at
      FROM jsonb_array_elements(order_row.snapshot->'receipts') delivery(receipt)
    ), received AS (
      SELECT item->>'sku' AS sku, sum((item->>'quantity')::numeric) AS quantity
      FROM receipts CROSS JOIN LATERAL jsonb_array_elements(receipts.items) line(item)
      WHERE status = 'RECORDED'
      GROUP BY item->>'sku'
    ), quantities AS (
      SELECT item->>'sku' AS sku, (item->>'quantity')::numeric AS ordered, coalesce(received.quantity, 0) AS received
      FROM jsonb_array_elements(order_row.snapshot->'items') line(item)
      LEFT JOIN received ON received.sku = item->>'sku'
    ), receipt_stats AS (
      SELECT count(*) FILTER (WHERE status = 'RECORDED')::text AS "activeReceiptCount",
        count(*) FILTER (WHERE status = 'RECORDED' AND occurred_at IS NULL) AS undated,
        count(*) FILTER (WHERE status = 'REVERSED')::text AS "reversedReceiptCount",
        max(occurred_at) FILTER (WHERE status = 'RECORDED') AS "lastReceiptAt"
      FROM receipts
    ), pending_lines AS (
      SELECT jsonb_agg(jsonb_build_object('sku', sku, 'orderedQuantity', ordered::text,
        'receivedQuantity', received::text, 'pendingQuantity', (ordered - received)::text) ORDER BY sku) AS items,
        sum(ordered - received) FILTER (WHERE sku = $7::text) AS selected_sku_pending
      FROM quantities WHERE ordered > received
    )
    SELECT receipt_stats.*, pending_lines.* FROM receipt_stats CROSS JOIN pending_lines
  ) details
  CROSS JOIN LATERAL (SELECT CASE WHEN details."activeReceiptCount" = '0' THEN 'AWAITING_FIRST_RECEIPT'
    ELSE 'PARTIALLY_RECEIVED' END AS "receiptProgress") progress
  LEFT JOIN LATERAL (
    SELECT (entry->>'occurredAt')::timestamptz AS at
    FROM jsonb_array_elements(order_row.snapshot->'timeline') WITH ORDINALITY AS history(entry, ordinal)
    WHERE $16::boolean AND details."activeReceiptCount" = '0' AND entry->>'action' = 'approve'
    ORDER BY ordinal DESC LIMIT 1
  ) approval ON true
  CROSS JOIN LATERAL (SELECT
    CASE WHEN $16::boolean AND details.undated = 0 THEN
      (coalesce(details."lastReceiptAt", approval.at) AT TIME ZONE order_row.zone)::date END AS day,
    CASE WHEN $16::boolean AND details.undated = 0 AND details."lastReceiptAt" IS NOT NULL THEN 'LAST_RECEIPT'
      WHEN approval.at IS NOT NULL THEN 'APPROVAL' END AS source
  ) activity
  CROSS JOIN LATERAL (SELECT CASE WHEN activity.day <= order_row.day::date THEN order_row.day::date - activity.day END AS days) elapsed
  WHERE ($4::text IS NULL OR order_row."deliveryStatus" = $4) AND details.items IS NOT NULL
    AND ($7::text IS NULL OR details.selected_sku_pending IS NOT NULL) AND ($10::text IS NULL OR progress."receiptProgress" = $10)
    AND ($11::int IS NULL OR order_row."daysOverdue" >= $11)
    AND ($14::int IS NULL OR order_row."daysOverdue" BETWEEN 1 AND $14)
    AND ($15::boolean IS NULL OR (details."reversedReceiptCount" <> '0') = $15)
    AND ($17::int IS NULL OR elapsed.days >= $17)
    AND ($18::numeric IS NULL OR details.selected_sku_pending >= $18)
    AND ($19::numeric IS NULL OR details.selected_sku_pending <= $19)
), summary AS (
  SELECT "deliveryStatus", count(*)::text AS "orderCount", sum(jsonb_array_length(items))::text AS "pendingLineCount"
  FROM filtered GROUP BY "deliveryStatus"
), page AS (
  SELECT * FROM filtered
  WHERE ($8::uuid IS NULL OR ("deliveryDueDate" IS NULL, coalesce("deliveryDueDate", ''), id)
      > ($9::text IS NULL, coalesce($9::text, ''), $8))
  ORDER BY "deliveryDueDate" NULLS LAST, id LIMIT $5
)
SELECT zone AS "timeZone", day AS "asOf",
  coalesce((SELECT jsonb_agg(to_jsonb(page) - CASE WHEN $16::boolean THEN ARRAY['selected_sku_pending']
    ELSE ARRAY['selected_sku_pending', 'receiptActivityOn', 'receiptActivitySource', 'receiptIdleDays'] END
    ORDER BY "deliveryDueDate" NULLS LAST, id) FROM page), '[]') AS orders,
  coalesce((SELECT jsonb_agg(to_jsonb(summary) ORDER BY array_position(
    ARRAY['OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_TARGET'], "deliveryStatus")) FROM summary), '[]') AS summary,
  CASE WHEN $7::text IS NOT NULL THEN (SELECT jsonb_build_object('sku', $7,
    'pendingQuantity', coalesce(sum(selected_sku_pending), 0)::text,
    'overdueQuantity', coalesce(sum(selected_sku_pending) FILTER (WHERE "deliveryStatus" = 'OVERDUE'), 0)::text)
    FROM filtered) END AS "skuSummary"
FROM local_clock`;

function deliveryView({ snapshot, approvedAt, approvedOn, lastReceiptOn, reversedReceiptCount }, today, formatter) {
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
    ...(lastReceiptOn == null ? {} : { lastReceiptOn }),
    ...(reversedReceiptCount == null ? {} : { reversedReceiptCount }),
    completeReceiptMinutes: complete ? elapsedMinutes(last) : null, deliveryStatus, items,
  };
}

function authorize(actor) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !readers.includes(actor.role)) {
    fail(403, 'Perfil sem acesso ao desempenho de entregas.', 'SUPPLIER_DELIVERY_ACCESS_DENIED');
  }
}

function validateSupplier(supplierId) {
  if (supplierId !== undefined && (typeof supplierId !== 'string' || !uuid.test(supplierId))) {
    fail(400, 'Informe um identificador de fornecedor válido.', 'INVALID_SUPPLIER_DELIVERY_SUPPLIER');
  }
}

async function readSupplierDeliveryPerformance(db, actor, {
  from, to, supplierId, cursor, limit = pageSize, dueFrom, dueTo, targetStatus, lastReceiptFrom, lastReceiptTo, receiptReversal,
} = {}) {
  authorize(actor);
  if (!isBusinessDate(from) || !isBusinessDate(to) || from > to || Date.parse(to) - Date.parse(from) >= 366 * dayMillis) {
    fail(400, 'Informe um intervalo inclusivo de até 366 datas de aprovação.', 'INVALID_SUPPLIER_DELIVERY_RANGE');
  }
  validateSupplier(supplierId);
  if ((dueFrom !== undefined && !isBusinessDate(dueFrom)) || (dueTo !== undefined && !isBusinessDate(dueTo)) ||
      (dueFrom !== undefined && dueTo !== undefined && dueFrom > dueTo)) {
    fail(400, 'Informe um intervalo válido para a data de entrega prevista.', 'INVALID_SUPPLIER_DELIVERY_DUE_RANGE');
  }
  if (targetStatus !== undefined && !['WITH_TARGET', 'NO_TARGET'].includes(targetStatus)) {
    fail(400, 'Informe uma situação válida para o prazo previsto.', 'INVALID_SUPPLIER_DELIVERY_TARGET_STATUS');
  }
  if (targetStatus === 'NO_TARGET' && (dueFrom !== undefined || dueTo !== undefined)) {
    fail(400, 'Retire o intervalo de datas para consultar pedidos sem prazo previsto.', 'INVALID_SUPPLIER_DELIVERY_DUE_RANGE');
  }
  if ((lastReceiptFrom !== undefined && !isBusinessDate(lastReceiptFrom)) || (lastReceiptTo !== undefined && !isBusinessDate(lastReceiptTo)) ||
      (lastReceiptFrom !== undefined && lastReceiptTo !== undefined && lastReceiptFrom > lastReceiptTo)) {
    fail(400, 'Informe um intervalo válido para a data do último recebimento.', 'INVALID_SUPPLIER_DELIVERY_LAST_RECEIPT_RANGE');
  }
  if (receiptReversal !== undefined && !receiptReversalStates.has(receiptReversal)) {
    fail(400, 'Selecione uma opção válida para o histórico de estornos.', 'INVALID_SUPPLIER_DELIVERY_RECEIPT_REVERSAL');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para o desempenho de entregas.', 'INVALID_SUPPLIER_DELIVERY_CURSOR');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 pedidos.', 'INVALID_SUPPLIER_DELIVERY_LIMIT');
  }
  const { rows: [report] } = await db.query(cohortQuery, [actor.companyId, actor.branchId, from, to,
    supplierId?.toLowerCase() ?? null, size + 1, cursor ?? null, dueFrom ?? null, dueTo ?? null,
    targetStatus === undefined ? null : targetStatus === 'WITH_TARGET', lastReceiptFrom ?? null, lastReceiptTo ?? null,
    receiptReversalStates.get(receiptReversal) ?? null]);
  if (!report) fail(404, 'Filial não encontrada.', 'SUPPLIER_DELIVERY_BRANCH_NOT_FOUND');
  if (!report.cursorFound) fail(400, 'Informe um cursor de pedido que pertença ao recorte.', 'INVALID_SUPPLIER_DELIVERY_CURSOR');
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: report.timeZone });
  const page = report.orders.slice(0, size);
  const truncated = report.orders.length > size;
  const filters = { from, to, supplierId: supplierId?.toLowerCase() ?? null, limit: size,
    ...(dueFrom === undefined ? {} : { dueFrom }), ...(dueTo === undefined ? {} : { dueTo }),
    ...(targetStatus === undefined ? {} : { targetStatus }),
    ...(lastReceiptFrom === undefined ? {} : { lastReceiptFrom }), ...(lastReceiptTo === undefined ? {} : { lastReceiptTo }),
    ...(receiptReversal === undefined ? {} : { receiptReversal }),
    ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }) };
  return { filters, report: { from, to, timeZone: report.timeZone,
    orders: page.map(order => deliveryView(order, report.asOf, formatter)), truncated,
    ...(report.total == null ? {} : { total: report.total }),
    ...(truncated ? { nextCursor: page.at(-1).id } : {}) } };
}

export async function getSupplierDeliveryPerformance(db, actor, selection) {
  return (await readSupplierDeliveryPerformance(db, actor, selection)).report;
}

export async function exportSupplierDeliveryPerformance(db, actor, selection) {
  const { filters, report } = await readSupplierDeliveryPerformance(db, actor, selection);
  return { schemaVersion: 1, ...report, filters };
}

function overdueDays(value) {
  if (value === undefined) return undefined;
  const days = typeof value === 'string' && /^[1-9]\d{0,6}$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(days) || days < 1 || days > overdueDaysLimit) {
    fail(400, 'Informe um número inteiro positivo de dias de atraso.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_OVERDUE_DAYS');
  }
  return days;
}

async function readSupplierDeliveryWorklist(db, actor, {
  supplierId, status, orderId, sku, receiptProgress, receiptReversal, minOverdueDays, maxOverdueDays, dueFrom, dueTo,
  receiptActivity, minReceiptIdleDays, minPendingQuantity, maxPendingQuantity, limit = pageSize, cursor,
} = {}) {
  authorize(actor);
  validateSupplier(supplierId);
  if (orderId !== undefined && (typeof orderId !== 'string' || orderId.length !== 36 || !uuid.test(orderId))) {
    fail(400, 'Informe o UUID completo do pedido.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_ORDER');
  }
  if (sku !== undefined && (typeof sku !== 'string' || !sku.trim() || sku.trim().length > 120 || sku.includes('\0'))) {
    fail(400, 'Informe o SKU completo do item pendente.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_SKU');
  }
  if (minPendingQuantity !== undefined || maxPendingQuantity !== undefined) {
    if (sku === undefined || [minPendingQuantity, maxPendingQuantity].some(bound => bound !== undefined
      && (typeof bound !== 'string' || !/^(0|[1-9][0-9]{0,29})$/.test(bound)))
      || (minPendingQuantity !== undefined && maxPendingQuantity !== undefined
        && BigInt(minPendingQuantity) > BigInt(maxPendingQuantity))) {
      fail(400, 'Informe o SKU e limites válidos de quantidade pendente, em inteiros de até 30 dígitos.',
        'INVALID_SUPPLIER_DELIVERY_PENDING_QUANTITY_RANGE');
    }
  }
  if (receiptProgress !== undefined && !receiptProgressStates.has(receiptProgress)) {
    fail(400, 'Informe uma etapa de recebimento válida.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_RECEIPT_PROGRESS');
  }
  if (receiptReversal !== undefined && !receiptReversalStates.has(receiptReversal)) {
    fail(400, 'Informe uma situação de estorno válida.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_RECEIPT_REVERSAL');
  }
  if (receiptActivity !== undefined && receiptActivity !== '1') {
    fail(400, 'Use receiptActivity=1 para detalhar a última atividade de recebimento.', 'INVALID_SUPPLIER_RECEIPT_ACTIVITY');
  }
  const minimumIdle = typeof minReceiptIdleDays === 'string' && /^(0|[1-9]\d{0,6})$/.test(minReceiptIdleDays)
    ? Number(minReceiptIdleDays) : minReceiptIdleDays;
  if (minimumIdle !== undefined && (!Number.isInteger(minimumIdle) || minimumIdle < 0 || minimumIdle > overdueDaysLimit)) {
    fail(400, 'Informe um número inteiro válido de dias sem recebimento.', 'INVALID_SUPPLIER_RECEIPT_IDLE_DAYS');
  }
  if ((dueFrom !== undefined && !isBusinessDate(dueFrom)) || (dueTo !== undefined && !isBusinessDate(dueTo))
      || (dueFrom && dueTo && dueFrom > dueTo)) {
    fail(400, 'Informe um intervalo válido de datas de entrega previstas.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_DUE_RANGE');
  }
  const minimumDays = overdueDays(minOverdueDays);
  const maximumDays = overdueDays(maxOverdueDays);
  if (minimumDays !== undefined && maximumDays !== undefined && minimumDays > maximumDays) {
    fail(400, 'Informe um intervalo válido de dias de atraso.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_OVERDUE_DAYS');
  }
  const position = typeof cursor === 'string' ? cursor.split('/') : [];
  const [afterDue, afterId] = position;
  if (cursor !== undefined && (position.length !== 2 || !(afterDue === 'none' || isBusinessDate(afterDue)) || !uuid.test(afterId))) {
    fail(400, 'Informe um cursor válido para a fila de entregas.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_CURSOR');
  }
  const normalizedOrder = orderId?.toLowerCase();
  const product = sku?.trim();
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (status !== undefined && !pendingStatuses.has(status) || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe uma situação de prazo e um limite entre 1 e 100 válidos.', 'INVALID_SUPPLIER_DELIVERY_WORKLIST_FILTER');
  }
  const { rows: [report] } = await db.query(worklistQuery,
    [actor.companyId, actor.branchId, supplierId?.toLowerCase() ?? null, status ?? null, size + 1, normalizedOrder ?? null,
      product ?? null, afterId ?? null, afterDue === 'none' ? null : afterDue ?? null, receiptProgress ?? null, minimumDays ?? null,
      dueFrom ?? null, dueTo ?? null, maximumDays ?? null, receiptReversalStates.get(receiptReversal) ?? null,
      receiptActivity === '1' || minimumIdle !== undefined, minimumIdle ?? null,
      minPendingQuantity ?? null, maxPendingQuantity ?? null]);
  if (!report) fail(404, 'Filial não encontrada.', 'SUPPLIER_DELIVERY_BRANCH_NOT_FOUND');
  const { orders, skuSummary, ...scope } = report;
  const filters = { supplierId: supplierId?.toLowerCase() ?? null, status: status ?? null, limit: size,
    ...(normalizedOrder === undefined ? {} : { orderId: normalizedOrder }), ...(product === undefined ? {} : { sku: product }),
    ...(receiptProgress === undefined ? {} : { receiptProgress }),
    ...(receiptReversal === undefined ? {} : { receiptReversal }),
    ...(receiptActivity === undefined ? {} : { receiptActivity }),
    ...(minimumIdle === undefined ? {} : { minReceiptIdleDays: minimumIdle }),
    ...(minPendingQuantity === undefined ? {} : { minPendingQuantity }),
    ...(maxPendingQuantity === undefined ? {} : { maxPendingQuantity }),
    ...(minimumDays === undefined ? {} : { minOverdueDays: minimumDays }),
    ...(maximumDays === undefined ? {} : { maxOverdueDays: maximumDays }),
    ...(dueFrom === undefined ? {} : { dueFrom }), ...(dueTo === undefined ? {} : { dueTo }),
    ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }) };
  const page = orders.slice(0, size);
  const truncated = orders.length > size;
  const last = page.at(-1);
  return { filters, report: { ...scope, orders: page, truncated, ...(skuSummary === null ? {} : { skuSummary }),
    ...(truncated ? { nextCursor: `${last.deliveryDueDate ?? 'none'}/${last.id}` } : {}) } };
}

export async function listSupplierDeliveryWorklist(db, actor, selection) {
  return (await readSupplierDeliveryWorklist(db, actor, selection)).report;
}

export async function exportSupplierDeliveryWorklist(db, actor, selection) {
  const { report, filters } = await readSupplierDeliveryWorklist(db, actor, selection);
  return { schemaVersion: 1, ...report, filters };
}
