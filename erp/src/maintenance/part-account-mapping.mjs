import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const scopeSql = 'company_id = $1 AND branch_id = $2';
const columns = `id, currency, debit_account AS "debitAccount", credit_account AS "creditAccount", status, reason,
  created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt",
  review_reason AS "reviewReason"`;
const accountCode = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const pageSize = 100;
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso ao mapeamento contábil de manutenção.', 'MAINTENANCE_PART_MAPPING_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function reasonText(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason || reason.length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'MAINTENANCE_PART_MAPPING_INVALID_REASON');
  }
  return reason;
}

export async function validateMaintenancePartAccounts(client, companyId, debit, credit) {
  const { rows } = await client.query(`SELECT code, type FROM erp_chart_account WHERE company_id = $1
    AND code = ANY($2::text[]) AND active AND postable ORDER BY code FOR SHARE`, [companyId, [debit, credit]]);
  const types = new Map(rows.map(row => [row.code, row.type]));
  if (types.get(debit) !== 'EXPENSE' || types.get(credit) !== 'ASSET') {
    fail(409, 'Use contas ativas e postáveis de despesa no débito e de ativo no crédito.', 'MAINTENANCE_PART_MAPPING_INVALID_ACCOUNTS');
  }
}

export async function lockMaintenancePartMappings(client, actor, { shared = false } = {}) {
  const key = `maintenance-part-mapping:${JSON.stringify([actor.companyId, actor.branchId])}`;
  const lock = shared ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  await client.query(`SELECT ${lock}(115180, hashtext($1))`, [key]);
}

export async function listMaintenancePartAccountMappings(db, actor, { status } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para o mapeamento.', 'MAINTENANCE_PART_MAPPING_INVALID_STATUS');
  }
  const { rows } = await db.query(`SELECT ${columns} FROM erp_maintenance_part_account_mapping
    WHERE ${scopeSql} AND ($3::text IS NULL OR status = $3) ORDER BY sequence DESC LIMIT $4`,
  [...keys, status ?? null, pageSize + 1]);
  return { mappings: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function exportMaintenancePartAccountMappings(db, actor, { status } = {}) {
  const registry = await listMaintenancePartAccountMappings(db, actor, { status });
  return { schemaVersion: 1, filters: { status: status ?? null }, ...registry };
}

export async function createMaintenancePartAccountMapping(client, actor, input = {}) {
  const keys = scope(actor, ['accounting_manager']);
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  const debit = typeof input.debitAccount === 'string' ? input.debitAccount.trim() : '';
  const credit = typeof input.creditAccount === 'string' ? input.creditAccount.trim() : '';
  const reason = reasonText(input.reason);
  if (!/^[A-Z]{3}$/.test(currency) || !accountCode.test(debit) || !accountCode.test(credit) || debit === credit) {
    fail(400, 'Informe moeda de três letras e códigos distintos para as contas de débito e crédito.', 'MAINTENANCE_PART_MAPPING_INVALID_INPUT');
  }
  await validateMaintenancePartAccounts(client, actor.companyId, debit, credit);
  const { rows: [mapping] } = await client.query(`INSERT INTO erp_maintenance_part_account_mapping
      (id, company_id, branch_id, currency, debit_account, credit_account, reason, created_by)
    VALUES ($3,$1,$2,$4,$5,$6,$7,$8)
    ON CONFLICT (company_id, branch_id, currency) WHERE status = 'PENDING' DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), currency, debit, credit, reason, actor.id]);
  if (!mapping) fail(409, 'Já há uma proposta em revisão nesta moeda.', 'MAINTENANCE_PART_MAPPING_PENDING');
  return mapping;
}

export async function reviewMaintenancePartAccountMapping(client, actor, id, input = {}) {
  const keys = scope(actor, ['controller']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Mapeamento não encontrado.', 'MAINTENANCE_PART_MAPPING_NOT_FOUND');
  if (!['approve', 'reject'].includes(input.decision)) fail(400, 'Informe aprovação ou rejeição.', 'MAINTENANCE_PART_MAPPING_INVALID_DECISION');
  const reason = reasonText(input.reason);
  const { rows: [current] } = await client.query(`SELECT ${columns} FROM erp_maintenance_part_account_mapping
    WHERE ${scopeSql} AND id = $3 FOR UPDATE`, [...keys, id]);
  if (!current) fail(404, 'Mapeamento não encontrado.', 'MAINTENANCE_PART_MAPPING_NOT_FOUND');
  if (current.createdBy === actor.id) fail(403, 'O mapeamento exige revisão independente.', 'MAINTENANCE_PART_MAPPING_SEGREGATION');
  if (current.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'MAINTENANCE_PART_MAPPING_REVIEWED');
  if (input.decision === 'approve') {
    await lockMaintenancePartMappings(client, actor);
    await validateMaintenancePartAccounts(client, actor.companyId, current.debitAccount, current.creditAccount);
  }
  const { rows: [mapping] } = await client.query(`UPDATE erp_maintenance_part_account_mapping
    SET status = $4, review_reason = $5, reviewed_by = $6, reviewed_at = greatest(clock_timestamp(), created_at)
    WHERE ${scopeSql} AND id = $3 RETURNING ${columns}`,
  [...keys, id, input.decision === 'approve' ? 'APPROVED' : 'REJECTED', reason, actor.id]);
  return mapping;
}

export async function getApprovedMaintenancePartMappings(db, actor, currencies) {
  if (!currencies.length) return new Map();
  const { rows } = await db.query(`SELECT DISTINCT ON (mapping.currency) mapping.currency, mapping.id,
      mapping.debit_account AS "debitAccount", mapping.credit_account AS "creditAccount",
      (debit.active AND debit.postable AND debit.type = 'EXPENSE'
       AND credit.active AND credit.postable AND credit.type = 'ASSET') AS valid
    FROM erp_maintenance_part_account_mapping mapping
    JOIN erp_chart_account debit ON debit.company_id = mapping.company_id AND debit.code = mapping.debit_account
    JOIN erp_chart_account credit ON credit.company_id = mapping.company_id AND credit.code = mapping.credit_account
    WHERE mapping.company_id = $1 AND mapping.branch_id = $2 AND mapping.currency = ANY($3::text[])
      AND mapping.status = 'APPROVED'
    ORDER BY mapping.currency, mapping.sequence DESC`, [actor.companyId, actor.branchId, currencies]);
  return new Map(rows.map(({ currency, ...mapping }) => [currency, mapping]));
}
