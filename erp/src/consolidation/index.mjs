import { fail } from '../platform/errors.mjs';

const periodFormat = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;
const groupFormat = /^[a-z0-9][a-z0-9-]{0,59}$/;
const definitions = Object.freeze({
  scope: 'Movimentos do mês contábil registrado no razão de cada empresa participante.',
  accounts: 'Os totais incluem somente equivalências cadastradas entre contas locais e contas do grupo.',
  monetary: 'Valores em unidades monetárias mínimas, separados por moeda e sem conversão cambial.',
  adjustments: 'Valores agregados antes de eliminações intercompanhia, sem saldos de abertura.',
});

function requireGroupRole(actor) {
  if (actor.role !== 'group_controller') fail(403, 'Perfil sem acesso ao balancete de grupo.', 'CONSOLIDATION_ACCESS_DENIED');
}

const authorizedGroups = `
  SELECT groups.id, groups.name
  FROM erp_consolidation_grant access
  JOIN erp_consolidation_group groups ON groups.id = access.group_id
  WHERE access.company_id = $1 AND access.branch_id = $2 AND access.actor_id = $3 AND access.revoked_at IS NULL
`;

export async function listConsolidationGroups(db, actor) {
  requireGroupRole(actor);
  const { rows } = await db.query(`${authorizedGroups} ORDER BY groups.id`, [actor.companyId, actor.branchId, actor.id]);
  return { groups: rows };
}

const report = `
WITH allowed AS (
  ${authorizedGroups} AND groups.id = $4
), members AS MATERIALIZED (
  SELECT membership.company_id, company.name,
         coalesce(period.status, 'UNREGISTERED') AS period_status
  FROM erp_consolidation_member membership
  JOIN allowed ON allowed.id = membership.group_id
  JOIN erp_company company ON company.id = membership.company_id
  LEFT JOIN erp_accounting_period period ON period.company_id = membership.company_id AND period.period = $5
  WHERE membership.first_period <= $5 AND (membership.after_last_period IS NULL OR membership.after_last_period > $5)
), balances AS MATERIALIZED (
  SELECT members.company_id, ledger.currency, line.account, mapping.group_account,
         sum(line.debit_minor) AS debit, sum(line.credit_minor) AS credit
  FROM members JOIN erp_ledger_entry ledger ON ledger.company_id = members.company_id AND ledger.period = $5
  JOIN erp_ledger_line line ON line.entry_id = ledger.id
  LEFT JOIN erp_consolidation_account_map mapping
    ON mapping.group_id = $4 AND mapping.company_id = members.company_id AND mapping.local_account = line.account
  GROUP BY members.company_id, ledger.currency, line.account, mapping.group_account
), entity_balances AS (
  SELECT company_id, jsonb_agg(
    jsonb_build_object('account', account, 'groupAccount', group_account, 'currency', currency,
                       'debitMinor', debit::text, 'creditMinor', credit::text, 'netMinor', (debit - credit)::text)
    ORDER BY currency, account
  ) AS lines FROM balances GROUP BY company_id
), entities AS (
  SELECT jsonb_agg(jsonb_build_object('companyId', members.company_id, 'name', members.name,
              'periodStatus', members.period_status, 'balances', coalesce(entity_balances.lines, '[]'))
              ORDER BY members.company_id) AS value
  FROM members LEFT JOIN entity_balances USING (company_id)
), aggregated AS (
  SELECT balances.group_account AS account, balances.currency, sum(debit) AS debit, sum(credit) AS credit
  FROM balances WHERE balances.group_account IS NOT NULL GROUP BY balances.group_account, balances.currency
), totals AS (
  SELECT jsonb_agg(jsonb_build_object('account', account, 'currency', currency,
            'debitMinor', debit::text, 'creditMinor', credit::text, 'netMinor', (debit - credit)::text)
            ORDER BY currency, account) AS value FROM aggregated
)
SELECT jsonb_build_object('id', allowed.id, 'name', allowed.name) AS "group",
       statement_timestamp() AS "updatedAt",
       coalesce(entities.value, '[]') AS entities, coalesce(totals.value, '[]') AS totals,
       (SELECT count(*) FROM balances WHERE group_account IS NULL)::integer AS "unmappedBalanceRows"
FROM allowed CROSS JOIN entities CROSS JOIN totals
`;

export async function getConsolidatedTrialBalance(db, actor, { groupId, period } = {}) {
  requireGroupRole(actor);
  if (typeof groupId !== 'string' || !groupFormat.test(groupId)) fail(400, 'Informe o grupo contábil.', 'INVALID_CONSOLIDATION_GROUP');
  if (typeof period !== 'string' || !periodFormat.test(period)) fail(400, 'Informe o mês no formato AAAA-MM.', 'INVALID_ACCOUNTING_PERIOD');
  const { rows: [snapshot] } = await db.query(report, [actor.companyId, actor.branchId, actor.id, groupId, `${period}-01`]);
  if (!snapshot) fail(404, 'Grupo contábil não encontrado.', 'CONSOLIDATION_GROUP_NOT_FOUND');
  return { ...snapshot, period, definitions };
}
