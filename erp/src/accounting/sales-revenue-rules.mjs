import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';

const currencyFormat = /^[A-Z]{3}$/;
const accountFormat = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const uuidFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const statuses = new Set(['PENDING', 'APPROVED', 'REJECTED']);
const columns = `id, currency, revenue_account AS "revenueAccount", return_account AS "returnAccount", status, reason,
  created_by AS "createdBy", created_at AS "createdAt", reviewed_by AS "reviewedBy",
  reviewed_at AS "reviewedAt", review_reason AS "reviewReason"`;

function scope(actor, roles) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso às regras de receita de vendas.', 'SALES_REVENUE_RULE_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function validCurrency(value) {
  return typeof value === 'string' && value.length === 3 && currencyFormat.test(value);
}

function reasonText(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason || reason.length > 400 || reason.includes('\0')) {
    fail(400, 'Informe uma justificativa de até 400 caracteres.', 'SALES_REVENUE_RULE_INVALID_REASON');
  }
  return reason;
}

async function requireRevenueAccount(client, companyId, account) {
  const { rowCount } = await client.query(`SELECT code FROM erp_chart_account
    WHERE company_id = $1 AND code = $2 AND active AND postable AND type = 'REVENUE' FOR SHARE`, [companyId, account]);
  if (!rowCount) {
    fail(409, 'A regra exige uma conta de receita ativa e postável.', 'SALES_REVENUE_RULE_INVALID_ACCOUNT');
  }
}

export async function listSalesRevenueRules(db, actor, { currency, status } = {}) {
  const keys = scope(actor, ['accounting_manager', 'controller']);
  if ((currency !== undefined && !validCurrency(currency)) || (status !== undefined && !statuses.has(status))) {
    fail(400, 'Informe moeda e situação válidas.', 'SALES_REVENUE_RULE_INVALID_FILTERS');
  }
  const { rows } = await db.query(`WITH current_rules AS (
    SELECT DISTINCT ON (currency) id FROM erp_sales_revenue_rule
    WHERE company_id = $1 AND branch_id = $2 AND status = 'APPROVED' ORDER BY currency, sequence DESC
  ) SELECT ${columns}, erp_sales_revenue_rule.id IN (SELECT id FROM current_rules) AS current
    FROM erp_sales_revenue_rule WHERE company_id = $1 AND branch_id = $2
      AND ($3::text IS NULL OR currency = $3) AND ($4::text IS NULL OR status = $4)
    ORDER BY sequence DESC LIMIT 101`, [...keys, currency ?? null, status ?? null]);
  return { rules: rows.slice(0, 100), truncated: rows.length > 100 };
}

export async function createSalesRevenueRule(client, actor, input) {
  const keys = scope(actor, ['accounting_manager']);
  const { currency } = input;
  const revenueAccount = typeof input.revenueAccount === 'string' ? input.revenueAccount.trim().toUpperCase() : '';
  const returnAccount = typeof input.returnAccount === 'string' ? input.returnAccount.trim().toUpperCase() : null;
  const reason = reasonText(input.reason);
  if (!validCurrency(currency) || !accountFormat.test(revenueAccount)) {
    fail(400, 'Informe a moeda e o código da conta de receita.', 'SALES_REVENUE_RULE_INVALID_INPUT');
  }
  if (input.returnAccount !== undefined && input.returnAccount !== null && !accountFormat.test(returnAccount ?? '')) {
    fail(400, 'Informe um código válido para a conta de devoluções.', 'SALES_REVENUE_RULE_INVALID_RETURN_ACCOUNT');
  }
  await requireRevenueAccount(client, actor.companyId, revenueAccount);
  if (returnAccount) await requireRevenueAccount(client, actor.companyId, returnAccount);
  const { rows: [rule] } = await client.query(`INSERT INTO erp_sales_revenue_rule
    (company_id, branch_id, id, currency, revenue_account, return_account, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (company_id, branch_id, currency) WHERE status = 'PENDING' DO NOTHING RETURNING ${columns}`,
  [...keys, randomUUID(), currency, revenueAccount, returnAccount, reason, actor.id]);
  if (!rule) fail(409, 'Já há uma regra em revisão para esta moeda.', 'SALES_REVENUE_RULE_PENDING');
  return rule;
}

export async function reviewSalesRevenueRule(client, actor, id, input) {
  const keys = scope(actor, ['controller']);
  if (typeof id !== 'string' || id.length !== 36 || !uuidFormat.test(id)) {
    fail(404, 'Regra de receita não encontrada.', 'SALES_REVENUE_RULE_NOT_FOUND');
  }
  if (!['approve', 'reject'].includes(input.decision)) {
    fail(400, 'Informe aprovação ou rejeição.', 'SALES_REVENUE_RULE_INVALID_DECISION');
  }
  const reason = reasonText(input.reason);
  const { rows: [current] } = await client.query(`SELECT ${columns} FROM erp_sales_revenue_rule
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, [...keys, id]);
  if (!current) fail(404, 'Regra de receita não encontrada.', 'SALES_REVENUE_RULE_NOT_FOUND');
  if (current.createdBy === actor.id) fail(403, 'A regra exige revisão independente.', 'SALES_REVENUE_RULE_SEGREGATION');
  if (current.status !== 'PENDING') fail(409, 'A proposta já recebeu uma decisão.', 'SALES_REVENUE_RULE_REVIEWED');
  const approved = input.decision === 'approve';
  if (approved) {
    await requireRevenueAccount(client, actor.companyId, current.revenueAccount);
    if (current.returnAccount) await requireRevenueAccount(client, actor.companyId, current.returnAccount);
  }
  const { rows: [rule] } = await client.query(`UPDATE erp_sales_revenue_rule
    SET status = $4, review_reason = $5, reviewed_by = $6, reviewed_at = greatest(clock_timestamp(), created_at)
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${columns}`,
  [...keys, id, approved ? 'APPROVED' : 'REJECTED', reason, actor.id]);
  return rule;
}

export async function applySalesRevenueRule(client, actor, journalEntry) {
  const { rows: [rule] } = await client.query(`SELECT id, revenue_account, return_account FROM erp_sales_revenue_rule
    WHERE company_id = $1 AND branch_id = $2 AND currency = $3 AND status = 'APPROVED'
    ORDER BY sequence DESC LIMIT 1`, [actor.companyId, actor.branchId, journalEntry.currency]);
  if (!rule) return;
  await requireRevenueAccount(client, actor.companyId, rule.revenue_account);
  if (rule.return_account) await requireRevenueAccount(client, actor.companyId, rule.return_account);
  journalEntry.lines.find(line => line.account === 'SALES').account = rule.revenue_account;
  journalEntry.revenueRuleId = rule.id;
  if (rule.return_account) journalEntry.returnAccount = rule.return_account;
}
