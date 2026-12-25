import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { getMaintenancePartCostEvidence } from './part-cost-evidence.mjs';

const readers = ['maintenance_planner', 'maintenance_technician', 'controller'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const pageSize = 100;
const queueStatuses = new Set(['PENDING', 'APPROVED', 'REJECTED', 'ALL']);
const columns = `id, order_id AS "orderId", sku, currency, net_quantity::text AS "netQuantity",
  unit_cost_minor::text AS "unitCostMinor", cost_minor::text AS "costMinor",
  evidence_reference AS "evidenceReference", reason, status, created_by AS "createdBy", created_at AS "createdAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const scoped = 'company_id = $1 AND branch_id = $2 AND order_id = $3';

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem permissão para consultar ou registrar a base de custo.', 'MAINTENANCE_PART_BASIS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function orderScope(actor, orderId, roles) {
  const keys = scope(actor, roles);
  if (typeof orderId !== 'string' || !uuid.test(orderId)) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return [...keys, orderId];
}

function requiredText(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${limit} caracteres.`, 'MAINTENANCE_PART_BASIS_INVALID_INPUT');
  }
  return value.trim();
}

async function orderStatus(db, keys, lock = false) {
  const { rows: [order] } = await db.query(`SELECT status FROM erp_maintenance_order
    WHERE company_id = $1 AND branch_id = $2 AND id = $3${lock ? ' FOR NO KEY UPDATE' : ''}`, keys);
  if (!order) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  return order.status;
}

async function lockCompletedOrder(client, keys) {
  if (await orderStatus(client, keys, true) !== 'COMPLETED') {
    fail(409, 'Conclua a ordem de manutenção antes de apurar o custo.', 'MAINTENANCE_PART_BASIS_ORDER_NOT_COMPLETED');
  }
  // Reversals lock the consumed part before recording an approved return.
  await client.query(`SELECT id FROM erp_maintenance_part WHERE ${scoped} AND status = 'CONSUMED' ORDER BY id FOR UPDATE`, keys);
}

function basisStatus(row, entry) {
  if (row?.status === 'DIVERGENT') return 'DIVERGENT';
  return row?.netQuantity === entry.netQuantity ? 'CURRENT' : 'STALE';
}

export async function listMaintenancePartCostBasis(db, actor, orderId) {
  const keys = orderScope(actor, orderId, readers);
  const status = await orderStatus(db, keys);
  const { rows: evidence } = await getMaintenancePartCostEvidence(db, actor, orderId);
  const { rows } = await db.query(`SELECT ${columns} FROM erp_maintenance_part_cost_basis
    WHERE ${scoped} ORDER BY created_at DESC, id DESC LIMIT $4`, [...keys, pageSize + 1]);
  const { rows: active } = await db.query(`SELECT sku, net_quantity::text AS "netQuantity", status
    FROM erp_maintenance_part_cost_basis WHERE ${scoped} AND status IN ('PENDING', 'APPROVED')`, keys);
  const bySku = new Map(evidence.map(row => [row.sku, row]));
  const blocked = new Set(active.map(row => row.status === 'PENDING' ? row.sku : `${row.sku}:${row.netQuantity}`));
  const eligibleRows = status === 'COMPLETED' ? evidence.filter(row => row.status === 'NO_COST_BASIS'
    && !blocked.has(row.sku) && !blocked.has(`${row.sku}:${row.netQuantity}`)).map(({ sku, netQuantity }) => ({ sku, netQuantity })) : [];
  return { entries: rows.slice(0, pageSize).map(entry => ({ ...entry, basisStatus: basisStatus(bySku.get(entry.sku), entry) })),
    truncated: rows.length > pageSize, eligibleRows };
}

