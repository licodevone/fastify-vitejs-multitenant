import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const fields = `id, version, target_minutes AS "targetMinutes", reason,
  created_by AS "createdBy", created_at AS "createdAt"`;
const limit = 100;

function authorize(actor, manage = false) {
  if (!['crm_agent', 'crm_manager'].includes(actor?.role) || (manage && actor.role !== 'crm_manager')
    || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem permissão para esta ação de nível de serviço.', 'CRM_SERVICE_LEVEL_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

export async function listServiceLevelPolicies(db, actor, { status } = {}) {
  const scope = authorize(actor);
  if (status !== undefined && !['CURRENT', 'HISTORICAL'].includes(status)) {
    fail(400, 'Informe uma situação válida para a política de atendimento.', 'CRM_SERVICE_LEVEL_INVALID_STATUS');
  }
  const current = status === undefined ? null : status === 'CURRENT';
  const { rows } = await db.query(`SELECT ${fields} FROM erp_crm_service_level_policy
    WHERE company_id = $1 AND branch_id = $2
      AND ($3::boolean IS NULL OR (version = (
        SELECT max(version) FROM erp_crm_service_level_policy WHERE company_id = $1 AND branch_id = $2
      )) = $3)
    ORDER BY version DESC LIMIT $4`, [...scope, current, limit + 1]);
  return { policies: rows.slice(0, limit), truncated: rows.length > limit };
}

export async function exportServiceLevelPolicies(db, actor, { status } = {}) {
  const registry = await listServiceLevelPolicies(db, actor, { status });
  return { schemaVersion: 1, ...registry, ...(status === undefined ? {} : { filters: { status } }) };
}

export async function createServiceLevelPolicy(client, actor, payload) {
  const scope = authorize(actor, true);
  const { version, targetMinutes, reason } = payload;
  if (Object.keys(payload).some(key => !['version', 'targetMinutes', 'reason'].includes(key))
    || !Number.isInteger(version) || version < 0 || version >= 2147483647
    || !Number.isInteger(targetMinutes) || targetMinutes < 1 || targetMinutes > 43200
    || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400) {
    fail(400, 'Informe a versão atual, a meta entre 1 e 43200 minutos e a justificativa.', 'CRM_SERVICE_LEVEL_INVALID_INPUT');
  }
  const branch = await client.query('SELECT id FROM erp_branch WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE', scope);
  if (!branch.rowCount) fail(404, 'Filial não encontrada.', 'CRM_SERVICE_LEVEL_BRANCH_NOT_FOUND');
  const { rows: [previous] } = await client.query(`SELECT version FROM erp_crm_service_level_policy
    WHERE company_id = $1 AND branch_id = $2 ORDER BY version DESC LIMIT 1`, scope);
  if ((previous?.version ?? 0) !== version) {
    fail(409, 'A versão mudou. Recarregue o nível de serviço antes de publicar.', 'CRM_SERVICE_LEVEL_VERSION_CONFLICT');
  }
  const { rows: [policy] } = await client.query(`INSERT INTO erp_crm_service_level_policy
    (company_id, branch_id, id, version, target_minutes, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${fields}`,
  [...scope, randomUUID(), version + 1, targetMinutes, reason.trim(), actor.id]);
  return policy;
}
