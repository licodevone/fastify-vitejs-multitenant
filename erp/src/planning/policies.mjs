import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const policyFields = `sku, version, to_char(effective_from, 'YYYY-MM-DD') AS "effectiveFrom",
  safety_stock AS "safetyStock", lead_time_days AS "leadTimeDays", active, reason,
  actor_id AS "actorId", recorded_at AS "recordedAt"`;

function authorize(actor, manage = false) {
  const roles = manage ? ['manufacturing_manager'] : ['manufacturing_planner', 'manufacturing_manager'];
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso às políticas de planejamento.', 'MATERIAL_POLICY_ACCESS_DENIED');
}

function readSku(sku) {
  if (typeof sku !== 'string' || !skuPattern.test(sku.trim())) {
    fail(400, 'Informe um SKU válido do cadastro de produtos.', 'INVALID_MATERIAL_POLICY_SKU');
  }
  return sku.trim();
}

function expose(row) {
  return { ...row, safetyStock: Number(row.safetyStock), leadTimeDays: Number(row.leadTimeDays) };
}

export async function listMaterialPolicies(db, actor, { sku } = {}) {
  authorize(actor);
  const scope = [actor.companyId, actor.branchId];
  const limit = 100;
  const { rows } = sku === undefined
    ? await db.query(
      `SELECT DISTINCT ON (sku) ${policyFields} FROM erp_material_policy
       WHERE company_id = $1 AND branch_id = $2 ORDER BY sku, version DESC LIMIT $3`,
      [...scope, limit + 1],
    )
    : await db.query(
      `SELECT ${policyFields} FROM erp_material_policy
       WHERE company_id = $1 AND branch_id = $2 AND sku = $3 ORDER BY version DESC LIMIT $4`,
      [...scope, readSku(sku), limit + 1],
    );
  return { policies: rows.slice(0, limit).map(expose), truncated: rows.length > limit };
}

export async function saveMaterialPolicy(client, actor, payload) {
  authorize(actor, true);
  const { version, effectiveFrom, safetyStock, leadTimeDays, reason, active = true } = payload;
  const sku = readSku(payload.sku);
  if (Object.keys(payload).some(key => !['sku', 'version', 'effectiveFrom', 'safetyStock', 'leadTimeDays', 'reason', 'active'].includes(key))
      || !Number.isInteger(version) || version < 0 || version >= 2_147_483_647
      || !isBusinessDate(effectiveFrom) || typeof active !== 'boolean'
      || ![safetyStock, leadTimeDays].every(value => Number.isSafeInteger(value) && value >= 0)
      || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe versão, vigência, quantidades inteiras e justificativa para a política.', 'INVALID_MATERIAL_POLICY');
  }

  const scope = [actor.companyId, actor.branchId, sku];
  // The product row serializes the first policy write and prevents a concurrent product deactivation.
  const { rows: [product] } = await client.query(
    'SELECT active FROM erp_product WHERE company_id = $1 AND sku = $2 FOR UPDATE', [actor.companyId, sku],
  );
  if (!product || (active && !product.active)) fail(409, 'O SKU precisa de um produto cadastrado e ativo.', 'MATERIAL_POLICY_PRODUCT_UNAVAILABLE');
  const { rows: [head] } = await client.query(
    'SELECT version FROM erp_material_policy WHERE company_id = $1 AND branch_id = $2 AND sku = $3 ORDER BY version DESC LIMIT 1', scope,
  );
  if ((head?.version ?? 0) !== version) fail(409, 'A versão da política mudou. Recarregue a política antes de atualizar.', 'MATERIAL_POLICY_VERSION_CONFLICT');
  const { rows: [policy] } = await client.query(
    `INSERT INTO erp_material_policy
       (company_id, branch_id, sku, version, effective_from, safety_stock, lead_time_days, active, reason, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${policyFields}`,
    [...scope, version + 1, effectiveFrom, safetyStock, leadTimeDays, active, reason.trim(), actor.id],
  );
  return expose(policy);
}

export async function resolveMaterialPolicies(db, actor, { asOf, skus, policies = [] }) {
  authorize(actor);
  if (!isBusinessDate(asOf)) fail(400, 'Informe a data-base no formato AAAA-MM-DD.', 'INVALID_MATERIAL_PLAN');
  // Preserve invalid rows and duplicate overrides so the planning engine still diagnoses them.
  if (!Array.isArray(policies)) return { policies, policyVersions: [] };
  const overrides = new Set(policies.map(row => typeof row?.sku === 'string' ? row.sku.trim() : null));
  const requested = skus.filter(sku => !overrides.has(sku));
  if (!requested.length) return { policies, policyVersions: [] };

  const { rows } = await db.query(
    `SELECT DISTINCT ON (sku) ${policyFields} FROM erp_material_policy
     WHERE company_id = $1 AND branch_id = $2 AND sku = ANY($3::text[]) AND effective_from <= $4
     ORDER BY sku, effective_from DESC, version DESC`,
    [actor.companyId, actor.branchId, requested, asOf],
  );
  const policyVersions = rows.map(expose);
  const saved = policyVersions.filter(row => row.active).map(({ sku, safetyStock, leadTimeDays }) => ({ sku, safetyStock, leadTimeDays }));
  return { policies: [...policies, ...saved], policyVersions };
}