export async function listMaintenancePartCostBasisQueue(db, actor, { status = 'PENDING' } = {}) {
  const keys = scope(actor, ['controller']);
  if (!queueStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a fila de bases de custo.', 'MAINTENANCE_PART_BASIS_INVALID_STATUS');
  }
  const { rows } = await db.query(`SELECT ${columns} FROM erp_maintenance_part_cost_basis
    WHERE company_id = $1 AND branch_id = $2 AND ($3 = 'ALL' OR status = $3)
    ORDER BY created_at, id LIMIT $4`, [...keys, status, pageSize + 1]);
  return { entries: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function exportMaintenancePartCostBasisQueue(db, actor, { status = 'PENDING' } = {}) {
  const report = await listMaintenancePartCostBasisQueue(db, actor, { status });
  return { schemaVersion: 1, filters: { status }, ...report };
}

export async function createMaintenancePartCostBasis(client, actor, orderId, input = {}) {
  const keys = orderScope(actor, orderId, ['maintenance_planner']);
  const sku = requiredText(input.sku, 'o SKU', 120);
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  const amount = Number.isSafeInteger(input.unitCostMinor) ? String(input.unitCostMinor) : input.unitCostMinor;
  if (!/^[A-Z]{3}$/.test(currency) || typeof amount !== 'string' || !/^(0|[1-9]\d{0,25})$/.test(amount)) {
    fail(400, 'Informe a moeda e o custo unitário em unidades monetárias mínimas.', 'MAINTENANCE_PART_BASIS_INVALID_AMOUNT');
  }
  const evidenceReference = requiredText(input.evidenceReference, 'a referência da evidência', 160);
  const reason = requiredText(input.reason, 'a justificativa', 400);
  await lockCompletedOrder(client, keys);
  const { rows } = await getMaintenancePartCostEvidence(client, actor, orderId);
  const row = rows.find(item => item.sku === sku);
  if (row?.status !== 'NO_COST_BASIS') fail(409, 'Selecione um SKU com consumo líquido positivo e conciliado.', 'MAINTENANCE_PART_BASIS_INELIGIBLE');
  const approved = await client.query(`SELECT 1 FROM erp_maintenance_part_cost_basis
    WHERE ${scoped} AND sku = $4 AND net_quantity = $5 AND status = 'APPROVED'`, [...keys, sku, row.netQuantity]);
  if (approved.rowCount) fail(409, 'O consumo líquido já tem uma base de custo aprovada.', 'MAINTENANCE_PART_BASIS_CONFLICT');
  const { rows: [entry] } = await client.query(`INSERT INTO erp_maintenance_part_cost_basis
    (id, company_id, branch_id, order_id, sku, currency, net_quantity, unit_cost_minor, evidence_reference, reason, created_by)
    VALUES ($4,$1,$2,$3,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), sku, currency, row.netQuantity, amount, evidenceReference, reason, actor.id]);
  if (!entry) fail(409, 'O SKU já tem uma base de custo pendente.', 'MAINTENANCE_PART_BASIS_CONFLICT');
  return entry;
}

export async function reviewMaintenancePartCostBasis(client, actor, orderId, entryId, { decision, reason } = {}) {
  const keys = orderScope(actor, orderId, ['controller']);
  if (typeof entryId !== 'string' || !uuid.test(entryId)) fail(404, 'Base de custo não encontrada.', 'MAINTENANCE_PART_BASIS_NOT_FOUND');
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe uma decisão válida.', 'MAINTENANCE_PART_BASIS_INVALID_DECISION');
  const note = requiredText(reason, 'a justificativa', 400);
  await lockCompletedOrder(client, keys);
  const { rows: [current] } = await client.query(`SELECT ${columns} FROM erp_maintenance_part_cost_basis
    WHERE ${scoped} AND id = $4 FOR UPDATE`, [...keys, entryId]);
  if (!current) fail(404, 'Base de custo não encontrada.', 'MAINTENANCE_PART_BASIS_NOT_FOUND');
  if (current.createdBy === actor.id) fail(403, 'A base de custo exige revisão independente.', 'MAINTENANCE_PART_BASIS_SEGREGATION');
  if (current.status !== 'PENDING') fail(409, 'A base de custo já recebeu uma decisão.', 'MAINTENANCE_PART_BASIS_ALREADY_REVIEWED');
  if (decision === 'approve') {
    const { rows } = await getMaintenancePartCostEvidence(client, actor, orderId);
    if (basisStatus(rows.find(row => row.sku === current.sku), current) !== 'CURRENT') {
      fail(409, 'O consumo líquido mudou ou diverge do estoque. Rejeite a proposta e registre outra após conferência.', 'MAINTENANCE_PART_BASIS_STALE');
    }
  }
  const { rows: [entry] } = await client.query(`UPDATE erp_maintenance_part_cost_basis SET status = $5, reviewed_by = $6,
    reviewed_at = greatest(clock_timestamp(), created_at), review_reason = $7 WHERE ${scoped} AND id = $4 RETURNING ${columns}`,
  [...keys, entryId, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, note]);
  return entry;
}
