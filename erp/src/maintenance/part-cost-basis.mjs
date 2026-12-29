import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { getMaintenancePartCostEvidence } from './part-cost-evidence.mjs';

const readers = ['maintenance_planner', 'maintenance_technician', 'controller'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const pageSize = 100;
const queueStatuses = new Set(['PENDING', 'APPROVED', 'REJECTED', 'ALL']);
const basisColumns = `id, order_id AS "orderId", sku, currency, net_quantity::text AS "netQuantity",
  unit_cost_minor::text AS "unitCostMinor", cost_minor::text AS "costMinor",
  evidence_reference AS "evidenceReference", reason, created_by AS "createdBy", created_at AS "createdAt"`;
const columns = `${basisColumns}, status,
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

async function readMaintenancePartCostBasisQueue(db, actor, { status = 'PENDING', orderId, sku, currency, cursor, limit, asOf } = {}) {
  const keys = scope(actor, ['controller']);
  if (!queueStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para a fila de bases de custo.', 'MAINTENANCE_PART_BASIS_INVALID_STATUS');
  }
  if (orderId !== undefined && (typeof orderId !== 'string' || orderId.length !== 36 || !uuid.test(orderId))) {
    fail(400, 'Informe o UUID completo da ordem de manutenção.', 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_ORDER');
  }
  const product = sku === undefined ? undefined : requiredText(sku, 'o SKU completo', 120);
  const currencyCode = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (currency !== undefined && !/^[A-Z]{3}$/.test(currencyCode)) {
    fail(400, 'Informe um código de moeda válido.', 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_CURRENCY');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido para a fila de bases de custo.', 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_CURSOR');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 bases de custo.', 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_LIMIT');
  }
  const historical = asOf !== undefined;
  if (historical && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_CUTOFF');
  }
  const cutoff = "(($9::date + 1)::timestamp AT TIME ZONE 'UTC')";
  const visibleStatus = historical ? `CASE WHEN reviewed_at >= ${cutoff} THEN 'PENDING' ELSE status END` : 'status';
  const visibleColumns = historical ? `${basisColumns}, ${visibleStatus} AS status,
    CASE WHEN reviewed_at < ${cutoff} THEN reviewed_by END AS "reviewedBy",
    CASE WHEN reviewed_at < ${cutoff} THEN reviewed_at END AS "reviewedAt",
    CASE WHEN reviewed_at < ${cutoff} THEN review_reason END AS "reviewReason"` : columns;
  const { rows } = await db.query(`WITH anchor AS (
      SELECT created_at, id FROM erp_maintenance_part_cost_basis WHERE company_id = $1 AND branch_id = $2 AND id = $8
        ${historical ? `AND created_at < ${cutoff}` : ''}
    ), page AS (
      SELECT ${visibleColumns} FROM erp_maintenance_part_cost_basis WHERE company_id = $1 AND branch_id = $2
        ${historical ? `AND created_at < ${cutoff}` : ''}
        AND ($3 = 'ALL' OR (${visibleStatus}) = $3) AND ($5::uuid IS NULL OR order_id = $5)
        AND ($6::text IS NULL OR sku = $6) AND ($7::text IS NULL OR currency = $7)
        AND ($8::uuid IS NULL OR (created_at, id) > (SELECT created_at, id FROM anchor))
      ORDER BY created_at, id LIMIT $4
    )
    SELECT page.*, validation."cursorFound" FROM (
      SELECT $8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor) AS "cursorFound"
    ) validation LEFT JOIN page ON true ORDER BY page."createdAt", page.id`,
  [...keys, status, size + 1, orderId ?? null, product ?? null, currencyCode || null, cursor ?? null, ...(historical ? [asOf] : [])]);
  if (!rows[0].cursorFound) {
    fail(400, 'Use um cursor de base de custo da filial.', 'MAINTENANCE_PART_BASIS_QUEUE_INVALID_CURSOR');
  }
  const entries = rows[0].id ? rows.slice(0, size).map(({ cursorFound, ...entry }) => entry) : [];
  const truncated = rows.length > size;
  const filters = { status, ...Object.fromEntries(Object.entries({
    orderId: orderId?.toLowerCase(), sku: product, currency: currencyCode || undefined,
    cursor: cursor?.toLowerCase(), limit: limit === undefined ? undefined : size, asOf,
  }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { entries, truncated, ...(truncated ? { nextCursor: entries.at(-1).id } : {}),
    ...(historical ? { asOf } : {}) } };
}

export async function listMaintenancePartCostBasisQueue(db, actor, selection) {
  return (await readMaintenancePartCostBasisQueue(db, actor, selection)).report;
}

export async function exportMaintenancePartCostBasisQueue(db, actor, selection) {
  const { report, filters } = await readMaintenancePartCostBasisQueue(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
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
