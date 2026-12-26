import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const columns = `id, direction, debit_account AS "debitAccount", credit_account AS "creditAccount",
  status, reason, created_by AS "createdBy", created_at AS "createdAt",
  reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;
const accountCode = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const directions = new Set(['SURPLUS', 'SHORTAGE']);
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const pageSize = 100;

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às regras contábeis de ajustes de inventário.', 'INVENTORY_ADJUSTMENT_RULE_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function reasonText(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason || reason.length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'INVENTORY_ADJUSTMENT_RULE_INVALID_REASON');
  }
  return reason;
}

async function validateAccounts(client, companyId, { direction, debitAccount, creditAccount }) {
  const { rows } = await client.query(`SELECT code, type FROM erp_chart_account
    WHERE company_id = $1 AND code = ANY($2::text[]) AND active AND postable
    ORDER BY code FOR SHARE`, [companyId, [debitAccount, creditAccount]]);
  const types = new Map(rows.map(row => [row.code, row.type]));
  const [debitType, creditType] = direction === 'SURPLUS' ? ['ASSET', 'REVENUE'] : ['EXPENSE', 'ASSET'];
  if (types.get(debitAccount) !== debitType || types.get(creditAccount) !== creditType) {
    fail(409, 'Use contas ativas e postáveis de ativo e receita para sobra ou de despesa e ativo para falta, na ordem de débito e crédito.',
      'INVENTORY_ADJUSTMENT_RULE_INVALID_ACCOUNTS');
  }
}

export async function listInventoryAdjustmentPostingRules(db, actor, { direction, status } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if ((direction !== undefined && !directions.has(direction)) || (status !== undefined && !statuses.has(status))) {
    fail(400, 'Informe direção e situação válidas para a consulta.', 'INVENTORY_ADJUSTMENT_RULE_INVALID_FILTERS');
  }
  const { rows } = await db.query(`SELECT ${columns} FROM erp_inventory_adjustment_posting_rule
    WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR direction = $3)
      AND ($4::text IS NULL OR status = $4)
    ORDER BY sequence DESC LIMIT $5`, [...keys, direction ?? null, status ?? null, pageSize + 1]);
  return { rules: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createInventoryAdjustmentPostingRule(client, actor, input = {}) {
  const keys = scope(actor, ['accounting_manager']);
  const { direction } = input;
  const debitAccount = typeof input.debitAccount === 'string' ? input.debitAccount.trim() : '';
  const creditAccount = typeof input.creditAccount === 'string' ? input.creditAccount.trim() : '';
  const reason = reasonText(input.reason);
  if (!directions.has(direction) || !accountCode.test(debitAccount) || !accountCode.test(creditAccount)
    || debitAccount === creditAccount) {
    fail(400, 'Informe a direção do ajuste e contas distintas para débito e crédito.', 'INVENTORY_ADJUSTMENT_RULE_INVALID_INPUT');
  }
  await validateAccounts(client, actor.companyId, { direction, debitAccount, creditAccount });
  const { rows: [rule] } = await client.query(`INSERT INTO erp_inventory_adjustment_posting_rule
      (company_id, branch_id, id, direction, debit_account, credit_account, reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (company_id, branch_id, direction) WHERE status = 'PENDING' DO NOTHING
    RETURNING ${columns}`, [...keys, randomUUID(), direction, debitAccount, creditAccount, reason, actor.id]);
  if (!rule) fail(409, 'Já há uma regra em revisão para esta direção.', 'INVENTORY_ADJUSTMENT_RULE_PENDING');
  return rule;
}

export async function reviewInventoryAdjustmentPostingRule(client, actor, id, input = {}) {
  const keys = scope(actor, ['controller']);
  if (typeof id !== 'string' || !uuid.test(id)) fail(404, 'Regra não encontrada.', 'INVENTORY_ADJUSTMENT_RULE_NOT_FOUND');
  if (!['approve', 'reject'].includes(input.decision)) {
    fail(400, 'Informe aprovação ou rejeição.', 'INVENTORY_ADJUSTMENT_RULE_INVALID_DECISION');
  }
  const reason = reasonText(input.reason);
  const { rows: [current] } = await client.query(`SELECT ${columns} FROM erp_inventory_adjustment_posting_rule
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...keys, id]);
  if (!current) fail(404, 'Regra não encontrada.', 'INVENTORY_ADJUSTMENT_RULE_NOT_FOUND');
  if (current.createdBy === actor.id) fail(403, 'A regra exige revisão independente.', 'INVENTORY_ADJUSTMENT_RULE_SEGREGATION');
  if (current.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'INVENTORY_ADJUSTMENT_RULE_REVIEWED');
  if (input.decision === 'approve') await validateAccounts(client, actor.companyId, current);
  const { rows: [rule] } = await client.query(`UPDATE erp_inventory_adjustment_posting_rule
    SET status = $4, review_reason = $5, reviewed_by = $6, reviewed_at = greatest(clock_timestamp(), created_at)
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
  [...keys, id, input.decision === 'approve' ? 'APPROVED' : 'REJECTED', reason, actor.id]);
  return rule;
}
