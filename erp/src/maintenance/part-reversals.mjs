import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { moveStock } from '../platform/stock.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const controller = 'controller';
const planner = 'maintenance_planner';
const readers = [planner, 'maintenance_technician', controller];
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const pageSize = 100;
const effectiveStatus = "COALESCE(review.status, 'PENDING')";
const projection = (historical = false) => `SELECT request.id, request.order_id AS "orderId", request.part_id AS "partId", part.sku,
  request.quantity::text, request.evidence_reference AS "evidenceReference", request.reason,
  ${effectiveStatus} AS status, request.created_by AS "createdBy", request.created_at AS "createdAt",
  review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"
  FROM erp_maintenance_part_reversal request JOIN erp_maintenance_part part ON part.id = request.part_id
  ${historical ? 'CROSS JOIN boundary' : ''}
  LEFT JOIN erp_maintenance_part_reversal_review review ON review.reversal_id = request.id
    ${historical ? 'AND (cutoff IS NULL OR review.reviewed_at < cutoff)' : ''}
  WHERE request.company_id = $1 AND request.branch_id = $2
    ${historical ? 'AND (cutoff IS NULL OR request.created_at < cutoff)' : ''}`;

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
  const { rows: [record] } = await db.query(`${projection()} AND request.order_id = $3 AND request.id = $4`, [...keys, id]);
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

async function readMaintenancePartReversals(db, actor, orderId, { status, orderId: orderFilter, sku, limit, cursor, asOf } = {}) {
  const keys = scope(actor, orderId === undefined ? [controller] : readers, orderId);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_MAINTENANCE_PART_REVERSAL_CUTOFF');
  }
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para o estorno de peças.', 'INVALID_MAINTENANCE_PART_REVERSAL_STATUS');
  }
  if (orderFilter !== undefined && (typeof orderFilter !== 'string' || !uuid.test(orderFilter) || orderFilter.length !== 36)) {
    fail(400, 'Informe o UUID completo da ordem de manutenção.', 'INVALID_MAINTENANCE_PART_REVERSAL_ORDER');
  }
  const product = sku === undefined ? undefined : requiredText(sku, 'o SKU completo', 120);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 estornos por página.', 'INVALID_MAINTENANCE_PART_REVERSAL_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 38
      || !/^[01]\./.test(cursor) || !uuid.test(cursor.slice(2)))) {
    fail(400, 'Informe um cursor válido para os estornos de peças.', 'INVALID_MAINTENANCE_PART_REVERSAL_CURSOR');
  }
  if (orderId !== undefined) {
    const order = await db.query('SELECT 1 FROM erp_maintenance_order WHERE company_id = $1 AND branch_id = $2 AND id = $3', keys);
    if (!order.rowCount) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  }
  const extended = [orderFilter, product, limit, cursor, asOf].some(value => value !== undefined);
  const { rows } = await db.query(`WITH boundary AS (
      SELECT (($11::date + 1)::timestamp AT TIME ZONE 'UTC') AS cutoff
    ), scoped AS NOT MATERIALIZED (
      ${projection(true)} AND ($3::uuid IS NULL OR request.order_id = $3)
        AND ($5::uuid IS NULL OR request.order_id = $5) AND ($6::text IS NULL OR part.sku = $6)
    ), anchor AS (
      SELECT $9::boolean AS pending, "createdAt", id FROM scoped WHERE id = $8::uuid
    ), filtered AS NOT MATERIALIZED (
      SELECT *, status = 'PENDING' AS pending FROM scoped WHERE $4::text IS NULL OR status = $4
    ), page AS (
      SELECT * FROM filtered WHERE $8::uuid IS NULL OR (id <> $8 AND (pending, "createdAt", id) < (SELECT * FROM anchor))
      ORDER BY pending DESC, "createdAt" DESC, id DESC LIMIT $7
    ) SELECT page.*, meta.total, meta."cursorFound" FROM (
      SELECT CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
        $8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor) AS "cursorFound"
    ) meta LEFT JOIN page ON true ORDER BY page.pending DESC, page."createdAt" DESC, page.id DESC`,
  [...keys, status ?? null, orderFilter ?? null, product ?? null, size + 1, cursor?.slice(2) ?? null, cursor?.startsWith('1.') ?? false,
    extended, asOf ?? null]);
  if (!rows[0].cursorFound) {
    fail(400, 'Use um cursor de estorno do recorte desta filial.', 'INVALID_MAINTENANCE_PART_REVERSAL_CURSOR');
  }
  const reversals = rows[0].id ? rows.slice(0, size).map(({ pending, total, cursorFound, ...row }) => expose(row)) : [];
  const truncated = rows.length > size;
  // Preserve the anchor's priority if it is reviewed between page requests.
  const nextCursor = truncated ? `${Number(rows[size - 1].pending)}.${rows[size - 1].id}` : null;
  const filters = { status: status ?? null, ...Object.fromEntries(Object.entries({ orderId: orderFilter?.toLowerCase(), sku: product, asOf,
    limit: limit === undefined ? undefined : size, cursor: cursor?.toLowerCase() }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { reversals, truncated, ...(extended ? { total: rows[0].total, nextCursor } : {}) } };
}

export async function listMaintenancePartReversals(db, actor, orderId, selection) {
  return (await readMaintenancePartReversals(db, actor, orderId, selection)).report;
}

export async function exportMaintenancePartReversals(db, actor, selection) {
  const { filters, report } = await readMaintenancePartReversals(db, actor, undefined, selection);
  return { schemaVersion: 1, filters, ...report };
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
