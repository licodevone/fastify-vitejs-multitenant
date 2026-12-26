import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { moveStock } from '../platform/stock.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const controller = 'controller';
const planner = 'maintenance_planner';
const readers = [planner, 'maintenance_technician', controller];
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const effectiveStatus = "COALESCE(review.status, 'PENDING')";
const projection = `SELECT request.id, request.order_id AS "orderId", request.part_id AS "partId", part.sku,
  request.quantity::text, request.evidence_reference AS "evidenceReference", request.reason,
  ${effectiveStatus} AS status, request.created_by AS "createdBy", request.created_at AS "createdAt",
  review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"
  FROM erp_maintenance_part_reversal request JOIN erp_maintenance_part part ON part.id = request.part_id
  LEFT JOIN erp_maintenance_part_reversal_review review ON review.reversal_id = request.id
  WHERE request.company_id = $1 AND request.branch_id = $2`;

function scope(actor, roles, orderId) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem permissão para estorno de peças.', 'MAINTENANCE_PART_REVERSAL_ACCESS_DENIED');
  }
  if (orderId !== undefined) identifier(orderId);
  return [actor.companyId, actor.branchId, orderId ?? null];
}

function identifier(value) {
  if (typeof value !== 'string' || !uuid.test(value)) fail(404, 'Registro de manutenção não encontrado.', 'MAINTENANCE_PART_REVERSAL_NOT_FOUND');
}

function requiredText(value, label, max) {
  const text = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!text || text.length > max || text.includes('\0')) fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_MAINTENANCE_PART_REVERSAL');
  return text;
}

function expose(row) { return { ...row, quantity: Number(row.quantity) }; }

async function findReversal(db, keys, id) {
  const { rows: [record] } = await db.query(`${projection} AND request.order_id = $3 AND request.id = $4`, [...keys, id]);
  if (!record) fail(404, 'Estorno não encontrado nesta ordem.', 'MAINTENANCE_PART_REVERSAL_NOT_FOUND');
  return expose(record);
}

async function lockConsumedPart(client, keys, partId) {
  const { rows: [part] } = await client.query(`SELECT part.sku, part.quantity::text, part.status, part.decided_by AS "consumedBy",
    EXISTS(SELECT 1 FROM erp_stock_movement movement WHERE movement.company_id = $1 AND movement.branch_id = $2
      AND movement.sku = part.sku AND movement.source_type = 'maintenance_part_consume' AND movement.source_id = part.id
      AND movement.on_hand_delta = -part.quantity AND movement.reserved_delta = -part.quantity) AS "hasConsumption"
    FROM erp_maintenance_part part WHERE part.company_id = $1 AND part.branch_id = $2 AND part.order_id = $3 AND part.id = $4
    FOR UPDATE OF part`, [...keys, partId]);
  if (!part) fail(404, 'Peça não encontrada nesta ordem.', 'MAINTENANCE_PART_NOT_FOUND');
  if (part.status !== 'CONSUMED' || !part.hasConsumption) fail(409, 'O estorno exige consumo de estoque confirmado.', 'MAINTENANCE_PART_NOT_CONSUMED');
  return part;
}

async function resultByPart(client, partId) {
  const { rows: [balance] } = await client.query(`SELECT COALESCE(sum(request.quantity) FILTER (WHERE review.status = 'APPROVED'), 0)::text AS approved,
    count(*) FILTER (WHERE review.reversal_id IS NULL) > 0 AS pending
    FROM erp_maintenance_part_reversal request LEFT JOIN erp_maintenance_part_reversal_review review ON review.reversal_id = request.id
    WHERE request.part_id = $1`, [partId]);
  return balance;
}

function ensureRemaining(part, approved, quantity) {
  if (BigInt(approved) + BigInt(quantity) > BigInt(part.quantity)) {
    fail(409, 'A quantidade ultrapassa o consumo ainda disponível para estorno.', 'MAINTENANCE_PART_REVERSAL_EXCEEDS_CONSUMED');
  }
}

