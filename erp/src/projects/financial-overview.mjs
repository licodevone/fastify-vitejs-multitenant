import { fail } from '../platform/errors.mjs';

const roles = new Set(['project_manager', 'controller']);
const identifier = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const month = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

export async function projectFinancialOverview(db, actor, projectId, { period } = {}) {
  if (!roles.has(actor?.role) || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso à execução financeira do projeto.', 'PROJECT_FINANCIAL_OVERVIEW_DENIED');
  }
  if (typeof projectId !== 'string' || !identifier.test(projectId)) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  if (period !== undefined && (typeof period !== 'string' || !month.test(period))) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'INVALID_PROJECT_FINANCIAL_PERIOD');
  }

  const { rows: [result] } = await db.query(`WITH project AS (
      SELECT company_id, branch_id, id, currency, budget_minor FROM erp_project
      WHERE company_id = $1 AND branch_id = $2 AND id = $3
    ), costs AS (
      SELECT labor.period, labor.currency, labor.cost_minor AS amount_minor, 'LABOR' AS kind
      FROM erp_project_labor_cost labor JOIN project ON (project.company_id, project.branch_id, project.id) =
        (labor.company_id, labor.branch_id, labor.project_id) WHERE labor.status = 'APPROVED'
      UNION ALL
      SELECT indirect.period, indirect.currency, indirect.amount_minor, 'INDIRECT'
      FROM erp_project_indirect_cost indirect JOIN project ON (project.company_id, project.branch_id, project.id) =
        (indirect.company_id, indirect.branch_id, indirect.project_id) WHERE indirect.status = 'APPROVED'
    ), entries AS (
      SELECT currency, amount_minor, kind FROM costs WHERE $4::date IS NULL OR period = $4
      UNION ALL
      SELECT contract.currency, measurement.amount_minor, billing.status
      FROM erp_project_billing billing JOIN project ON (project.company_id, project.branch_id, project.id) =
        (billing.company_id, billing.branch_id, billing.project_id)
      JOIN erp_project_measurement measurement ON (measurement.company_id, measurement.branch_id, measurement.project_id, measurement.id) =
        (billing.company_id, billing.branch_id, billing.project_id, billing.measurement_id)
      JOIN erp_project_contract contract ON (contract.company_id, contract.branch_id, contract.project_id, contract.id) =
        (measurement.company_id, measurement.branch_id, measurement.project_id, measurement.contract_id)
      WHERE $4::date IS NULL OR (measurement.measured_on >= $4 AND measurement.measured_on < $4 + interval '1 month')
    ), breakdown AS (
      SELECT currency,
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'LABOR'), 0)::text AS "laborMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'INDIRECT'), 0)::text AS "indirectMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind IN ('LABOR', 'INDIRECT')), 0)::text AS "approvedCostMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'PENDING'), 0)::text AS "billingPendingMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'APPROVED'), 0)::text AS "billingApprovedMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'REJECTED'), 0)::text AS "billingRejectedMinor"
      FROM entries GROUP BY currency
    )
    SELECT jsonb_build_object('currency', project.currency, 'amountMinor', project.budget_minor::text,
      'approvedCostMinor', budget.cost::text, 'remainingMinor', (project.budget_minor - budget.cost)::text) AS budget,
      coalesce((SELECT jsonb_agg(to_jsonb(breakdown) ORDER BY currency) FROM breakdown), '[]') AS currencies
    FROM project CROSS JOIN LATERAL (
      SELECT coalesce(sum(amount_minor), 0) AS cost FROM costs WHERE costs.currency = project.currency
    ) budget`, [actor.companyId, actor.branchId, projectId, period ? `${period}-01` : null]);
  if (!result) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return { period: period ?? null, ...result };
}

export async function exportProjectFinancialOverview(db, actor, projectId, query) {
  const overview = await projectFinancialOverview(db, actor, projectId, query);
  return { schemaVersion: 1, projectId, ...overview };
}
