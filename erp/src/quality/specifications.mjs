import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const skuFormat = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const uuidFormat = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const readRoles = ['quality_inspector', 'quality_manager', 'quality_operator'];
const fields = `id, sku, revision, status, min_sample_quantity AS "minSampleQuantity", max_defective_quantity AS "maxDefectiveQuantity",
  created_by AS "createdBy", created_at AS "createdAt", creation_reason AS "creationReason",
  activated_by AS "activatedBy", activated_at AS "activatedAt", activation_reason AS "activationReason",
  retired_by AS "retiredBy", retired_at AS "retiredAt", retirement_reason AS "retirementReason"`;

function authorize(actor, roles = readRoles) {
  if (!roles.includes(actor?.role) || !actor?.id || !actor?.companyId || !actor?.branchId) {
    fail(403, 'Perfil sem acesso às especificações de qualidade.', 'QUALITY_SPECIFICATION_ACCESS_DENIED');
  }
}

function validateSku(sku) {
  if (typeof sku !== 'string' || !skuFormat.test(sku)) fail(400, 'Informe um SKU válido.', 'INVALID_QUALITY_SPECIFICATION_SKU');
  return sku;
}

function reasonText(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa com até 400 caracteres.', 'INVALID_QUALITY_SPECIFICATION_REASON');
  }
  return reason.trim();
}

function expose(row) {
  return { ...row, minSampleQuantity: Number(row.minSampleQuantity), maxDefectiveQuantity: Number(row.maxDefectiveQuantity) };
}

function scope(actor, sku) {
  return [actor.companyId, actor.branchId, sku];
}

async function lockSpecificationScope(client, scope) {
  await client.query('SELECT pg_advisory_xact_lock(115180, hashtext($1))', ['quality-specification:' + JSON.stringify(scope)]);
}

export async function listQualitySpecifications(db, actor, { sku } = {}) {
  authorize(actor);
  const { rows } = await db.query(
    `SELECT ${fields} FROM erp_quality_specification
     WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR sku = $3)
     ORDER BY created_at DESC, id DESC LIMIT 101`,
    scope(actor, sku === undefined ? null : validateSku(sku)),
  );
  return { specifications: rows.slice(0, 100).map(expose), truncated: rows.length > 100 };
}

export async function exportQualitySpecifications(db, actor, { sku } = {}) {
  const registry = await listQualitySpecifications(db, actor, { sku });
  return { schemaVersion: 1, filters: { sku: sku ?? null }, ...registry };
}

export async function createQualitySpecification(client, actor, payload) {
  authorize(actor, ['quality_inspector']);
  const { minSampleQuantity, maxDefectiveQuantity } = payload;
  const target = scope(actor, validateSku(payload.sku));
  const reason = reasonText(payload.reason);
  if (Object.keys(payload).some(key => !['sku', 'minSampleQuantity', 'maxDefectiveQuantity', 'reason'].includes(key)) ||
      !Number.isSafeInteger(minSampleQuantity) || minSampleQuantity < 1 ||
      !Number.isSafeInteger(maxDefectiveQuantity) || maxDefectiveQuantity < 0 || maxDefectiveQuantity >= minSampleQuantity) {
    fail(400, 'Informe critérios inteiros com tolerância menor que a amostra mínima.', 'INVALID_QUALITY_SPECIFICATION_CRITERIA');
  }
  await lockSpecificationScope(client, target);
  const { rowCount } = await client.query(
    'SELECT 1 FROM erp_product WHERE company_id = $1 AND sku = $2 AND active FOR SHARE', [actor.companyId, payload.sku],
  );
  if (!rowCount) fail(404, 'Produto ativo não encontrado na empresa.', 'QUALITY_SPECIFICATION_PRODUCT_NOT_FOUND');
  const { rows: [row] } = await client.query(
    `INSERT INTO erp_quality_specification
        (company_id, branch_id, sku, id, revision, min_sample_quantity, max_defective_quantity, created_by, creation_reason)
     SELECT $1, $2, $3, $4, coalesce(max(revision), 0) + 1, $5, $6, $7, $8 FROM erp_quality_specification
     WHERE company_id = $1 AND branch_id = $2 AND sku = $3 RETURNING ${fields}`,
    [...target, randomUUID(), minSampleQuantity, maxDefectiveQuantity, actor.id, reason],
  );
  return expose(row);
}

