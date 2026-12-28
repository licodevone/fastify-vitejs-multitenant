import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';
import { parseProjectSearch } from './search.mjs';

const pageSize = 100;
const roles = new Set(['project_manager', 'controller']);
const deadlineStatuses = new Set(['ALL', 'OVERDUE', 'DUE_TODAY', 'UPCOMING']);
const acceptanceStatuses = new Set(['ALL', 'OPEN', 'PENDING', 'APPROVED']);
const acceptanceTimings = new Set(['ALL', 'ON_TIME', 'LATE']);
const identifier = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function requirePortfolioRead(actor) {
  if (!roles.has(actor?.role) || !actor.companyId || !actor.branchId) {
    fail(403, 'Perfil sem acesso aos prazos do portfólio.', 'PROJECT_MILESTONE_DEADLINE_ACCESS_DENIED');
  }
}

export async function searchMilestoneDeadlineProjects(db, actor, { q = '' } = {}) {
  requirePortfolioRead(actor);
  const { term, projectId } = parseProjectSearch(q, 'INVALID_PROJECT_MILESTONE_DEADLINE_SEARCH');
  const { rows } = await db.query(`SELECT id, name FROM erp_project
    WHERE company_id = $1 AND branch_id = $2
      AND (($4::uuid IS NOT NULL AND id = $4) OR ($4::uuid IS NULL AND ($3 = '' OR strpos(lower(name), lower($3)) > 0)))
    ORDER BY name COLLATE "C", id LIMIT $5`, [actor.companyId, actor.branchId, term, projectId, pageSize + 1]);
  return { projects: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

async function readProjectMilestoneDeadlines(db, actor,
  { days = 30, status = 'ALL', acceptance = 'ALL', projectId, milestoneId, milestoneName, approvedEvidence, minOverdueDays,
    acceptanceTiming, limit, cursor } = {}) {
  requirePortfolioRead(actor);
  const horizon = typeof days === 'string' && /^[1-9][0-9]{0,2}$/.test(days) ? Number(days) : days;
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 180 || !deadlineStatuses.has(status) || !acceptanceStatuses.has(acceptance)
    || [projectId, milestoneId].some(id => id !== undefined && (typeof id !== 'string' || id.length !== 36 || !identifier.test(id)))) {
    fail(400, 'Escolha filtros válidos de projeto, prazo, aceite e janela de 1 a 180 dias.', 'INVALID_PROJECT_MILESTONE_DEADLINE_FILTER');
  }
  if (milestoneName !== undefined && (typeof milestoneName !== 'string' || !milestoneName.trim()
    || milestoneName.trim().length > 120 || milestoneName.includes('\0'))) {
    fail(400, 'Informe até 120 caracteres do nome do marco.', 'INVALID_PROJECT_MILESTONE_DEADLINE_SEARCH');
  }
  if (approvedEvidence !== undefined && !['WITH_APPROVED', 'WITHOUT_APPROVED'].includes(approvedEvidence)) {
    fail(400, 'Escolha marcos com ou sem medição aprovada.', 'INVALID_PROJECT_MILESTONE_APPROVED_EVIDENCE');
  }
  if (acceptanceTiming !== undefined && !acceptanceTimings.has(acceptanceTiming)) {
    fail(400, 'Escolha uma opção válida de prazo do aceite.', 'INVALID_PROJECT_MILESTONE_ACCEPTANCE_TIMING');
  }
  const overdueMinimum = typeof minOverdueDays === 'string' && /^[1-9][0-9]{0,6}$/.test(minOverdueDays)
    ? Number(minOverdueDays) : minOverdueDays;
  if (overdueMinimum !== undefined && (!Number.isInteger(overdueMinimum) || overdueMinimum < 1 || overdueMinimum > 3652058)) {
    fail(400, 'Informe um mínimo positivo de dias de atraso.', 'INVALID_PROJECT_MILESTONE_DEADLINE_AGE');
  }
  const size = limit === undefined ? pageSize : typeof limit === 'string' && /^[1-9][0-9]{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 marcos.', 'INVALID_PROJECT_MILESTONE_DEADLINE_LIMIT');
  }
  const position = typeof cursor === 'string' && cursor.length === 47 ? cursor.split('|') : [];
  const [cursorDate, cursorId] = position;
  if (cursor !== undefined && (position.length !== 2 || !isBusinessDate(cursorDate) || !identifier.test(cursorId))) {
    fail(400, 'Informe um cursor válido para a fila de marcos.', 'INVALID_PROJECT_MILESTONE_DEADLINE_CURSOR');
  }
  const name = milestoneName?.trim();
  const id = milestoneId?.toLowerCase();
  const { rows: [result] } = await db.query(`WITH zone AS (
      SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
        ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
          THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS time_zone
      FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
      WHERE branch.company_id = $1 AND branch.id = $2
    ), local_clock AS (
      SELECT time_zone, (statement_timestamp() AT TIME ZONE time_zone)::date AS as_of FROM zone
    ), candidates AS (
      SELECT mark.id, mark.name, mark.project_id AS "projectId", project.name AS "projectName", mark.due_date,
             coalesce(request.status, 'OPEN') AS "acceptanceStatus", request.id AS "acceptanceId",
             request.reviewed_at AS "acceptedAt",
             CASE WHEN $14::text IS NOT NULL AND request.status = 'APPROVED' THEN
               CASE WHEN (request.reviewed_at AT TIME ZONE clock.time_zone)::date <= mark.due_date
                 THEN 'ON_TIME' ELSE 'LATE' END END AS "acceptanceTiming",
             mark.due_date - clock.as_of AS "daysUntilDue",
             CASE WHEN mark.due_date < clock.as_of THEN 'OVERDUE' WHEN mark.due_date = clock.as_of THEN 'DUE_TODAY'
               ELSE 'UPCOMING' END AS "deadlineStatus"
      FROM erp_project_milestone mark JOIN erp_project project ON project.company_id = mark.company_id
        AND project.branch_id = mark.branch_id AND project.id = mark.project_id
      LEFT JOIN erp_project_milestone_acceptance request ON request.milestone_id = mark.id AND request.status <> 'REJECTED'
      CROSS JOIN local_clock clock
      WHERE mark.company_id = $1 AND mark.branch_id = $2 AND mark.due_date <= clock.as_of + $3::integer
        AND ($7::uuid IS NULL OR mark.project_id = $7)
        AND ($8::uuid IS NULL OR mark.id = $8) AND ($9::text IS NULL OR strpos(lower(mark.name), lower($9)) > 0)
        AND ($12::boolean IS NULL OR $12 = EXISTS (
          SELECT 1 FROM erp_project_contract contract JOIN erp_project_measurement measurement ON measurement.contract_id = contract.id
          WHERE contract.company_id = $1 AND contract.branch_id = $2 AND contract.project_id = mark.project_id
            AND measurement.milestone_id = mark.id AND measurement.status = 'APPROVED'
        ))
    ), filtered AS (
      SELECT * FROM candidates WHERE ($4 = 'ALL' OR "deadlineStatus" = $4) AND ($6 = 'ALL' OR "acceptanceStatus" = $6)
        AND ($13::integer IS NULL OR ("acceptanceStatus" <> 'APPROVED' AND -"daysUntilDue" >= $13))
        AND ($14::text IS NULL OR "acceptanceTiming" = $14 OR ($14 = 'ALL' AND "acceptanceTiming" IS NOT NULL))
    ), project_summary AS (
      SELECT "projectId", "projectName",
             count(*) FILTER (WHERE "acceptanceStatus" = 'OPEN')::text AS open,
             count(*) FILTER (WHERE "acceptanceStatus" = 'PENDING')::text AS "awaitingAcceptance",
             count(*) FILTER (WHERE "acceptanceStatus" = 'APPROVED')::text AS accepted,
             count(*) FILTER (WHERE "deadlineStatus" = 'OVERDUE' AND "acceptanceStatus" <> 'APPROVED')::text AS overdue,
             count(*) FILTER (WHERE "deadlineStatus" = 'DUE_TODAY' AND "acceptanceStatus" <> 'APPROVED')::text AS "dueToday",
             count(*) FILTER (WHERE "deadlineStatus" = 'UPCOMING' AND "acceptanceStatus" <> 'APPROVED')::text AS upcoming,
             CASE WHEN $13::integer IS NOT NULL THEN max(-"daysUntilDue") END AS "maxOverdueDays"
      FROM filtered GROUP BY "projectId", "projectName"
    ), page AS (
      SELECT * FROM filtered WHERE ($10::date IS NULL OR (due_date, id) > ($10::date, $11::uuid))
      ORDER BY due_date, id LIMIT $5
    ), details AS (
      SELECT page.id, page.name, page."projectId", page."projectName", to_char(page.due_date, 'YYYY-MM-DD') AS "dueOn",
             page."daysUntilDue", page."deadlineStatus", page."acceptanceStatus", page."acceptanceId", page."acceptedAt",
             page."acceptanceTiming",
             evidence.counts AS "measurementCounts",
             evidence.latest AS "latestEvidence", evidence.approved AS "latestApprovedEvidence"
      FROM page CROSS JOIN LATERAL (
        WITH measurements AS MATERIALIZED (
          SELECT measurement.id, measurement.status, measurement.reference, measurement.evidence_reference AS "evidenceReference",
                 to_char(measurement.measured_on, 'YYYY-MM-DD') AS "measuredOn", measurement.created_at AS "createdAt",
                 measurement.reviewed_at AS "reviewedAt", measurement.reviewed_by AS "reviewedBy",
                 measurement.review_reason AS "reviewReason"
          FROM erp_project_contract contract JOIN erp_project_measurement measurement ON measurement.contract_id = contract.id
          WHERE contract.company_id = $1 AND contract.branch_id = $2 AND contract.project_id = page."projectId"
            AND measurement.milestone_id = page.id
        )
        SELECT jsonb_build_object('pending', count(*) FILTER (WHERE status = 'PENDING')::text,
          'approved', count(*) FILTER (WHERE status = 'APPROVED')::text,
          'rejected', count(*) FILTER (WHERE status = 'REJECTED')::text) AS counts,
          (SELECT to_jsonb(item) FROM measurements item ORDER BY "createdAt" DESC, id DESC LIMIT 1) AS latest,
          (SELECT to_jsonb(item) FROM measurements item WHERE status = 'APPROVED'
           ORDER BY "reviewedAt" DESC, id DESC LIMIT 1) AS approved
        FROM measurements
      ) evidence
    )
    SELECT time_zone AS "timeZone", to_char(as_of, 'YYYY-MM-DD') AS "asOf",
      to_char(as_of + $3::integer, 'YYYY-MM-DD') AS through,
      ($11::uuid IS NULL OR EXISTS (
        SELECT 1 FROM erp_project_milestone mark
        WHERE mark.company_id = $1 AND mark.branch_id = $2 AND mark.id = $11 AND mark.due_date = $10
          AND ($7::uuid IS NULL OR mark.project_id = $7)
      )) AS "cursorFound",
      coalesce((SELECT jsonb_agg(CASE WHEN $13::integer IS NULL THEN to_jsonb(project_summary) - 'maxOverdueDays'
        ELSE to_jsonb(project_summary) END ORDER BY "projectName" COLLATE "C", "projectId")
        FROM project_summary), '[]') AS "projectSummary",
      coalesce((SELECT jsonb_agg(CASE WHEN $14::text IS NULL THEN to_jsonb(details) - 'acceptanceTiming'
        ELSE to_jsonb(details) END ORDER BY "dueOn", id) FROM details), '[]') AS milestones
    FROM local_clock`, [actor.companyId, actor.branchId, horizon, status, size + 1, acceptance, projectId ?? null, id ?? null,
    name ?? null, cursorDate ?? null, cursorId ?? null, approvedEvidence === undefined ? null : approvedEvidence === 'WITH_APPROVED',
    overdueMinimum ?? null, acceptanceTiming ?? null]);
  if (!result) fail(404, 'Filial não encontrada.', 'PROJECT_MILESTONE_BRANCH_NOT_FOUND');
  const { milestones, cursorFound, ...window } = result;
  if (!cursorFound) {
    fail(400, 'Informe um cursor da filial e do projeto consultados.', 'INVALID_PROJECT_MILESTONE_DEADLINE_CURSOR');
  }
  const page = milestones.slice(0, size);
  const truncated = milestones.length > size;
  const last = page.at(-1);
  const filters = { days: horizon, status, acceptance, projectId: projectId?.toLowerCase() ?? null,
    ...(id === undefined ? {} : { milestoneId: id }), ...(name === undefined ? {} : { milestoneName: name }),
    ...(approvedEvidence === undefined ? {} : { approvedEvidence }),
    ...(overdueMinimum === undefined ? {} : { minOverdueDays: overdueMinimum }),
    ...(acceptanceTiming === undefined ? {} : { acceptanceTiming }),
    ...(cursor === undefined ? {} : { cursor: `${cursorDate}|${cursorId.toLowerCase()}` }),
    ...(limit === undefined ? {} : { limit: size }) };
  return { filters, report: { ...window, days: horizon, status, acceptance, milestones: page, truncated,
    nextCursor: truncated ? `${last.dueOn}|${last.id}` : null } };
}

export async function listProjectMilestoneDeadlines(db, actor, selection) {
  return (await readProjectMilestoneDeadlines(db, actor, selection)).report;
}

export async function exportProjectMilestoneDeadlines(db, actor, selection) {
  const { filters, report } = await readProjectMilestoneDeadlines(db, actor, selection);
  return { schemaVersion: 1, ...report, filters };
}
