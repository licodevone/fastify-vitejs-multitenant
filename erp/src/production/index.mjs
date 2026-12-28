import { randomUUID } from 'node:crypto';
import { lockManufacturingDefinitions } from '../manufacturing/index.mjs';
import { getActiveManufacturingRouting } from '../manufacturing/routings.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { moveStock, stockPosition } from '../platform/stock.mjs';
import { canReadProductionLotStock, getProductionLotStock, outputReversalEvidence } from './lot-stock.mjs';
import { requireFinishedRouteSteps } from './route-execution.mjs';

const validSku = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const validLot = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/i;
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const readers = ['manufacturing_planner', 'manufacturing_manager', 'production_operator', 'warehouse', 'controller'];
const orderStatuses = new Set(['DRAFT', 'RELEASED', 'COMPLETED', 'CANCELLED']);
const orderPageSize = 100;
const actions = new Map([
  ['release', { role: 'manufacturing_manager', prefix: 'released', reason: 'release_reason', status: 'RELEASED' }],
  ['complete', { role: 'production_operator', prefix: 'completed', reason: 'completion_reason', status: 'COMPLETED' }],
  ['report', { role: 'production_operator' }],
  ['loss', { role: 'production_operator' }],
  ['reverse-loss', { role: 'manufacturing_manager' }],
  ['reverse-output', { role: 'manufacturing_manager' }],
  ['cancel', { role: 'manufacturing_manager', prefix: 'cancelled', reason: 'cancellation_reason', status: 'CANCELLED' }],
]);
const reportDetails = `jsonb_build_object('id', report.id, 'reference', report.reference, 'quantity', report.quantity, 'kind', report.kind, 'lotCode', report.lot_code,
    'reportedBy', report.reported_by, 'reportedAt', report.reported_at, 'reason', report.reason,
    'reversal', CASE WHEN reversal.id IS NOT NULL THEN jsonb_build_object('id', reversal.id,
      'reversedBy', reversal.reversed_by, 'reversedAt', reversal.reversed_at, 'reason', reversal.reason) END)`;
const reportReversal = `LEFT JOIN LATERAL (
      SELECT id, reversed_by, reversed_at, reason FROM erp_production_loss_reversal WHERE report_id = report.id
      UNION ALL
      SELECT id, reversed_by, reversed_at, reason FROM erp_production_output_reversal WHERE report_id = report.id
    ) reversal ON true`;
const withDetails = `SELECT order_row.*,
  ARRAY(SELECT jsonb_build_object('sku', part.sku, 'quantity', part.quantity)
    FROM erp_production_order_component part
    WHERE part.company_id = order_row.company_id AND part.order_id = order_row.id ORDER BY part.sku COLLATE "C") AS components,
  ARRAY(SELECT ${reportDetails} FROM erp_production_report report ${reportReversal}
    WHERE report.company_id = order_row.company_id AND report.order_id = order_row.id
    ORDER BY report.reported_at DESC, report.id DESC LIMIT 51) AS reports
  FROM erp_production_order order_row`;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso à ação de produção.', 'PRODUCTION_ACCESS_DENIED');
}

function processedQuantity(order) {
  return Number(order.produced_quantity) + Number(order.lost_quantity);
}

function expose(row) {
  return {
    id: row.id, sku: row.sku, quantity: Number(row.quantity), billId: row.bill_id, billRevision: row.bill_revision,
    producedQuantity: Number(row.produced_quantity), lostQuantity: Number(row.lost_quantity),
    remainingQuantity: Number(row.quantity) - processedQuantity(row),
    routing: row.routing_snapshot,
    reports: row.reports.slice(0, 50), reportHistoryTruncated: row.reports.length > 50,
    components: row.components, status: row.status, createdBy: row.created_by, createdAt: row.created_at,
    releasedBy: row.released_by, releasedAt: row.released_at, releaseReason: row.release_reason,
    completedBy: row.completed_by, completedAt: row.completed_at, completionReason: row.completion_reason,
    cancelledBy: row.cancelled_by, cancelledAt: row.cancelled_at, cancellationReason: row.cancellation_reason,
  };
}

async function requireActiveProducts(client, companyId, sku, components, { lock = true } = {}) {
  const skus = [sku, ...components.map(part => part.sku)];
  const products = await client.query(
    `SELECT sku FROM erp_product WHERE company_id = $1 AND sku = ANY($2::text[]) AND active ORDER BY sku${lock ? ' FOR SHARE' : ''}`,
    [companyId, skus],
  );
  if (products.rowCount !== skus.length) fail(409, 'Todos os produtos da ordem precisam estar ativos.', 'PRODUCTION_PRODUCT_INACTIVE');
}

function productionOrderFilters(actor, { status, orderId, sku, componentSku, createdFrom, createdTo }) {
  authorize(actor, readers);
  if (status !== undefined && !orderStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a ordem de produção.', 'INVALID_PRODUCTION_ORDER_STATUS');
  }
  if (orderId !== undefined && (typeof orderId !== 'string' || orderId.length !== 36 || !validId.test(orderId))) {
    fail(400, 'Informe o identificador completo da ordem de produção.', 'INVALID_PRODUCTION_ORDER_ID');
  }
  if ((createdFrom !== undefined && !isBusinessDate(createdFrom)) || (createdTo !== undefined && !isBusinessDate(createdTo))
    || (createdFrom !== undefined && createdTo !== undefined && createdFrom > createdTo)) {
    fail(400, 'Informe um intervalo válido de datas de criação em UTC.', 'INVALID_PRODUCTION_ORDER_CREATION_RANGE');
  }
  const filters = { status: status ?? null };
  if (orderId !== undefined) filters.orderId = orderId.toLowerCase();
  if (createdFrom !== undefined) filters.createdFrom = createdFrom;
  if (createdTo !== undefined) filters.createdTo = createdTo;
  for (const [key, value] of Object.entries({ sku, componentSku })) {
    if (value === undefined) continue;
    const normalized = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (!validSku.test(normalized)) fail(400, 'Informe o código completo do produto ou insumo.', 'INVALID_PRODUCTION_ORDER_SKU');
    filters[key] = normalized;
  }
  return filters;
}