export async function listMaintenancePartReversals(db, actor, orderId, { status } = {}) {
  const keys = scope(actor, orderId === undefined ? [controller] : readers, orderId);
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para o estorno de peças.', 'INVALID_MAINTENANCE_PART_REVERSAL_STATUS');
  }
  if (orderId !== undefined) {
    const order = await db.query('SELECT 1 FROM erp_maintenance_order WHERE company_id = $1 AND branch_id = $2 AND id = $3', keys);
    if (!order.rowCount) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  }
  const { rows } = await db.query(`${projection} AND ($3::uuid IS NULL OR request.order_id = $3)
    AND ($4::text IS NULL OR ${effectiveStatus} = $4)
    ORDER BY (review.reversal_id IS NULL) DESC, request.created_at DESC, request.id DESC LIMIT 101`, [...keys, status ?? null]);
  return { reversals: rows.slice(0, 100).map(expose), truncated: rows.length > 100 };
}

export async function exportMaintenancePartReversals(db, actor, { status } = {}) {
  const queue = await listMaintenancePartReversals(db, actor, undefined, { status });
  return { schemaVersion: 1, filters: { status: status ?? null }, ...queue };
}

export async function createMaintenancePartReversal(client, actor, orderId, partId, { quantity, reason, evidenceReference } = {}) {
  const keys = scope(actor, [planner], orderId);
  identifier(orderId);
  identifier(partId);
  if (!Number.isSafeInteger(quantity) || quantity < 1) fail(400, 'Informe uma quantidade inteira positiva.', 'INVALID_MAINTENANCE_PART_REVERSAL');
  const justification = requiredText(reason, 'a justificativa', 400);
  const evidence = requiredText(evidenceReference, 'a referência da conferência física', 160);
  const part = await lockConsumedPart(client, keys, partId);
  const { approved, pending } = await resultByPart(client, partId);
  if (pending) fail(409, 'Já existe uma solicitação pendente para este consumo.', 'MAINTENANCE_PART_REVERSAL_PENDING');
  ensureRemaining(part, approved, quantity);
  const id = randomUUID();
  await client.query(`INSERT INTO erp_maintenance_part_reversal (company_id, branch_id, order_id, part_id, id, quantity, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...keys, partId, id, quantity, evidence, justification, actor.id]);
  return findReversal(client, keys, id);
}

export async function reviewMaintenancePartReversal(client, actor, orderId, reversalId, { decision, reason } = {}) {
  const keys = scope(actor, [controller], orderId);
  identifier(orderId);
  identifier(reversalId);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe aprovação ou rejeição.', 'INVALID_MAINTENANCE_PART_REVERSAL_DECISION');
  const justification = requiredText(reason, 'a justificativa da revisão', 400);
  const { partId } = await findReversal(client, keys, reversalId);
  const part = await lockConsumedPart(client, keys, partId);
  const record = await findReversal(client, keys, reversalId);
  if (actor.id === record.createdBy || actor.id === part.consumedBy) fail(403, 'O estorno exige revisão independente.', 'MAINTENANCE_PART_REVERSAL_SEGREGATION');
  if (record.status !== 'PENDING') fail(409, 'A solicitação já foi revisada.', 'MAINTENANCE_PART_REVERSAL_ALREADY_REVIEWED');
  if (decision === 'approve') {
    const { approved } = await resultByPart(client, partId);
    ensureRemaining(part, approved, record.quantity);
    await moveStock(client, actor, 'maintenance_part_reversal', reversalId, new Map([[part.sku, { onHand: record.quantity, reserved: 0 }]]));
  }
  await client.query(`INSERT INTO erp_maintenance_part_reversal_review (reversal_id, created_by, status, reviewed_by, reason)
    VALUES ($1,$2,$3,$4,$5)`, [reversalId, record.createdBy, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification]);
  return findReversal(client, keys, reversalId);
}
