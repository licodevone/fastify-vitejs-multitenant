import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const roles = new Set(['project_manager', 'controller']);
const identifier = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const month = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const indirectPostingStatuses = new Set(['NO_PROPOSAL', 'PENDING', 'REJECTED', 'POSTED', 'LEDGER_MISMATCH', 'UNRESOLVED']);
const postingPageSize = 50;

function overviewScope(actor, projectId, period) {
  if (!roles.has(actor?.role) || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso à execução financeira do projeto.', 'PROJECT_FINANCIAL_OVERVIEW_DENIED');
  }
  if (typeof projectId !== 'string' || projectId.length !== 36 || !identifier.test(projectId)) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  if (period !== undefined && (typeof period !== 'string' || period.length !== 7 || !month.test(period))) {
    fail(400, 'Informe a competência no formato AAAA-MM.', 'INVALID_PROJECT_FINANCIAL_PERIOD');
  }
  return [actor.companyId, actor.branchId, projectId, period ? `${period}-01` : null];
}

function finalPeriodDate(period, toPeriod) {
  if (toPeriod !== undefined && (typeof toPeriod !== 'string' || toPeriod.length !== 7 || !month.test(toPeriod)
      || (period !== undefined && toPeriod < period))) {
    fail(400, 'Informe uma competência final igual ou posterior à inicial.', 'INVALID_PROJECT_FINANCIAL_PERIOD');
  }
  const final = toPeriod ?? period;
  return final === undefined ? null : `${final}-01`;
}

export async function projectFinancialOverview(db, actor, projectId, { period, toPeriod, byPeriod, asOf } = {}) {
  const scope = overviewScope(actor, projectId, period);
  const finalDate = finalPeriodDate(period, toPeriod);
  if (byPeriod !== undefined && byPeriod !== '1') {
    fail(400, 'Use byPeriod=1 para detalhar a execução por competência.', 'INVALID_PROJECT_FINANCIAL_BREAKDOWN');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte UTC no formato AAAA-MM-DD.', 'INVALID_PROJECT_FINANCIAL_CUTOFF');
  }
  const { rows: [result] } = await db.query(`WITH cutoff AS (
      SELECT ($6::date + 1)::timestamp AT TIME ZONE 'UTC' AS ends_at
    ), project AS (
      SELECT source.company_id, source.branch_id, source.id, source.currency, cutoff.ends_at,
        CASE WHEN cutoff.ends_at IS NULL THEN source.budget_minor ELSE coalesce(
          (SELECT revision.proposed_amount_minor FROM erp_project_budget_revision revision
           WHERE revision.project_id = source.id AND revision.status = 'APPROVED' AND revision.reviewed_at < cutoff.ends_at
           ORDER BY revision.sequence DESC LIMIT 1),
          (SELECT revision.previous_amount_minor FROM erp_project_budget_revision revision
           WHERE revision.project_id = source.id ORDER BY revision.sequence LIMIT 1),
          source.budget_minor) END AS budget_minor
      FROM erp_project source CROSS JOIN cutoff
      WHERE source.company_id = $1 AND source.branch_id = $2 AND source.id = $3
        AND (cutoff.ends_at IS NULL OR source.created_at < cutoff.ends_at)
    ), costs AS (
      SELECT labor.period, labor.currency, labor.cost_minor AS amount_minor, 'LABOR' AS kind
      FROM erp_project_labor_cost labor JOIN project ON (project.company_id, project.branch_id, project.id) =
        (labor.company_id, labor.branch_id, labor.project_id) WHERE labor.status = 'APPROVED'
        AND (project.ends_at IS NULL OR (labor.created_at < project.ends_at AND labor.reviewed_at < project.ends_at))
      UNION ALL
      SELECT indirect.period, indirect.currency, indirect.amount_minor, 'INDIRECT'
      FROM erp_project_indirect_cost indirect JOIN project ON (project.company_id, project.branch_id, project.id) =
        (indirect.company_id, indirect.branch_id, indirect.project_id) WHERE indirect.status = 'APPROVED'
        AND (project.ends_at IS NULL OR (indirect.created_at < project.ends_at AND indirect.reviewed_at < project.ends_at))
    ), entries AS (
      SELECT period, currency, amount_minor, kind FROM costs
      WHERE ($4::date IS NULL OR period >= $4) AND ($5::date IS NULL OR period <= $5)
      UNION ALL
      SELECT date_trunc('month', measurement.measured_on::timestamp)::date, contract.currency, measurement.amount_minor,
        CASE WHEN billing.reviewed_at >= project.ends_at THEN 'PENDING' ELSE billing.status END
      FROM erp_project_billing billing JOIN project ON (project.company_id, project.branch_id, project.id) =
        (billing.company_id, billing.branch_id, billing.project_id)
      JOIN erp_project_measurement measurement ON (measurement.company_id, measurement.branch_id, measurement.project_id, measurement.id) =
        (billing.company_id, billing.branch_id, billing.project_id, billing.measurement_id)
      JOIN erp_project_contract contract ON (contract.company_id, contract.branch_id, contract.project_id, contract.id) =
        (measurement.company_id, measurement.branch_id, measurement.project_id, measurement.contract_id)
      WHERE ($4::date IS NULL OR measurement.measured_on >= $4)
        AND ($5::date IS NULL OR measurement.measured_on < $5 + interval '1 month')
        AND (project.ends_at IS NULL OR billing.created_at < project.ends_at)
    ), breakdown AS (
      SELECT currency${byPeriod ? ", to_char(period, 'YYYY-MM') AS period" : ''},
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'LABOR'), 0)::text AS "laborMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'INDIRECT'), 0)::text AS "indirectMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind IN ('LABOR', 'INDIRECT')), 0)::text AS "approvedCostMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'PENDING'), 0)::text AS "billingPendingMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'APPROVED'), 0)::text AS "billingApprovedMinor",
        coalesce(sum(amount_minor) FILTER (WHERE kind = 'REJECTED'), 0)::text AS "billingRejectedMinor"
      FROM entries GROUP BY ${byPeriod ? 'GROUPING SETS ((currency), (period, currency))' : 'currency'}
    )
    SELECT jsonb_build_object('currency', project.currency, 'amountMinor', project.budget_minor::text,
      'approvedCostMinor', budget.cost::text, 'remainingMinor', (project.budget_minor - budget.cost)::text) AS budget,
      coalesce((SELECT jsonb_agg(to_jsonb(breakdown)${byPeriod ? " - 'period'" : ''} ORDER BY currency)
        FROM breakdown${byPeriod ? ' WHERE period IS NULL' : ''}), '[]') AS currencies
      ${byPeriod ? `, coalesce((SELECT jsonb_agg(to_jsonb(breakdown) ORDER BY period, currency)
        FROM breakdown WHERE period IS NOT NULL), '[]') AS periods` : ''}
    FROM project CROSS JOIN LATERAL (
      SELECT coalesce(sum(amount_minor), 0) AS cost FROM costs WHERE costs.currency = project.currency
    ) budget`, [...scope, finalDate, asOf ?? null]);
  if (!result) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  return { period: period ?? null, ...(toPeriod === undefined ? {} : { toPeriod }), ...(asOf === undefined ? {} : { asOf }), ...result };
}

