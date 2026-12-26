import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const skuPattern = /^[A-Z0-9][A-Z0-9._/-]{0,79}$/;
const effectiveOrder = 'effective_from DESC, version DESC';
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

function readLimit(value) {
  if (value === undefined) return 100;
  if ((typeof value !== 'number' && (typeof value !== 'string' || !/^[1-9][0-9]{0,2}$/.test(value)))
      || !Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 100) {
    fail(400, 'Informe um limite entre 1 e 100.', 'INVALID_MATERIAL_POLICY_LIMIT');
  }
  return Number(value);
}

function readCursor(value, filter, window) {
  if (value === undefined) return null;
  if (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,320}$/.test(value)) {
    try {
      const bytes = Buffer.from(value, 'base64url');
      const [kind, query, after, ...dates] = JSON.parse(bytes.toString('utf8'));
      const validPosition = kind === 'sku'
        ? Number.isInteger(after) && after >= 1 && after <= 2_147_483_647
        : typeof after === 'string' && skuPattern.test(after) && after.startsWith(query);
      if (bytes.toString('base64url') === value && kind === filter[0] && query === filter[1] && validPosition
        && dates.length === window.length && dates.every((date, index) => date === window[index])) return after;
    } catch {
      // Invalid metadata falls through to the normal query validation error.
    }
  }
  fail(400, 'Informe um cursor válido para o filtro selecionado.', 'INVALID_MATERIAL_POLICY_CURSOR');
}

async function readMaterialPolicyPage(db, actor, { sku, prefix, cursor, limit, effectiveFrom, effectiveTo } = {}) {
  authorize(actor);
  if (sku !== undefined && prefix !== undefined) {
    fail(400, 'Use o SKU exato ou o prefixo.', 'INVALID_MATERIAL_POLICY_FILTER');
  }
  if ((effectiveFrom !== undefined && !isBusinessDate(effectiveFrom))
    || (effectiveTo !== undefined && !isBusinessDate(effectiveTo))
    || (effectiveFrom && effectiveTo && effectiveFrom > effectiveTo)) {
    fail(400, 'Informe datas de vigência válidas em ordem cronológica.', 'INVALID_MATERIAL_POLICY_DATES');
  }
  const filter = sku === undefined ? ['prefix', prefix === undefined ? '' : readSku(prefix)] : ['sku', readSku(sku)];
  const size = readLimit(limit);
  const window = effectiveFrom || effectiveTo ? [effectiveFrom ?? null, effectiveTo ?? null] : [];
  const after = readCursor(cursor, filter, window);
  const values = [actor.companyId, actor.branchId, filter[1], after, size + 1, effectiveFrom ?? null, effectiveTo ?? null];
  const withinWindow = 'AND ($6::date IS NULL OR effective_from >= $6) AND ($7::date IS NULL OR effective_from <= $7)';
  const { rows } = sku === undefined
    ? await db.query(
      `SELECT DISTINCT ON (sku) ${policyFields} FROM erp_material_policy
       WHERE company_id = $1 AND branch_id = $2 AND starts_with(sku, $3)
         AND ($4::text IS NULL OR sku > $4)
         ${withinWindow}
       ORDER BY sku, version DESC LIMIT $5`,
      values,
    )
    : await db.query(
      `SELECT ${policyFields} FROM erp_material_policy
       WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND ($4::integer IS NULL OR version < $4)
       ${withinWindow}
       ORDER BY version DESC LIMIT $5`,
      values,
    );
  const policies = rows.slice(0, size).map(expose);
  const truncated = rows.length > size;
  const last = policies.at(-1);
  const nextCursor = truncated ? Buffer.from(JSON.stringify([...filter, sku === undefined ? last.sku : last.version, ...window])).toString('base64url') : null;
  return {
    filters: {
      sku: sku === undefined ? null : filter[1],
      prefix: prefix === undefined ? null : filter[1],
      cursor: cursor ?? null,
      limit: size,
      ...(effectiveFrom !== undefined ? { effectiveFrom } : {}),
      ...(effectiveTo !== undefined ? { effectiveTo } : {}),
    },
    page: { policies, truncated, nextCursor },
  };
}

export async function listMaterialPolicies(db, actor, filters) {
  const { page } = await readMaterialPolicyPage(db, actor, filters);
  return page;
}

export async function exportMaterialPolicies(db, actor, query) {
  const { filters, page } = await readMaterialPolicyPage(db, actor, query);
  return { schemaVersion: 1, filters, ...page };
}

export async function exportMaterialPolicyRevision(db, actor, { sku, version } = {}) {
  authorize(actor);
  const product = readSku(sku);
  const revision = typeof version === 'string' && /^[1-9][0-9]{0,9}$/.test(version) && version === String(Number(version))
    ? Number(version) : version;
  if (!Number.isInteger(revision) || revision < 1 || revision > 2_147_483_647) {
    fail(400, 'Informe o número exato da revisão da política.', 'INVALID_MATERIAL_POLICY_REVISION');
  }
  const { rows } = await db.query(
    `SELECT ${policyFields} FROM erp_material_policy
     WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND version <= $4
     ORDER BY version DESC LIMIT 2`,
    [actor.companyId, actor.branchId, product, revision],
  );
  if (rows[0]?.version !== revision) {
    fail(404, 'Revisão da política não encontrada nesta filial.', 'MATERIAL_POLICY_REVISION_NOT_FOUND');
  }
  const policy = expose(rows[0]);
  const previous = rows[1] ? expose(rows[1]) : null;
  const changedFields = previous
    ? ['effectiveFrom', 'safetyStock', 'leadTimeDays', 'active'].filter(key => previous[key] !== policy[key]) : [];
  return { schemaVersion: 1, policy, previous, changedFields };
}

export async function compareMaterialPolicy(db, actor, { sku, from, to } = {}) {
  authorize(actor);
  sku = readSku(sku);
  if (!isBusinessDate(from) || !isBusinessDate(to) || from > to) {
    fail(400, 'Informe datas válidas em ordem cronológica.', 'INVALID_MATERIAL_POLICY_DATES');
  }
  const { rows } = await db.query(
    `SELECT date.side, policy.* FROM (VALUES ('from', $4::date), ('to', $5::date)) AS date(side, cutoff)
     LEFT JOIN LATERAL (
       SELECT ${policyFields} FROM erp_material_policy
       WHERE company_id = $1 AND branch_id = $2 AND sku = $3 AND effective_from <= date.cutoff
       ORDER BY ${effectiveOrder} LIMIT 1
     ) policy ON true`,
    [actor.companyId, actor.branchId, sku, from, to],
  );
  const revisions = Object.fromEntries(rows.map(({ side, ...row }) => [side, row.version === null ? null : expose(row)]));
  return {
    sku, from: { asOf: from, policy: revisions.from }, to: { asOf: to, policy: revisions.to },
    changed: revisions.from?.version !== revisions.to?.version,
  };
}

export async function exportMaterialPolicyComparison(db, actor, filters) {
  const comparison = await compareMaterialPolicy(db, actor, filters);
  return { schemaVersion: 1, ...comparison };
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
     ORDER BY sku, ${effectiveOrder}`,
    [actor.companyId, actor.branchId, requested, asOf],
  );
  const policyVersions = rows.map(expose);
  const saved = policyVersions.filter(row => row.active).map(({ sku, safetyStock, leadTimeDays }) => ({ sku, safetyStock, leadTimeDays }));
  return { policies: [...policies, ...saved], policyVersions };
}
