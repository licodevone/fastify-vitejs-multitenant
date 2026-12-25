import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { moveStock } from '../platform/stock.mjs';

const planner = 'maintenance_planner';
const technician = 'maintenance_technician';
const openStatuses = ['REQUESTED', 'IN_PROGRESS'];
const partStatuses = ['RESERVED', 'CONSUMED', 'RELEASED'];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const skuFormat = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const columns = `id, sku, quantity, status, reserved_by AS "reservedBy", reserved_at AS "reservedAt",
  reserve_reason AS "reserveReason", decided_by AS "decidedBy", decided_at AS "decidedAt", decision_reason AS "decisionReason"`;

function authorize(actor, roles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem permissão para esta operação de peças.', 'MAINTENANCE_PART_ACCESS_DENIED');
}

function scope(actor, orderId) {
  if (typeof orderId !== 'string' || !uuid.test(orderId)) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return [actor.companyId, actor.branchId, orderId];
}

function justification(value) {
  const reason = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!reason || reason.length > 400 || reason.includes('\0')) fail(400, 'Informe a justificativa com até 400 caracteres.', 'INVALID_MAINTENANCE_PART_REASON');
  return reason;
}

function expose(part) {
  return { ...part, quantity: Number(part.quantity) };
}

async function lockOrder(client, key) {
  const { rows: [order] } = await client.query(
    `SELECT status, requested_by AS "requestedBy" FROM erp_maintenance_order
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, key,
  );
  if (!order) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return order;
}

export async function listMaintenanceParts(db, actor, orderId, { status } = {}) {
  authorize(actor, [planner, technician]);
  const key = scope(actor, orderId);
  if (status !== undefined && !partStatuses.includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as peças.', 'INVALID_MAINTENANCE_PART_STATUS');
  }
  const { rows: [order] } = await db.query(
    `SELECT ARRAY(SELECT jsonb_build_object(
      'id', part.id, 'sku', part.sku, 'quantity', part.quantity, 'status', part.status, 'reservedBy', part.reserved_by,
      'reservedAt', part.reserved_at, 'reserveReason', part.reserve_reason, 'decidedBy', part.decided_by,
      'decidedAt', part.decided_at, 'decisionReason', part.decision_reason)
      FROM erp_maintenance_part part WHERE part.company_id = $1 AND part.branch_id = $2 AND part.order_id = $3
      AND ($4::text IS NULL OR part.status = $4)
      ORDER BY (part.status = 'RESERVED') DESC, part.reserved_at DESC, part.id DESC LIMIT 101) AS parts
      FROM erp_maintenance_order WHERE company_id = $1 AND branch_id = $2 AND id = $3`, [...key, status ?? null],
  );
  if (!order) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return { parts: order.parts.slice(0, 100), truncated: order.parts.length > 100 };
}

export async function exportMaintenanceParts(db, actor, orderId, { status } = {}) {
  const report = await listMaintenanceParts(db, actor, orderId, { status });
  return { schemaVersion: 1, orderId: orderId.toLowerCase(), ...(status ? { filters: { status } } : {}), ...report };
}

export async function reserveMaintenancePart(client, actor, orderId, input = {}) {
  authorize(actor, [planner]);
  const key = scope(actor, orderId);
  const sku = typeof input.sku === 'string' ? input.sku.trim() : '';
  const { quantity } = input;
  if (!skuFormat.test(sku) || !Number.isSafeInteger(quantity) || quantity < 1) {
    fail(400, 'Informe um SKU e uma quantidade inteira positiva.', 'INVALID_MAINTENANCE_PART');
  }
  const reason = justification(input.reason);
  const order = await lockOrder(client, key);
  if (!openStatuses.includes(order.status)) fail(409, 'A ordem já foi encerrada.', 'MAINTENANCE_PART_ORDER_CLOSED');
  const product = await client.query(
    'SELECT sku FROM erp_product WHERE company_id = $1 AND sku = $2 AND active FOR SHARE', [actor.companyId, sku],
  );
  if (!product.rowCount) fail(404, 'Produto ativo não encontrado na empresa.', 'MAINTENANCE_PART_PRODUCT_NOT_FOUND');
  const id = randomUUID();
  await moveStock(client, actor, 'maintenance_part_reserve', id, new Map([[sku, { onHand: 0, reserved: quantity }]]));
  const { rows: [part] } = await client.query(
    `INSERT INTO erp_maintenance_part (company_id, branch_id, order_id, id, sku, quantity, reserved_by, reserve_reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${columns}`, [...key, id, sku, quantity, actor.id, reason],
  );
  return expose(part);
}

export async function actOnMaintenancePart(client, actor, orderId, partId, action, input = {}) {
  if (!['consume', 'release'].includes(action)) fail(404, 'Ação de peças não encontrada.', 'INVALID_MAINTENANCE_PART_ACTION');
  const consume = action === 'consume';
  authorize(actor, [consume ? technician : planner]);
  const key = scope(actor, orderId);
  if (typeof partId !== 'string' || !uuid.test(partId)) fail(404, 'Reserva de peça não encontrada.', 'MAINTENANCE_PART_NOT_FOUND');
  const reason = justification(input.reason);
  const order = await lockOrder(client, key);
  if (consume ? order.status !== 'IN_PROGRESS' : !openStatuses.includes(order.status)) {
    fail(409, 'A ordem não admite essa ação no estado atual.', 'MAINTENANCE_PART_ORDER_STATE');
  }
  if (consume && order.requestedBy === actor.id) fail(403, 'O solicitante da ordem não pode executá-la.', 'MAINTENANCE_SEGREGATION_REQUIRED');
  const { rows: [part] } = await client.query(
    'SELECT sku, quantity, status FROM erp_maintenance_part WHERE company_id = $1 AND branch_id = $2 AND order_id = $3 AND id = $4',
    [...key, partId],
  );
  if (!part) fail(404, 'Reserva de peça não encontrada.', 'MAINTENANCE_PART_NOT_FOUND');
  if (part.status !== 'RESERVED') fail(409, 'A reserva já foi encerrada.', 'MAINTENANCE_PART_ALREADY_DECIDED');
  const quantity = Number(part.quantity);
  await moveStock(client, actor, `maintenance_part_${action}`, partId,
    new Map([[part.sku, { onHand: consume ? -quantity : 0, reserved: -quantity }]]));
  const { rows: [decided] } = await client.query(
    `UPDATE erp_maintenance_part SET status = $5, decided_by = $6, decided_at = clock_timestamp(), decision_reason = $7
     WHERE company_id = $1 AND branch_id = $2 AND order_id = $3 AND id = $4 RETURNING ${columns}`,
    [...key, partId, consume ? 'CONSUMED' : 'RELEASED', actor.id, reason],
  );
  return expose(decided);
}

// Called by the order transition while it holds the same order row lock as the part commands.
export async function releaseRemainingMaintenanceParts(client, actor, orderId, reason) {
  const key = scope(actor, orderId);
  const { rows } = await client.query(
    `SELECT sku, sum(quantity)::text AS quantity FROM erp_maintenance_part
     WHERE company_id = $1 AND branch_id = $2 AND order_id = $3 AND status = 'RESERVED' GROUP BY sku`, key,
  );
  if (!rows.length) return;
  await moveStock(client, actor, 'maintenance_order_close', orderId,
    new Map(rows.map(row => [row.sku, { onHand: 0, reserved: -Number(row.quantity) }])));
  await client.query(
    `UPDATE erp_maintenance_part SET status = 'RELEASED', decided_by = $4, decided_at = clock_timestamp(), decision_reason = $5
     WHERE company_id = $1 AND branch_id = $2 AND order_id = $3 AND status = 'RESERVED'`, [...key, actor.id, reason],
  );
}