async function readProductionOrders(db, actor, { status, orderId, sku, componentSku, createdFrom, createdTo }, limit,
  { cursor, paged = false } = {}) {
  const { rows } = await db.query(
    `WITH anchor AS (
       SELECT created_at, id FROM erp_production_order WHERE company_id = $1 AND branch_id = $2 AND id = $8::uuid
     ), filtered AS NOT MATERIALIZED (
       SELECT order_row.id, order_row.created_at FROM erp_production_order order_row
       WHERE order_row.company_id = $1 AND order_row.branch_id = $2
       AND ($3::text IS NULL OR order_row.status = $3)
       AND ($4::uuid IS NULL OR order_row.id = $4)
       AND ($5::text IS NULL OR order_row.sku = $5)
       AND ($10::date IS NULL OR order_row.created_at >= ($10::date::timestamp AT TIME ZONE 'UTC'))
       AND ($11::date IS NULL OR order_row.created_at < (($11::date + 1)::timestamp AT TIME ZONE 'UTC'))
       AND ($6::text IS NULL OR EXISTS (
         SELECT 1 FROM erp_production_order_component part
         WHERE part.company_id = order_row.company_id AND part.order_id = order_row.id AND part.sku = $6
       ))
     ), selected AS (
       SELECT id FROM filtered WHERE $8::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
       ORDER BY created_at DESC, id DESC LIMIT $7
     ), page AS (
       ${withDetails} JOIN selected ON selected.id = order_row.id
     )
     SELECT page.*, meta.total, ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS cursor_found
     FROM (SELECT CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta
     LEFT JOIN page ON true ORDER BY page.created_at DESC, page.id DESC`,
    [actor.companyId, actor.branchId, status, orderId ?? null, sku ?? null, componentSku ?? null, limit, cursor ?? null, paged,
      createdFrom ?? null, createdTo ?? null],
  );
  if (!rows[0].cursor_found) fail(400, 'Informe um cursor da filial consultada.', 'INVALID_PRODUCTION_ORDER_CURSOR');
  return { rows: rows[0].id === null ? [] : rows, total: rows[0].total };
}

export async function listProductionOrders(db, actor, selection = {}) {
  const { rows } = await readProductionOrders(db, actor, productionOrderFilters(actor, selection), orderPageSize);
  return rows.map(expose);
}

