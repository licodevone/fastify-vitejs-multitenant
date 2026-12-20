import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { moveStock, stockPosition } from '../platform/stock.mjs';

const pattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const readers = ['controller', 'warehouse'];
const actionRoles = new Map([['initialize', 'controller'], ['issue', 'warehouse'], ['release', 'controller']]);
const pageSize = 100;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso à operação por lote.', 'PRODUCTION_LOT_STOCK_ACCESS_DENIED');
}

function identity({ sku, lotCode }) {
  if (typeof sku !== 'string' || typeof lotCode !== 'string' || !pattern.test(sku.trim()) || !pattern.test(lotCode.trim().toUpperCase())) {
    fail(400, 'Informe o SKU e o código do lote de fabricação.', 'INVALID_PRODUCTION_LOT_STOCK_FILTER');
  }
  return { sku: sku.trim(), lotCode: lotCode.trim().toUpperCase() };
}

async function snapshot(db, actor, sku, lotCode) {
  const { rows: [lot] } = await db.query(
    `SELECT report.id AS "reportId", report.lot_sku AS sku, report.lot_code AS "lotCode",
            report.quantity::text AS "producedQuantity", tag.quantity::text,
            COALESCE(stock.on_hand, 0)::text AS "onHand",
            COALESCE(stock.reserved, 0)::text AS reserved,
            (COALESCE(stock.on_hand, 0) - COALESCE(stock.reserved, 0) - COALESCE(protected.quantity, 0))::text AS "unassignedAvailable",
            ARRAY(SELECT jsonb_build_object('id', event.id, 'action', event.action, 'quantity', event.quantity::text,
                 'actorId', event.actor_id, 'reason', event.reason, 'occurredAt', event.occurred_at)
              FROM erp_production_lot_stock_event event WHERE event.report_id = report.id
              ORDER BY event.occurred_at DESC, event.id DESC LIMIT $5) AS events
       FROM erp_production_report report
       LEFT JOIN erp_production_lot_stock tag ON tag.report_id = report.id
       LEFT JOIN erp_stock_position stock ON stock.company_id = report.company_id
         AND stock.branch_id = report.lot_branch_id AND stock.sku = report.lot_sku
       LEFT JOIN LATERAL (
         SELECT sum(other.quantity) AS quantity FROM erp_production_lot_stock other
         WHERE other.company_id = report.company_id AND other.branch_id = report.lot_branch_id AND other.sku = report.lot_sku
           AND other.quantity > 0
       ) protected ON true
       WHERE report.company_id = $1 AND report.lot_branch_id = $2 AND report.lot_sku = $3 AND report.lot_code = $4`,
    [actor.companyId, actor.branchId, sku, lotCode, pageSize + 1],
  );
  if (!lot) fail(404, 'Lote de produção não encontrado nesta filial.', 'PRODUCTION_LOT_NOT_FOUND');
  const { events, ...values } = lot;
  return { ...values, status: lot.quantity === null ? 'UNVERIFIED' : 'TRACKED',
    events: events.slice(0, pageSize), truncated: events.length > pageSize };
}

export async function getProductionLotStock(db, actor, filter = {}) {
  authorize(actor, readers);
  const { sku, lotCode } = identity(filter);
  return snapshot(db, actor, sku, lotCode);
}

export async function actOnProductionLotStock(client, actor, input = {}) {
  authorize(actor, readers);
  const { action, quantity, reason } = input;
  if (!actionRoles.has(action)) fail(400, 'Informe uma operação de lote válida.', 'INVALID_PRODUCTION_LOT_STOCK_ACTION');
  authorize(actor, [actionRoles.get(action)]);
  const { sku, lotCode } = identity(input);
  if (Object.keys(input).some(key => !['sku', 'lotCode', 'action', 'quantity', 'reason'].includes(key))
    || !Number.isSafeInteger(quantity) || quantity < (action === 'initialize' ? 0 : 1)
    || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe a quantidade inteira e a justificativa da operação.', 'INVALID_PRODUCTION_LOT_STOCK_INPUT');
  }

  // Aggregate stock is the serialization point for both tagged and unassigned units.
  await stockPosition(client, actor, sku);
  const lot = await snapshot(client, actor, sku, lotCode);
  if (action === 'initialize') {
    if (lot.status === 'TRACKED') fail(409, 'O lote já tem saldo reconciliado.', 'PRODUCTION_LOT_STOCK_ALREADY_TRACKED');
    if (BigInt(quantity) > BigInt(lot.producedQuantity) || BigInt(quantity) > BigInt(lot.unassignedAvailable)) {
      fail(409, 'A contagem excede a produção do lote ou o estoque disponível sem atribuição.', 'PRODUCTION_LOT_STOCK_LIMIT');
    }
    await client.query(
      'INSERT INTO erp_production_lot_stock (report_id, company_id, branch_id, sku, quantity) VALUES ($1,$2,$3,$4,$5)',
      [lot.reportId, actor.companyId, actor.branchId, sku, quantity],
    );
  } else {
    if (lot.status !== 'TRACKED' || BigInt(quantity) > BigInt(lot.quantity)) {
      fail(409, 'O lote precisa ter saldo reconciliado e suficiente.', 'PRODUCTION_LOT_STOCK_INSUFFICIENT');
    }
    await client.query('UPDATE erp_production_lot_stock SET quantity = quantity - $2 WHERE report_id = $1', [lot.reportId, quantity]);
  }

  const eventId = randomUUID();
  if (action === 'issue') {
    await moveStock(client, actor, 'production_lot_issue', eventId, new Map([[sku, { onHand: -quantity, reserved: 0 }]]));
  }
  await client.query(
    'INSERT INTO erp_production_lot_stock_event (id, report_id, action, quantity, actor_id, reason) VALUES ($1,$2,$3,$4,$5,$6)',
    [eventId, lot.reportId, action, quantity, actor.id, reason.trim()],
  );
  return snapshot(client, actor, sku, lotCode);
}
