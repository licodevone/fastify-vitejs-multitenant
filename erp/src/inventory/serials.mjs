import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const readers = ['warehouse', 'controller'];
const pageSize = 100;
const codePattern = /^[A-Z0-9][A-Z0-9._/-]*$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const serialsQuery = `SELECT item.id, item.sku, item.serial, item.evidence_reference AS "evidenceReference", item.reason,
    item.created_by AS "createdBy", item.created_at AS "createdAt",
    CASE WHEN decision.serial_id IS NULL THEN 'REGISTERED' ELSE 'RETIRED' END AS status,
    decision.retired_by AS "retiredBy", decision.retired_at AS "retiredAt",
    decision.evidence_reference AS "retirementReference", decision.reason AS "retirementReason"
  FROM erp_stock_serial item LEFT JOIN erp_stock_serial_retirement decision
    ON decision.company_id = item.company_id AND decision.branch_id = item.branch_id AND decision.serial_id = item.id
  WHERE item.company_id = $1 AND item.branch_id = $2`;

function scope(actor, roles = readers) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso aos registros de números de série.', 'STOCK_SERIAL_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_STOCK_SERIAL_INPUT');
  }
  return value.trim();
}

function code(value, label, max) {
  const normalized = requiredText(value, label, max).toUpperCase();
  if (normalized.length > max || !codePattern.test(normalized)) {
    fail(400, `Informe um código válido para ${label}.`, 'INVALID_STOCK_SERIAL_CODE');
  }
  return normalized;
}

async function getSerial(db, params, id) {
  const { rows: [record] } = await db.query(`${serialsQuery} AND item.id = $3`, [...params, id]);
  if (!record) fail(404, 'Número de série não encontrado nesta filial.', 'STOCK_SERIAL_NOT_FOUND');
  return record;
}

export async function listStockSerials(db, actor, { sku, serial } = {}) {
  const params = scope(actor);
  const skuFilter = sku === undefined ? null : code(sku, 'o SKU', 80);
  const serialFilter = serial === undefined ? null : code(serial, 'o número de série', 120);
  const { rows } = await db.query(`${serialsQuery} AND ($3::text IS NULL OR item.sku = $3)
    AND ($4::text IS NULL OR item.serial = $4) ORDER BY item.created_at DESC, item.id DESC LIMIT $5`,
  [...params, skuFilter, serialFilter, pageSize + 1]);
  return { serials: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function registerStockSerial(client, actor, { sku, serial, evidenceReference, reason } = {}) {
  const params = scope(actor, ['warehouse']);
  const product = code(sku, 'o SKU', 80);
  const identifier = code(serial, 'o número de série', 120);
  const reference = requiredText(evidenceReference, 'a referência da conferência física', 160);
  const explanation = requiredText(reason, 'a justificativa', 400);
  const { rowCount: active } = await client.query(`SELECT sku FROM erp_product WHERE company_id = $1 AND sku = $2 AND active FOR SHARE`,
    [actor.companyId, product]);
  if (!active) fail(404, 'SKU ativo não encontrado nesta empresa.', 'STOCK_SERIAL_PRODUCT_NOT_FOUND');
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_stock_serial (id, company_id, branch_id, sku, serial, evidence_reference, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (company_id, sku, serial) DO NOTHING`,
  [id, ...params, product, identifier, reference, explanation, actor.id]);
  if (!rowCount) fail(409, 'O número de série já foi registrado para este produto na empresa.', 'STOCK_SERIAL_DUPLICATE');
  return getSerial(client, params, id);
}

export async function retireStockSerial(client, actor, id, { evidenceReference, reason } = {}) {
  const params = scope(actor, ['controller']);
  if (typeof id !== 'string' || !uuidPattern.test(id)) fail(400, 'Informe um registro de série válido.', 'INVALID_STOCK_SERIAL_ID');
  const reference = requiredText(evidenceReference, 'a referência do encerramento', 160);
  const explanation = requiredText(reason, 'a justificativa', 400);
  const record = await getSerial(client, params, id);
  if (record.createdBy === actor.id) fail(403, 'O encerramento exige uma identidade independente.', 'STOCK_SERIAL_SEGREGATION_REQUIRED');
  const { rowCount } = await client.query(`INSERT INTO erp_stock_serial_retirement
    (company_id, branch_id, serial_id, created_by, evidence_reference, reason, retired_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [...params, id, record.createdBy, reference, explanation, actor.id]);
  if (!rowCount) fail(409, 'O registro de série já foi encerrado.', 'STOCK_SERIAL_ALREADY_RETIRED');
  return getSerial(client, params, id);
}
