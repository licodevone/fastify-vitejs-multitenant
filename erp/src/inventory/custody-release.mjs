import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const pageSize = 100;
const records = `SELECT request.id, request.report_id AS "reportId", lot.sku, report.lot_code AS "lotCode",
    lot.branch_id AS "originBranchId", request.quantity::text, request.evidence_reference AS "evidenceReference",
    request.reason, COALESCE(review.status, 'PENDING') AS status, request.created_by AS "createdBy", request.created_at AS "createdAt",
    review.reviewed_by AS "reviewedBy", review.reviewed_at AS "reviewedAt", review.reason AS "reviewReason"
  FROM erp_transferred_lot_release request
  JOIN erp_production_lot_stock lot ON lot.report_id = request.report_id
  JOIN erp_production_report report ON report.id = request.report_id
  LEFT JOIN erp_transferred_lot_release_review review ON review.release_id = request.id
  WHERE request.company_id = $1 AND request.branch_id = $2`;
const custody = `FROM erp_transferred_lot_custody_balance custody
  JOIN erp_transferred_lot_dispatch dispatch USING (transfer_id, sku, lot_code)
  WHERE custody.company_id = $1 AND custody.branch_id = $2 AND dispatch.report_id = $3`;

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à liberação de custódia.', 'CUSTODY_RELEASE_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function identifier(value) {
  if (typeof value !== 'string' || !uuid.test(value)) fail(400, 'Informe um identificador válido.', 'INVALID_CUSTODY_RELEASE_ID');
  return value;
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || value.includes('\0') || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_CUSTODY_RELEASE_INPUT');
  }
  return value.trim();
}

function exactQuantity(value) {
  const normalized = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof normalized !== 'string' || !/^[1-9][0-9]{0,15}$/.test(normalized) || BigInt(normalized) > 9007199254740991n) {
    fail(400, 'Informe uma quantidade inteira e positiva.', 'INVALID_CUSTODY_RELEASE_QUANTITY');
  }
  return normalized;
}

async function getRelease(db, params, id) {
  const { rows: [record] } = await db.query(`${records} AND request.id = $3`, [...params, id]);
  if (!record) fail(404, 'Solicitação não encontrada nesta filial.', 'CUSTODY_RELEASE_NOT_FOUND');
  return record;
}

async function lockEligibleCustody(client, params, reportId, quantity) {
  const { rows: [source] } = await client.query(`SELECT lot.sku, lot.branch_id AS "originBranchId"
    FROM erp_production_lot_stock lot WHERE lot.company_id = $1 AND lot.report_id = $3
      AND EXISTS (SELECT 1 ${custody})`, [...params, reportId]);
  if (!source) fail(404, 'Lote em custódia não encontrado nesta filial.', 'CUSTODY_LOT_NOT_FOUND');
  await client.query(`SELECT branch_id FROM erp_stock_position
    WHERE company_id = $1 AND branch_id IN ($2, $3) AND sku = $4 ORDER BY branch_id FOR UPDATE`,
  [...params, source.originBranchId, source.sku]);
  const { rows: [state] } = await client.query(`SELECT
      EXISTS (SELECT 1 FROM erp_production_lot_expiry WHERE report_id = $3) AS dated,
      EXISTS (SELECT 1 FROM erp_production_lot_active_quality_hold WHERE report_id = $3) AS held,
      COALESCE((SELECT sum(custody.available) ${custody}), 0)::text AS available`, [...params, reportId]);
  if (state.dated || state.held) fail(409, 'Lotes com validade registrada ou bloqueio de qualidade permanecem protegidos.', 'CUSTODY_RELEASE_RESTRICTED');
  if (BigInt(state.available) < BigInt(quantity)) fail(409, 'Quantidade superior ao saldo em custódia.', 'CUSTODY_RELEASE_INSUFFICIENT');
}

export async function listCustodyReleases(db, actor) {
  const { rows } = await db.query(`${records} ORDER BY request.created_at DESC, request.id DESC LIMIT $3`,
    [...scope(actor, ['warehouse', 'controller']), pageSize + 1]);
  return { releases: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createCustodyRelease(client, actor, { reportId, quantity, evidenceReference, reason } = {}) {
  const params = scope(actor, ['warehouse']);
  reportId = identifier(reportId);
  quantity = exactQuantity(quantity);
  const evidence = requiredText(evidenceReference, 'a referência da conferência física', 160);
  const explanation = requiredText(reason, 'a justificativa', 400);
  await lockEligibleCustody(client, params, reportId, quantity);
  const pending = await client.query(`${records} AND request.report_id = $3 AND review.release_id IS NULL LIMIT 1`, [...params, reportId]);
  if (pending.rowCount) fail(409, 'Já existe uma solicitação pendente para este lote.', 'CUSTODY_RELEASE_PENDING');
  const id = randomUUID();
  await client.query(`INSERT INTO erp_transferred_lot_release (id, company_id, branch_id, report_id, quantity, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, ...params, reportId, quantity, evidence, explanation, actor.id]);
  return getRelease(client, params, id);
}

export async function reviewCustodyRelease(client, actor, id, { decision, reason } = {}) {
  const params = scope(actor, ['controller']);
  id = identifier(id);
  if (!['approve', 'reject'].includes(decision)) fail(400, 'Informe uma decisão válida.', 'INVALID_CUSTODY_RELEASE_DECISION');
  const explanation = requiredText(reason, 'a justificativa', 400);
  await client.query('SELECT id FROM erp_transferred_lot_release WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', [...params, id]);
  const request = await getRelease(client, params, id);
  if (request.createdBy === actor.id) fail(403, 'A liberação exige revisão independente.', 'CUSTODY_RELEASE_SEGREGATION');
  if (request.status !== 'PENDING') fail(409, 'A solicitação já foi revisada.', 'CUSTODY_RELEASE_ALREADY_REVIEWED');
  if (decision === 'approve') await lockEligibleCustody(client, params, request.reportId, request.quantity);
  const review = await client.query(`INSERT INTO erp_transferred_lot_release_review (release_id, created_by, status, reviewed_by, reason)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (release_id) DO NOTHING`,
  [id, request.createdBy, decision === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, explanation]);
  if (!review.rowCount) fail(409, 'A solicitação já foi revisada.', 'CUSTODY_RELEASE_ALREADY_REVIEWED');
  if (decision === 'approve') {
    await client.query(`WITH slices AS (
      SELECT custody.receipt_id, custody.sku, custody.lot_code, least(custody.available, $5::bigint - COALESCE(
        sum(custody.available) OVER (ORDER BY custody.receipt_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)) AS quantity
      ${custody} AND custody.available > 0
    ) INSERT INTO erp_transferred_lot_release_allocation (release_id, receipt_id, sku, lot_code, quantity)
      SELECT $4, receipt_id, sku, lot_code, quantity FROM slices WHERE quantity > 0`,
    [...params, request.reportId, id, request.quantity]);
  }
  return getRelease(client, params, id);
}