export async function actOnQualitySpecification(client, actor, id, action, payload) {
  authorize(actor, ['quality_manager']);
  if (!['activate', 'retire'].includes(action)) fail(404, 'Ação de especificação não encontrada.', 'INVALID_QUALITY_SPECIFICATION_ACTION');
  if (typeof id !== 'string' || !uuidFormat.test(id)) fail(400, 'Identificador de especificação inválido.', 'INVALID_QUALITY_SPECIFICATION_ID');
  const reason = reasonText(payload.reason);
  const { rows: [identity] } = await client.query('SELECT sku FROM erp_quality_specification WHERE company_id = $1 AND branch_id = $2 AND id = $3',
    [actor.companyId, actor.branchId, id]);
  if (!identity) fail(404, 'Especificação não encontrada nesta filial.', 'QUALITY_SPECIFICATION_NOT_FOUND');
  const target = scope(actor, identity.sku);
  await lockSpecificationScope(client, target);
  const { rows: [current] } = await client.query(`SELECT ${fields} FROM erp_quality_specification WHERE id = $1`, [id]);
  if (current.status !== (action === 'activate' ? 'DRAFT' : 'ACTIVE')) {
    fail(409, 'Situação incompatível com a decisão sobre esta revisão.', 'QUALITY_SPECIFICATION_STATE_CONFLICT');
  }
  if (action === 'activate') {
    if (current.createdBy === actor.id) fail(403, 'A ativação requer um revisor independente.', 'QUALITY_SPECIFICATION_INDEPENDENCE_REQUIRED');
    const { rowCount } = await client.query(
      `SELECT 1 FROM erp_quality_specification WHERE company_id = $1 AND branch_id = $2 AND sku = $3
       AND revision > $4 AND status <> 'DRAFT' LIMIT 1`, [...target, current.revision],
    );
    if (rowCount) fail(409, 'Uma revisão mais recente já esteve vigente.', 'QUALITY_SPECIFICATION_SUPERSEDED');
    await client.query(
      `UPDATE erp_quality_specification
       SET status = 'RETIRED', retired_by = $4, retired_at = clock_timestamp(), retirement_reason = $5
       WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND status = 'ACTIVE'`,
      [...target, actor.id, `Substituída pela revisão ${current.revision}.`],
    );
  }
  const changes = action === 'activate'
    ? "status = 'ACTIVE', activated_by = $2, activated_at = clock_timestamp(), activation_reason = $3"
    : "status = 'RETIRED', retired_by = $2, retired_at = clock_timestamp(), retirement_reason = $3";
  const { rows: [saved] } = await client.query(
    `UPDATE erp_quality_specification SET ${changes} WHERE id = $1 RETURNING ${fields}`, [id, actor.id, reason],
  );
  return expose(saved);
}

export async function lockActiveQualitySpecification(client, actor, sku, id) {
  if (id !== undefined && (typeof id !== 'string' || !uuidFormat.test(id))) {
    fail(400, 'Identificador de especificação inválido.', 'INVALID_QUALITY_SPECIFICATION_ID');
  }
  const target = scope(actor, sku);
  await lockSpecificationScope(client, target);
  const { rows: [row] } = await client.query(
    `SELECT ${fields} FROM erp_quality_specification
     WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND status = 'ACTIVE'`, target,
  );
  if (id !== undefined && id.toLowerCase() !== row?.id) {
    fail(409, 'A especificação mudou ou não está vigente para o SKU. Atualize a ordem.', 'QUALITY_SPECIFICATION_NOT_ACTIVE');
  }
  return row ? expose(row) : null;
}