export async function exportProjectFinancialOverview(db, actor, projectId, query) {
  const overview = await projectFinancialOverview(db, actor, projectId, query);
  return { schemaVersion: 1, projectId, ...overview };
}

export async function readProjectIndirectPostingCoverage(db, actor, projectId, { period, toPeriod, status, evidenceReference, cursor } = {}) {
  const scope = overviewScope(actor, projectId, period);
  const finalDate = finalPeriodDate(period, toPeriod);
  if (status !== undefined && !indirectPostingStatuses.has(status)) {
    fail(400, 'Informe uma situação válida da contabilização.', 'INVALID_PROJECT_INDIRECT_COVERAGE_STATUS');
  }
  const evidence = typeof evidenceReference === 'string' ? evidenceReference.trim().normalize('NFC') : '';
  if (evidenceReference !== undefined && (!evidence || evidence.length > 120 || evidence.includes('\0'))) {
    fail(400, 'Informe a referência completa da evidência com até 120 caracteres.', 'INVALID_PROJECT_INDIRECT_COVERAGE_EVIDENCE');
  }
  const [cursorPeriod, cursorId] = typeof cursor === 'string' && cursor.length === 44 ? cursor.split('/') : [];
  if (cursor !== undefined && (!month.test(cursorPeriod ?? '') || !identifier.test(cursorId ?? ''))) {
    fail(400, 'Informe um cursor válido para a conferência.', 'INVALID_PROJECT_INDIRECT_COVERAGE_CURSOR');
  }
  const { rows: [report] } = await db.query(`WITH project AS (
      SELECT company_id, branch_id, id FROM erp_project WHERE company_id = $1 AND branch_id = $2 AND id = $3
    ), coverage AS (
      SELECT cost.id AS "costId", to_char(cost.period, 'YYYY-MM') AS period, cost.currency, cost.amount_minor::text AS "amountMinor",
        cost.evidence_reference AS "evidenceReference", posting.id AS "postingId", entry.id::text AS "ledgerEntryId",
        CASE WHEN posting.id IS NULL THEN 'NO_PROPOSAL'
          WHEN posting.status <> 'APPROVED' THEN posting.status
          WHEN entry.module = 'project_indirect_cost' AND entry.document_id = posting.id
            AND entry.source_entry_id = posting.id::text AND entry.source_type = 'project_indirect_cost'
            AND entry.source_reference = cost.evidence_reference AND entry.currency = cost.currency AND entry.period = cost.period
            AND entry.reversal_of IS NULL AND lines.total = 2 AND lines.matching = 2 AND NOT EXISTS (
              SELECT 1 FROM erp_ledger_entry reversal
              WHERE (reversal.company_id, reversal.branch_id, reversal.module, reversal.document_id, reversal.reversal_of) =
                (entry.company_id, entry.branch_id, entry.module, entry.document_id, entry.source_entry_id)
            ) THEN 'POSTED' ELSE 'LEDGER_MISMATCH' END AS status
      FROM project JOIN erp_project_indirect_cost cost ON (cost.company_id, cost.branch_id, cost.project_id) =
        (project.company_id, project.branch_id, project.id)
      LEFT JOIN LATERAL (
        SELECT id, status, posted_entry_id, debit_account, credit_account
        FROM erp_project_indirect_cost_posting WHERE cost_id = cost.id ORDER BY created_at DESC, id DESC LIMIT 1
      ) posting ON true
      LEFT JOIN erp_ledger_entry entry ON entry.id = posting.posted_entry_id
        AND (entry.company_id, entry.branch_id) = (project.company_id, project.branch_id)
      LEFT JOIN LATERAL (
        SELECT count(*) AS total, count(DISTINCT line.account) FILTER (WHERE
          (line.account = posting.debit_account AND line.debit_minor = cost.amount_minor AND line.credit_minor = 0)
          OR (line.account = posting.credit_account AND line.debit_minor = 0 AND line.credit_minor = cost.amount_minor)
        ) AS matching
        FROM erp_ledger_line line WHERE line.entry_id = entry.id
      ) lines ON true
      WHERE cost.status = 'APPROVED' AND ($4::date IS NULL OR cost.period >= $4)
        AND ($7::date IS NULL OR cost.period <= $7)
        AND ($8::text IS NULL OR lower(cost.evidence_reference) = lower($8))
    ), summary AS (
      SELECT status, currency, count(*)::text AS count, sum("amountMinor"::numeric)::text AS "amountMinor"
      FROM coverage GROUP BY status, currency
    ), page AS (
      SELECT * FROM coverage
      WHERE ($5::text IS NULL OR status = $5 OR ($5 = 'UNRESOLVED' AND status <> 'POSTED'))
        AND ($9::text IS NULL OR (period, "costId") < ($9, $10::uuid))
      ORDER BY period DESC, "costId" DESC LIMIT $6
    )
    SELECT project.id AS "projectId",
      ARRAY(SELECT to_jsonb(summary) FROM summary ORDER BY currency, status) AS summary,
      ARRAY(SELECT to_jsonb(page) FROM page ORDER BY period DESC, "costId" DESC) AS costs
    FROM project`, [...scope, status ?? null, postingPageSize + 1, finalDate,
    evidence || null, cursorPeriod ?? null, cursorId ?? null]);
  if (!report) fail(404, 'Projeto não encontrado nesta filial.', 'PROJECT_NOT_FOUND');
  const costs = report.costs.slice(0, postingPageSize);
  const truncated = report.costs.length > postingPageSize;
  const last = costs.at(-1);
  return { schemaVersion: 1, projectId: report.projectId, filters: { period: period ?? null, status: status ?? null,
    ...(toPeriod === undefined ? {} : { toPeriod }), ...(evidence ? { evidenceReference: evidence } : {}),
    ...(cursor === undefined ? {} : { cursor: `${cursorPeriod}/${cursorId.toLowerCase()}` }) },
  summary: report.summary, costs, truncated, nextCursor: truncated ? `${last.period}/${last.costId}` : null };
}