async function readProductionOrderPage(db, actor, selection) {
  const filters = productionOrderFilters(actor, selection);
  const { limit, cursor } = selection;
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? orderPageSize;
  if (!Number.isInteger(size) || size < 1 || size > orderPageSize) {
    fail(400, 'Informe um limite de 1 a 100 ordens.', 'INVALID_PRODUCTION_ORDER_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !validId.test(cursor))) {
    fail(400, 'Informe um cursor válido para as ordens.', 'INVALID_PRODUCTION_ORDER_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows, total } = await readProductionOrders(db, actor, filters, size + 1, { cursor, paged });
  const orders = rows.slice(0, size).map(expose);
  const truncated = rows.length > size;
  if (limit !== undefined) filters.limit = size;
  if (cursor !== undefined) filters.cursor = cursor.toLowerCase();
  return { filters, orders, truncated, pagination: paged ? { total, nextCursor: truncated ? orders.at(-1).id : null } : {} };
}

export async function listProductionOrderPage(db, actor, selection = {}) {
  const { orders, pagination } = await readProductionOrderPage(db, actor, selection);
  return { orders, ...pagination };
}

export async function exportProductionOrderRegistry(db, actor, selection = {}) {
  const { filters, orders, truncated, pagination } = await readProductionOrderPage(db, actor, selection);
  return { schemaVersion: 1, filters, orders, truncated, ...pagination };
}

export async function readProductionOrderYield(db, actor, orderId, { daily, from, to, dateBasis } = {}) {
  authorize(actor, readers);
  if (typeof orderId !== 'string' || orderId.length !== 36 || !validId.test(orderId)) {
    fail(400, 'Informe o identificador completo da ordem de produção.', 'INVALID_PRODUCTION_ORDER_ID');
  }
  if (daily !== undefined && daily !== '1') fail(400, 'Use daily=1 para consultar o rendimento por dia.', 'INVALID_PRODUCTION_YIELD_DAILY');
  if (dateBasis !== undefined && (dateBasis !== 'EVENT_DATE' || daily !== '1')) {
    fail(400, 'Use daily=1 e dateBasis=EVENT_DATE para conferir os estornos na data de registro.', 'INVALID_PRODUCTION_YIELD_DATE_BASIS');
  }
  const ranged = from !== undefined || to !== undefined;
  if (ranged && (daily !== '1' || (from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to))
    || (from && to && from > to))) {
    fail(400, 'Use daily=1 e informe datas válidas em ordem para o rendimento diário.', 'INVALID_PRODUCTION_YIELD_RANGE');
  }
  const sums = `coalesce(sum(quantity) FILTER (WHERE kind = 'OUTPUT' AND original), 0)::text AS "grossOutput",
    coalesce(sum(quantity) FILTER (WHERE kind = 'LOSS' AND original), 0)::text AS "grossLoss",
    coalesce(sum(quantity) FILTER (WHERE kind = 'OUTPUT' AND output_reversed), 0)::text AS "reversedOutput",
    coalesce(sum(quantity) FILTER (WHERE kind = 'LOSS' AND loss_reversed), 0)::text AS "reversedLoss"`;
  const { rows: [summary] } = await db.query(`WITH orders AS (
    SELECT id, company_id, sku, quantity, produced_quantity, lost_quantity FROM erp_production_order
    WHERE company_id = $1 AND branch_id = $2 AND id = $3
  ), reports AS (
    SELECT report.quantity, report.kind, report.reported_at, true AS original,
      coalesce(output_reversal.reversed_at, loss_reversal.reversed_at) AS reversed_at,
      output_reversal.id IS NOT NULL AS output_reversed, loss_reversal.id IS NOT NULL AS loss_reversed
    FROM orders JOIN erp_production_report report ON (report.company_id, report.order_id) = (orders.company_id, orders.id)
    LEFT JOIN erp_production_output_reversal output_reversal ON output_reversal.report_id = report.id
    LEFT JOIN erp_production_loss_reversal loss_reversal ON loss_reversal.report_id = report.id
  ), totals AS (
    SELECT ${sums} FROM reports
  ), daily_events AS (
    SELECT quantity, kind, reported_at AS event_at, original,
      NOT $7::boolean AND output_reversed AS output_reversed, NOT $7::boolean AND loss_reversed AS loss_reversed
    FROM reports WHERE $4::boolean
    UNION ALL
    SELECT quantity, kind, reversed_at AS event_at, false AS original, output_reversed, loss_reversed
    FROM reports WHERE $4::boolean AND $7::boolean AND reversed_at IS NOT NULL
  ), daily_reports AS (
    SELECT * FROM daily_events
    WHERE ($5::date IS NULL OR event_at >= ($5::date::timestamp AT TIME ZONE 'UTC'))
      AND ($6::date IS NULL OR event_at < (($6::date + 1)::timestamp AT TIME ZONE 'UTC'))
  ), days AS (
    SELECT to_char(event_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date, ${sums}
    FROM daily_reports GROUP BY 1
  ), ranged_totals AS (
    SELECT ${sums} FROM daily_reports WHERE $5::date IS NOT NULL OR $6::date IS NOT NULL
  ) SELECT orders.id AS "orderId", orders.sku, orders.quantity::text AS planned,
      orders.produced_quantity::text AS "recordedOutput", orders.lost_quantity::text AS "recordedLoss",
      totals.*, CASE WHEN $4 THEN ARRAY(SELECT to_jsonb(days) FROM days ORDER BY date) END AS days,
      to_jsonb(ranged_totals) AS "rangedTotals"
    FROM orders CROSS JOIN totals CROSS JOIN ranged_totals`, [
    actor.companyId, actor.branchId, orderId, daily === '1', from ?? null, to ?? null, dateBasis === 'EVENT_DATE',
  ]);
  if (!summary) fail(404, 'Ordem de produção não encontrada nesta filial.', 'PRODUCTION_ORDER_NOT_FOUND');
  const { orderId: id, sku, planned, recordedOutput, recordedLoss, grossOutput, grossLoss, reversedOutput, reversedLoss } = summary;
  const output = BigInt(grossOutput) - BigInt(reversedOutput);
  const loss = BigInt(grossLoss) - BigInt(reversedLoss);
  const processed = output + loss;
  const outputShareBasisPoints = processed === 0n ? null : Number((output * 10000n + processed / 2n) / processed);
  const tracked = (gross, reversed) => ({ gross, reversed, net: String(BigInt(gross) - BigInt(reversed)) });
  const movements = row => ({ output: tracked(row.grossOutput, row.reversedOutput), loss: tracked(row.grossLoss, row.reversedLoss) });
  const reconciled = (gross, reversed, net, recorded) => ({ ...tracked(gross, reversed), recorded, difference: String(net - BigInt(recorded)) });
  return { schemaVersion: 1, orderId: id, sku, planned, processed: String(processed), pending: String(BigInt(planned) - processed),
    status: output === BigInt(recordedOutput) && loss === BigInt(recordedLoss) ? 'MATCHED' : 'DIVERGENT',
    output: reconciled(grossOutput, reversedOutput, output, recordedOutput), loss: reconciled(grossLoss, reversedLoss, loss, recordedLoss),
    outputShareBasisPoints, lossShareBasisPoints: outputShareBasisPoints === null ? null : 10000 - outputShareBasisPoints,
    ...(dateBasis === undefined ? {} : { dateBasis }),
    ...(daily === '1' ? { daily: summary.days.map(day => ({ date: day.date, ...movements(day) })) } : {}),
    ...(ranged ? { period: { from: from ?? null, to: to ?? null, ...movements(summary.rangedTotals) } } : {}) };
}

function reconcileReportMovements({ sku, report, movements, components, planned, recordedQuantity }) {
  if (!components.length) return { status: 'UNAVAILABLE', rows: [] };
  const quantityReported = BigInt(recordedQuantity);
  const expected = new Map(components.map(part => [part.sku, -(BigInt(part.quantity) * quantityReported / BigInt(planned))]));
  if (report.kind === 'OUTPUT') expected.set(sku, quantityReported);
  const observed = new Map();
  for (const move of movements) {
    const phase = move.sourceType.endsWith('_reversal') ? 'REVERSAL' : 'ORIGINAL';
    if (!observed.has(move.sku)) observed.set(move.sku, new Map());
    const phases = observed.get(move.sku);
    const current = phases.get(phase) ?? { onHand: 0n, reserved: false, count: 0 };
    phases.set(phase, { onHand: current.onHand + BigInt(move.onHandDelta),
      reserved: current.reserved || BigInt(move.reservedDelta) !== 0n, count: current.count + 1 });
  }
  const rows = [];
  for (const product of [...new Set([...expected.keys(), ...observed.keys()])].sort()) {
    const quantity = expected.get(product) ?? 0n;
    for (const [phase, target] of [['ORIGINAL', quantity], ['REVERSAL', report.reversal ? -quantity : 0n]]) {
      const { onHand = 0n, reserved = false, count = 0 } = observed.get(product)?.get(phase) ?? {};
      if (target === 0n && count === 0) continue;
      const matched = onHand === target && !reserved && count === Number(target !== 0n);
      rows.push({ sku: product, phase, expectedOnHandDelta: String(target), recordedOnHandDelta: String(onHand),
        difference: String(onHand - target), movementCount: count, hasReservationChange: reserved, status: matched ? 'MATCHED' : 'DIVERGENT' });
    }
  }
  return { status: rows.some(row => row.status === 'DIVERGENT') ? 'DIVERGENT' : 'MATCHED', rows };
}

export async function exportProductionReportDossier(db, actor, orderId, reportId, { reconciliation } = {}) {
  authorize(actor, readers);
  if ([orderId, reportId].some(id => typeof id !== 'string' || id.length !== 36 || !validId.test(id))) {
    fail(400, 'Informe uma ordem e um apontamento de produção válidos.', 'INVALID_PRODUCTION_REPORT');
  }
  if (reconciliation !== undefined && reconciliation !== '1') {
    fail(400, 'Use reconciliation=1 para conferir os movimentos do apontamento.', 'INVALID_PRODUCTION_REPORT_RECONCILIATION');
  }
  const { rows: [dossier] } = await db.query(`SELECT order_row.id AS "orderId", order_row.sku,
    order_row.bill_revision AS "billRevision", (order_row.routing_snapshot->>'revision')::integer AS "routingRevision",
    ${reportDetails} AS report, order_row.quantity::text AS planned, report.quantity::text AS "recordedQuantity",
    CASE WHEN $5::boolean THEN ARRAY(SELECT jsonb_build_object('sku', part.sku, 'quantity', part.quantity::text)
      FROM erp_production_order_component part WHERE part.company_id = $1 AND part.order_id = order_row.id) END AS components,
    ARRAY(SELECT jsonb_build_object('sku', input.input_sku, 'lotCode', source.lot_code, 'quantity', input.quantity, 'reportId', source.id)
      FROM erp_production_input_lot input JOIN erp_production_report source ON source.id = input.input_report_id
      WHERE input.output_report_id = report.id AND input.company_id = $1 AND input.branch_id = $2
      ORDER BY input.input_sku COLLATE "C", source.lot_code COLLATE "C") AS "inputLots",
    ARRAY(SELECT jsonb_build_object('id', movement.id::text, 'sku', movement.sku, 'sourceType', movement.source_type,
        'sourceId', movement.source_id, 'onHandDelta', movement.on_hand_delta::text, 'reservedDelta', movement.reserved_delta::text,
        'occurredAt', movement.occurred_at)
      FROM erp_stock_movement movement WHERE movement.company_id = $1 AND movement.branch_id = $2
        AND ((movement.source_id = report.id AND movement.source_type IN ('production_order', 'production_report', 'production_loss'))
          OR (movement.source_id = reversal.id AND movement.source_type IN ('production_loss_reversal', 'production_output_reversal')))
      ORDER BY movement.id) AS movements
    FROM erp_production_order order_row JOIN erp_production_report report
      ON report.company_id = order_row.company_id AND report.order_id = order_row.id ${reportReversal}
    WHERE order_row.company_id = $1 AND order_row.branch_id = $2 AND order_row.id = $3 AND report.id = $4`,
  [actor.companyId, actor.branchId, orderId, reportId, reconciliation === '1']);
  if (!dossier) fail(404, 'Apontamento não encontrado nesta ordem e filial.', 'PRODUCTION_REPORT_NOT_FOUND');
  const { planned, recordedQuantity, components, ...report } = dossier;
  return { schemaVersion: 1, ...report, ...(components ? { reconciliation: reconcileReportMovements(dossier) } : {}) };
}

function normalizeLotCode(value) {
  if (typeof value !== 'string' || !validLot.test(value.trim())) {
    fail(400, 'Informe um código de lote alfanumérico de até 80 caracteres.', 'INVALID_PRODUCTION_LOT_CODE');
  }
  return value.trim().toUpperCase();
}

function normalizeInputLots(inputLots, outputLot) {
  if (!Array.isArray(inputLots) || inputLots.length > 100 || (inputLots.length && !outputLot)) {
    fail(400, 'Informe até 100 lotes de insumos e identifique o lote produzido.', 'INVALID_PRODUCTION_INPUT_LOTS');
  }
  const seen = new Set();
  return inputLots.map(input => {
    if (!input || typeof input.sku !== 'string' || !validSku.test(input.sku)
      || !Number.isSafeInteger(input.quantity) || input.quantity < 1) {
      fail(400, 'Informe o SKU e a quantidade inteira positiva do insumo.', 'INVALID_PRODUCTION_INPUT_LOTS');
    }
    const lotCode = normalizeLotCode(input.lotCode);
    const key = `${input.sku}:${lotCode}`;
    if (seen.has(key)) fail(400, 'Informe cada lote de insumo uma única vez.', 'INVALID_PRODUCTION_INPUT_LOTS');
    seen.add(key);
    return { sku: input.sku, lotCode, quantity: input.quantity };
  });
}

export async function findProductionLot(db, actor, { sku, lotCode } = {}) {
  authorize(actor, readers);
  if (typeof sku !== 'string' || !validSku.test(sku)) fail(400, 'Informe o SKU do produto.', 'INVALID_PRODUCTION_LOT_SKU');
  const { rows: [lot] } = await db.query(
    `SELECT report.lot_code AS "lotCode", report.lot_sku AS sku, report.order_id AS "orderId",
       report.id AS "reportId", report.quantity, report.reference, report.reported_at AS "reportedAt", report.reported_by AS "reportedBy",
       order_row.bill_revision AS "billRevision", (order_row.routing_snapshot->>'revision')::integer AS "routingRevision",
       ${outputReversalEvidence} AS "outputReversal",
       ARRAY(SELECT jsonb_build_object('sku', movement.sku, 'quantity', -movement.on_hand_delta)
         FROM erp_stock_movement movement
         WHERE movement.company_id = report.company_id AND movement.branch_id = report.lot_branch_id
           AND movement.source_type IN ('production_order', 'production_report') AND movement.source_id = report.id
           AND movement.on_hand_delta < 0 ORDER BY movement.sku COLLATE "C") AS components,
       ARRAY(SELECT jsonb_build_object('sku', input.input_sku, 'lotCode', source.lot_code,
           'quantity', input.quantity, 'reportId', input.input_report_id)
         FROM erp_production_input_lot input JOIN erp_production_report source ON source.id = input.input_report_id
         WHERE input.output_report_id = report.id ORDER BY input.input_sku COLLATE "C", source.lot_code COLLATE "C") AS "inputLots",
       ARRAY(SELECT jsonb_build_object('sku', input.output_sku, 'lotCode', destination.lot_code,
           'quantity', input.quantity, 'reportId', input.output_report_id)
         FROM erp_production_input_lot input JOIN erp_production_report destination ON destination.id = input.output_report_id
         WHERE input.input_report_id = report.id ORDER BY destination.reported_at DESC, destination.id DESC LIMIT 101) AS "usedIn"
     FROM erp_production_report report JOIN erp_production_order order_row ON order_row.id = report.order_id
     LEFT JOIN erp_production_output_reversal output_reversal ON output_reversal.report_id = report.id
     WHERE report.company_id = $1 AND report.lot_branch_id = $2 AND report.lot_sku = $3 AND report.lot_code = $4`,
    [actor.companyId, actor.branchId, sku, normalizeLotCode(lotCode)],
  );
  if (!lot) fail(404, 'Lote de produção não encontrado nesta filial.', 'PRODUCTION_LOT_NOT_FOUND');
  return { ...lot, quantity: Number(lot.quantity), usedIn: lot.usedIn.slice(0, 100), usedInTruncated: lot.usedIn.length > 100 };
}

export async function exportProductionLotDossier(db, actor, filter) {
  const lot = await findProductionLot(db, actor, filter);
  const stock = canReadProductionLotStock(actor) ? await getProductionLotStock(db, actor, lot) : null;
  return { schemaVersion: 1, lot, stock };
}

export async function prepareProductionOrder(client, actor, { sku, quantity }, { lock = false } = {}) {
  authorize(actor, ['manufacturing_planner']);
  if (typeof sku !== 'string' || !validSku.test(sku) || !Number.isSafeInteger(quantity) || quantity < 1) {
    fail(400, 'Informe o SKU e uma quantidade inteira positiva.', 'INVALID_PRODUCTION_ORDER');
  }
  if (lock) await lockManufacturingDefinitions(client, actor.companyId);
  const { rows: [bill, ...more] } = await client.query(
    `SELECT bill.id, bill.revision, part.sku, part.quantity
     FROM erp_bill_of_materials bill JOIN erp_bill_of_materials_component part
       ON part.company_id = bill.company_id AND part.bill_id = bill.id
     WHERE bill.company_id = $1 AND bill.sku = $2 AND bill.status = 'ACTIVE' ORDER BY part.sku COLLATE "C"`,
    [actor.companyId, sku],
  );
  if (!bill) fail(409, 'O produto precisa de uma estrutura de materiais ativa.', 'PRODUCTION_BOM_UNAVAILABLE');
  const components = [bill, ...more].map(part => {
    const total = BigInt(quantity) * BigInt(part.quantity);
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) fail(400, 'O total de um componente excede o limite do piloto.', 'INVALID_PRODUCTION_ORDER');
    return { sku: part.sku, quantity: Number(total) };
  });
  await requireActiveProducts(client, actor.companyId, sku, components, { lock });
  const routing = await getActiveManufacturingRouting(client, actor.companyId, sku);
  return { billId: bill.id, billRevision: bill.revision, components, routing };
}

export async function createProductionOrder(client, actor, { sku, quantity }) {
  const { billId, billRevision, components, routing } = await prepareProductionOrder(client, actor, { sku, quantity }, { lock: true });
  const { rows: [order] } = await client.query(
    `INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by, routing_snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'DRAFT', $8, $9) RETURNING *`,
    [randomUUID(), actor.companyId, actor.branchId, sku, billId, billRevision, quantity, actor.id, routing],
  );
  await client.query(
    `INSERT INTO erp_production_order_component (company_id, order_id, sku, quantity)
     SELECT $1, $2, sku, quantity FROM unnest($3::text[], $4::bigint[]) AS component(sku, quantity)`,
    [actor.companyId, order.id, components.map(part => part.sku), components.map(part => part.quantity)],
  );
  return expose({ ...order, components, reports: [] });
}

async function consumeInputLots(client, actor, order, reportId, inputLots, changes) {
  const allocated = new Map();
  for (const { sku, quantity } of inputLots) {
    const total = (allocated.get(sku) ?? 0n) + BigInt(quantity);
    if (total > BigInt(-(changes.get(sku)?.onHand ?? 0))) {
      fail(409, 'A quantidade por lote excede o consumo deste insumo no apontamento.', 'PRODUCTION_INPUT_LOT_QUANTITY');
    }
    allocated.set(sku, total);
  }
  // Use the same lock order as aggregate stock movements and sales lot updates.
  for (const sku of [...changes.keys()].sort((a, b) => a.localeCompare(b))) await stockPosition(client, actor, sku);
  for (const { sku, lotCode, quantity } of inputLots) {
    const { rows: [source] } = await client.query(
      `UPDATE erp_production_lot_stock stock SET quantity = stock.quantity - $5
       FROM erp_production_report report
       WHERE stock.report_id = report.id AND stock.company_id = $1 AND stock.branch_id = $2
         AND stock.sku = $3 AND report.lot_code = $4 AND stock.quantity - stock.reserved >= $5
         AND NOT EXISTS (SELECT 1 FROM erp_production_lot_active_quality_hold hold WHERE hold.report_id = stock.report_id)
         AND NOT EXISTS (SELECT 1 FROM erp_production_lot_expiry expiry WHERE expiry.report_id = stock.report_id
           AND expiry.expires_on < erp_lot_business_date(stock.company_id, stock.branch_id))
       RETURNING stock.report_id`,
      [actor.companyId, actor.branchId, sku, lotCode, quantity],
    );
    if (!source) fail(409, 'O lote do insumo precisa estar reconciliado, válido, liberado e com saldo suficiente.', 'PRODUCTION_INPUT_LOT_UNAVAILABLE');
    await client.query(`INSERT INTO erp_production_input_lot
      (output_report_id, input_report_id, company_id, branch_id, output_sku, input_sku, quantity) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [reportId, source.report_id, actor.companyId, actor.branchId, order.sku, sku, quantity]);
  }
}

async function postProduction(client, actor, order, { action, reason, quantity, reference, lotCode, inputLots }) {
  const remaining = Number(order.quantity) - processedQuantity(order);
  const processed = action === 'complete' ? remaining : quantity;
  if (processed > remaining) fail(409, 'A quantidade supera o saldo da ordem.', 'PRODUCTION_QUANTITY_EXCEEDS_REMAINING');
  const finished = processed === remaining;
  if (finished && order.routing_snapshot?.steps?.length) await requireFinishedRouteSteps(client, order);
  const lost = action === 'loss' ? processed : 0;
  const output = processed - lost;
  let id = randomUUID();
  if (action === 'complete') {
    const priorCompletion = await client.query('SELECT 1 FROM erp_production_report WHERE id = $1', [order.id]);
    if (!priorCompletion.rowCount) id = order.id;
  }
  const { rows: [report] } = await client.query(
    `INSERT INTO erp_production_report (id, company_id, order_id, reference, quantity, reported_by, reason, kind, lot_code, lot_branch_id, lot_sku)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (company_id, order_id, lower(reference)) WHERE reference IS NOT NULL DO NOTHING
     RETURNING id, reference, quantity, kind, lot_code AS "lotCode", reported_by AS "reportedBy", reported_at AS "reportedAt", reason`,
    [id, actor.companyId, order.id, reference, processed, actor.id, reason, lost ? 'LOSS' : 'OUTPUT', lotCode,
      lotCode ? order.branch_id : null, lotCode ? order.sku : null],
  ).catch(error => {
    if (error.code === '23505' && error.constraint === 'erp_production_report_lot_code') {
      fail(409, 'O lote já identifica um apontamento deste produto na filial.', 'DUPLICATE_PRODUCTION_LOT');
    }
    throw error;
  });
  if (!report) fail(409, 'A referência já foi usada nesta ordem.', 'DUPLICATE_PRODUCTION_REPORT');
  const changes = new Map(order.components.map(part => {
    const consumed = BigInt(part.quantity) * BigInt(processed) / BigInt(order.quantity);
    return [part.sku, { onHand: -Number(consumed), reserved: 0 }];
  }));
  if (output) changes.set(order.sku, { onHand: output, reserved: 0 });
  if (inputLots.length) await consumeInputLots(client, actor, order, report.id, inputLots, changes);
  const movementType = { complete: 'production_order', report: 'production_report', loss: 'production_loss' };
  await moveStock(client, actor, movementType[action], report.id, changes);
  const { rows: [updated] } = await client.query(
    `UPDATE erp_production_order SET produced_quantity = produced_quantity + $4, lost_quantity = lost_quantity + $5,
       status = $6, completed_by = $7, completed_at = $8, completion_reason = $9
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *`,
    [actor.companyId, actor.branchId, order.id, output, lost, finished ? 'COMPLETED' : 'RELEASED',
      finished ? actor.id : null, finished ? report.reportedAt : null, finished ? reason : null],
  );
  return expose({ ...updated, components: order.components, reports: [
    { ...report, quantity: Number(report.quantity), reversal: null }, ...order.reports,
  ] });
}

async function reverseLoss(client, actor, order, reportId, reason) {
  const scope = [actor.companyId, actor.branchId, order.id];
  const { rows: [report] } = await client.query(
    `SELECT report.quantity, report.kind, report.reported_by, reversal.id AS reversal_id
     FROM erp_production_report report
     LEFT JOIN erp_production_loss_reversal reversal ON reversal.report_id = report.id
     WHERE report.company_id = $1 AND report.order_id = $2 AND report.id = $3`,
    [scope[0], scope[2], reportId],
  );
  if (!report) fail(404, 'Apontamento não encontrado nesta ordem.', 'PRODUCTION_REPORT_NOT_FOUND');
  if (report.kind !== 'LOSS') fail(409, 'Somente apontamentos de perda podem ser estornados.', 'PRODUCTION_REPORT_NOT_LOSS');
  if (report.reported_by === actor.id) fail(403, 'O estorno exige um responsável diferente de quem apontou a perda.', 'PRODUCTION_SEGREGATION');
  if (report.reversal_id) fail(409, 'A perda já foi estornada.', 'PRODUCTION_LOSS_ALREADY_REVERSED');
  const inspection = await client.query(
    'SELECT 1 FROM erp_quality_inspection WHERE company_id = $1 AND branch_id = $2 AND production_order_id = $3',
    scope,
  );
  if (inspection.rowCount) fail(409, 'Uma ordem inspecionada não pode ser reaberta por este fluxo.', 'PRODUCTION_LOSS_ORDER_INSPECTED');

  const original = await client.query(
    `SELECT sku, on_hand_delta, reserved_delta FROM erp_stock_movement
     WHERE company_id = $1 AND branch_id = $2 AND source_type = 'production_loss' AND source_id = $3`,
    [actor.companyId, actor.branchId, reportId],
  );
  const changes = new Map(original.rows.map(row => [row.sku, {
    onHand: -Number(row.on_hand_delta), reserved: 0,
  }]));
  const validMovements = original.rowCount === order.components.length && order.components.every(({ sku, quantity }) =>
    BigInt(quantity) * BigInt(report.quantity) / BigInt(order.quantity) === BigInt(changes.get(sku)?.onHand ?? 0));
  if (!validMovements || original.rows.some(row => row.on_hand_delta >= 0 || row.reserved_delta !== '0')) {
    fail(409, 'Os movimentos originais da perda não coincidem com os componentes registrados.', 'PRODUCTION_LOSS_MOVEMENT_MISMATCH');
  }
  const reversalId = randomUUID();
  await client.query(
    'INSERT INTO erp_production_loss_reversal (id, report_id, reversed_by, reason) VALUES ($1, $2, $3, $4)',
    [reversalId, reportId, actor.id, reason],
  );
  await moveStock(client, actor, 'production_loss_reversal', reversalId, changes);
  await client.query(
    `UPDATE erp_production_order SET lost_quantity = lost_quantity - $4, status = 'RELEASED',
       completed_by = NULL, completed_at = NULL, completion_reason = NULL
     WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [...scope, report.quantity],
  );
  const { rows: [updated] } = await client.query(
    `${withDetails} WHERE order_row.company_id = $1 AND order_row.branch_id = $2 AND order_row.id = $3`, scope,
  );
  return expose(updated);
}

async function reverseOutput(client, actor, order, reportId, reason) {
  const scope = [actor.companyId, actor.branchId, order.id];
  const { rows: [report] } = await client.query(`SELECT report.quantity, report.kind, report.reported_by, report.lot_code,
      reversal.id AS reversal_id,
      EXISTS (SELECT 1 FROM erp_quality_inspection WHERE company_id = $1 AND branch_id = $2 AND production_order_id = $3) AS inspected
    FROM erp_production_report report LEFT JOIN erp_production_output_reversal reversal ON reversal.report_id = report.id
    WHERE report.company_id = $1 AND report.order_id = $3 AND report.id = $4`, [...scope, reportId]);
  if (!report) fail(404, 'Apontamento não encontrado nesta ordem.', 'PRODUCTION_REPORT_NOT_FOUND');
  if (report.kind !== 'OUTPUT' || !report.lot_code) fail(409, 'O estorno exige um apontamento de produção com lote identificado.', 'PRODUCTION_OUTPUT_LOT_REQUIRED');
  if (report.reported_by === actor.id) fail(403, 'O estorno exige um responsável diferente de quem apontou a produção.', 'PRODUCTION_SEGREGATION');
  if (report.reversal_id) fail(409, 'A produção já foi estornada.', 'PRODUCTION_OUTPUT_ALREADY_REVERSED');
  if (report.inspected) fail(409, 'Uma ordem inspecionada exige outro processo de estorno.', 'PRODUCTION_OUTPUT_ORDER_INSPECTED');

  const expected = new Map([[order.sku, BigInt(report.quantity)]]);
  for (const { sku, quantity } of order.components) {
    const consumed = BigInt(quantity) * BigInt(report.quantity) / BigInt(order.quantity);
    if (consumed) expected.set(sku, -consumed);
  }
  const original = await client.query(`SELECT sku, on_hand_delta, reserved_delta FROM erp_stock_movement
    WHERE company_id = $1 AND branch_id = $2 AND source_type IN ('production_order', 'production_report') AND source_id = $3`,
  [scope[0], scope[1], reportId]);
  if (original.rowCount !== expected.size || new Set(original.rows.map(row => row.sku)).size !== expected.size
      || original.rows.some(row => BigInt(row.on_hand_delta) !== expected.get(row.sku) || row.reserved_delta !== '0')) {
    fail(409, 'Os movimentos originais divergem do apontamento e dos componentes congelados.', 'PRODUCTION_OUTPUT_MOVEMENT_MISMATCH');
  }
  // Sales, transfers and production consumption lock the aggregate positions before checking or writing the lot.
  for (const sku of [...expected.keys()].sort((a, b) => a.localeCompare(b))) await stockPosition(client, actor, sku);
  const { rows: [lot] } = await client.query(`SELECT quantity, reserved,
      EXISTS (SELECT 1 FROM erp_production_lot_stock_event WHERE report_id = $4 AND action <> 'initialize') AS destination,
      EXISTS (SELECT 1 FROM erp_production_input_lot WHERE input_report_id = $4) AS traced_use,
      EXISTS (SELECT 1 FROM erp_production_lot_active_quality_hold WHERE report_id = $4) AS held
    FROM erp_production_lot_stock WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND report_id = $4 FOR UPDATE`,
  [scope[0], scope[1], order.sku, reportId]);
  if (lot?.quantity !== report.quantity || lot.reserved !== '0' || lot.destination || lot.traced_use || lot.held) {
    fail(409, 'O lote precisa ter saldo integral conferido, sem reserva, bloqueio ou movimentação de destino.', 'PRODUCTION_OUTPUT_LOT_NOT_REVERSIBLE');
  }

  const reversalId = randomUUID();
  await client.query('INSERT INTO erp_production_output_reversal (id, report_id, reversed_by, reason) VALUES ($1,$2,$3,$4)',
    [reversalId, reportId, actor.id, reason]);
  await client.query('UPDATE erp_production_lot_stock SET quantity = 0 WHERE report_id = $1', [reportId]);
  await client.query(`INSERT INTO erp_production_lot_stock_event (id, report_id, action, quantity, actor_id, reason)
    VALUES ($1,$2,'production_output_reversal',$3,$4,$5)`, [reversalId, reportId, report.quantity, actor.id, reason]);
  const changes = new Map(original.rows.map(row => [row.sku, { onHand: -Number(row.on_hand_delta), reserved: 0 }]));
  await moveStock(client, actor, 'production_output_reversal', reversalId, changes);
  // The original input allocations remain immutable and identify the lots restored by this reversal.
  await client.query(`UPDATE erp_production_lot_stock source SET quantity = source.quantity + input.quantity
    FROM erp_production_input_lot input
    WHERE input.output_report_id = $3 AND (input.company_id, input.branch_id) = ($1, $2)
      AND (source.company_id, source.branch_id, source.sku, source.report_id) =
        (input.company_id, input.branch_id, input.input_sku, input.input_report_id)`, [scope[0], scope[1], reportId]);
  await client.query(`UPDATE erp_production_order SET produced_quantity = produced_quantity - $4, status = 'RELEASED',
    completed_by = NULL, completed_at = NULL, completion_reason = NULL WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
  [...scope, report.quantity]);
  const { rows: [updated] } = await client.query(
    `${withDetails} WHERE order_row.company_id = $1 AND order_row.branch_id = $2 AND order_row.id = $3`, scope);
  return expose(updated);
}

export async function actOnProductionOrder(client, actor, id, action, { reason, quantity, reference, reportId, lotCode, inputLots }) {
  const transition = actions.get(action);
  if (!transition) fail(400, 'Ação de produção inválida.', 'INVALID_PRODUCTION_ACTION');
  authorize(actor, [transition.role]);
  if (typeof id !== 'string' || !validId.test(id)) fail(404, 'Ordem não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'INVALID_PRODUCTION_REASON');
  }
  const requiresReference = action === 'report' || action === 'loss';
  const acceptsLot = action === 'report' || action === 'complete';
  if (!acceptsLot && lotCode !== undefined) fail(400, 'Informe lote somente em apontamentos de fabricação.', 'INVALID_PRODUCTION_LOT_ACTION');
  const outputLot = lotCode === undefined ? null : normalizeLotCode(lotCode);
  if (!acceptsLot && inputLots !== undefined) fail(400, 'Informe lotes de insumos somente na fabricação.', 'INVALID_PRODUCTION_INPUT_LOTS');
  const inputs = inputLots === undefined ? [] : normalizeInputLots(inputLots, outputLot);
  const reversing = action === 'reverse-loss' || action === 'reverse-output';
  if (reversing && (typeof reportId !== 'string' || !validId.test(reportId))) {
    fail(400, 'Informe o identificador do apontamento a estornar.', 'INVALID_PRODUCTION_REPORT_ID');
  }
  if (requiresReference && (!Number.isSafeInteger(quantity) || quantity < 1 || typeof reference !== 'string'
      || !reference.trim() || reference.trim().length > 100 || reference.includes('\0'))) {
    fail(400, 'Informe uma quantidade inteira positiva e uma referência de até 100 caracteres.', 'INVALID_PRODUCTION_REPORT');
  }
  const producing = action === 'complete' || requiresReference;
  if (action !== 'cancel') await lockManufacturingDefinitions(client, actor.companyId);
  const scope = [actor.companyId, actor.branchId, id];
  const { rows: [order] } = await client.query(
    `${withDetails} WHERE order_row.company_id = $1 AND order_row.branch_id = $2 AND order_row.id = $3 FOR UPDATE`, scope,
  );
  if (!order) fail(404, 'Ordem não encontrada.', 'PRODUCTION_ORDER_NOT_FOUND');
  const allowed = action === 'cancel' ? ['DRAFT', 'RELEASED']
    : reversing ? ['RELEASED', 'COMPLETED'] : [action === 'release' ? 'DRAFT' : 'RELEASED'];
  if (!allowed.includes(order.status)) fail(409, 'A ordem não está no estado exigido para a ação.', 'PRODUCTION_INVALID_STATE');
  if (action === 'reverse-loss') return reverseLoss(client, actor, order, reportId, reason.trim());
  if (action === 'reverse-output') return reverseOutput(client, actor, order, reportId, reason.trim());
  if ((action === 'release' && order.created_by === actor.id)
      || (producing && [order.created_by, order.released_by].includes(actor.id))) {
    fail(403, 'Use a identidade de um responsável diferente das fases anteriores.', 'PRODUCTION_SEGREGATION');
  }
  const started = processedQuantity(order) > 0;
  if (action === 'cancel' && started) fail(409, 'Uma ordem com apontamento registrado não pode ser cancelada.', 'PRODUCTION_ALREADY_STARTED');

  if (action !== 'cancel') {
    if (!started && !order.reports.length) {
      const active = await client.query(
        `SELECT id FROM erp_bill_of_materials WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE'`,
        [actor.companyId, order.bill_id],
      );
      if (!active.rowCount) fail(409, 'A revisão congelada deixou de estar ativa. Cancele a ordem e gere outra.', 'PRODUCTION_BOM_STALE');
    }
    await requireActiveProducts(client, actor.companyId, order.sku, order.components);
  }

  if (producing) return postProduction(client, actor, order, { action, quantity, reason: reason.trim(),
    reference: requiresReference ? reference.trim() : null, lotCode: outputLot, inputLots: inputs });
  const { rows: [updated] } = await client.query(
    `UPDATE erp_production_order SET status = $4, ${transition.prefix}_by = $5, ${transition.prefix}_at = clock_timestamp(),
       ${transition.reason} = $6 WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING *`,
    [...scope, transition.status, actor.id, reason.trim()],
  );
  return expose({ ...updated, components: order.components, reports: order.reports });
}
