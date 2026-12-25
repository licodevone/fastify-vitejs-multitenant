import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { parseProjectSearch } from './search.mjs';

const roles = ['project_manager', 'project_member', 'controller'];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const portfolioLimit = 100;
const projectSummaryColumns = `project.id, project.name, project.budget_minor, project.currency,
  to_char(project.due_date, 'YYYY-MM-DD') AS date_text, totals.approved_minutes`;
const projectDetailColumns = `project.description, project.created_by, project.created_at, totals.entry_count,
  ARRAY(SELECT to_jsonb(milestone) || jsonb_build_object('date_text', to_char(milestone.due_date, 'YYYY-MM-DD'))
    FROM erp_project_milestone milestone WHERE milestone.company_id = project.company_id
      AND milestone.branch_id = project.branch_id AND milestone.project_id = project.id
    ORDER BY milestone.due_date, milestone.id) AS milestones,
  ARRAY(SELECT to_jsonb(entry) || jsonb_build_object('date_text', to_char(entry.work_date, 'YYYY-MM-DD'))
    FROM erp_project_time entry WHERE entry.company_id = project.company_id AND entry.branch_id = project.branch_id
      AND entry.project_id = project.id AND ($3::text IS NULL OR entry.submitted_by = $3)
    ORDER BY entry.submitted_at DESC, entry.id DESC LIMIT 100) AS entries`;

function authorize(actor, allowed) {
  if (!allowed.includes(actor?.role)) fail(403, 'Perfil sem acesso a esta ação de projetos.', 'PROJECT_ACCESS_DENIED');
}

function label(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_PROJECT_FIELD');
  }
  return value.trim();
}

function requiredDate(value) {
  if (!isBusinessDate(value)) fail(400, 'Informe uma data válida no formato AAAA-MM-DD.', 'INVALID_PROJECT_DATE');
  return value;
}

function projectScope(actor, id) {
  if (typeof id !== 'string' || !uuidPattern.test(id)) fail(404, 'Projeto não encontrado.', 'PROJECT_NOT_FOUND');
  return [actor.companyId, actor.branchId, id];
}

function iso(timestamp) {
  return timestamp === null ? null : new Date(timestamp).toISOString();
}

function projectSummary(row, approvedMinutes = '0') {
  return {
    id: row.id, name: row.name,
    budgetMinor: Number(row.budget_minor), currency: row.currency, dueDate: row.date_text,
    approvedMinutes,
  };
}

function projectRow(row, milestones = [], timeEntries = [], approvedMinutes = '0', timeEntryCount = '0') {
  return {
    ...projectSummary(row, approvedMinutes), description: row.description,
    createdBy: row.created_by, createdAt: iso(row.created_at), milestones, timeEntries, timeEntryCount,
  };
}

function milestoneRow(row) {
  return { id: row.id, name: row.name, dueDate: row.date_text, createdBy: row.created_by, createdAt: iso(row.created_at) };
}

function timeRow(row) {
  return {
    id: row.id, milestoneId: row.milestone_id, workDate: row.date_text, minutes: row.minutes,
    description: row.description, status: row.status, submittedBy: row.submitted_by, submittedAt: iso(row.submitted_at),
    reviewedBy: row.reviewed_by, reviewedAt: iso(row.reviewed_at), reviewReason: row.review_reason,
  };
}

async function readProjectSearch(db, actor, q, includeDetails) {
  authorize(actor, roles);
  const { term, projectId } = parseProjectSearch(q, 'INVALID_PROJECT_SEARCH');
  const columns = includeDetails ? `${projectSummaryColumns}, ${projectDetailColumns}` : projectSummaryColumns;
  const count = includeDetails ? ', count(*)::text AS entry_count' : '';
  const { rows } = await db.query(
    `SELECT ${columns}
     FROM erp_project project
     CROSS JOIN LATERAL (
       SELECT COALESCE(sum(entry.minutes) FILTER (WHERE entry.status = 'APPROVED'), 0)::text AS approved_minutes${count}
       FROM erp_project_time entry WHERE entry.company_id = project.company_id AND entry.branch_id = project.branch_id
         AND entry.project_id = project.id AND ($3::text IS NULL OR entry.submitted_by = $3)
     ) totals
     WHERE project.company_id = $1 AND project.branch_id = $2
       AND (($5::uuid IS NOT NULL AND project.id = $5)
         OR ($5::uuid IS NULL AND ($4 = '' OR strpos(lower(project.name), lower($4)) > 0)))
     ORDER BY project.created_at DESC, project.id DESC LIMIT $6`,
    [actor.companyId, actor.branchId, actor.role === 'project_member' ? actor.id : null,
      term, projectId, includeDetails ? portfolioLimit : portfolioLimit + 1],
  );
  return { rows, term };
}

export async function listProjects(db, actor, { q = '' } = {}) {
  const { rows } = await readProjectSearch(db, actor, q, true);
  return rows.map(row => projectRow(row, row.milestones.map(milestoneRow), row.entries.map(timeRow), row.approved_minutes, row.entry_count));
}

export async function exportProjectPortfolio(db, actor, { q = '' } = {}) {
  const { rows, term } = await readProjectSearch(db, actor, q, false);
  return {
    schemaVersion: 1, filters: { q: term || null },
    projects: rows.slice(0, portfolioLimit).map(row => projectSummary(row, row.approved_minutes)),
    truncated: rows.length > portfolioLimit,
  };
}

export async function createProject(client, actor, { name, description, budgetMinor, currency = 'BRL', dueDate }) {
  authorize(actor, ['project_manager']);
  if (!Number.isSafeInteger(budgetMinor) || budgetMinor < 0 || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    fail(400, 'Informe orçamento em unidades monetárias mínimas e moeda de três letras.', 'INVALID_PROJECT_BUDGET');
  }
  const { rows: [project] } = await client.query(
    `INSERT INTO erp_project (id, company_id, branch_id, name, description, budget_minor, currency, due_date, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *, to_char(due_date, 'YYYY-MM-DD') AS date_text`,
    [randomUUID(), actor.companyId, actor.branchId, label(name, 120, 'o nome'),
      description === undefined ? null : label(description, 800, 'a descrição'), budgetMinor, currency, requiredDate(dueDate), actor.id],
  );
  return projectRow(project);
}

export async function addProjectMilestone(client, actor, projectId, { name, dueDate }) {
  authorize(actor, ['project_manager']);
  const scope = projectScope(actor, projectId);
  const due = requiredDate(dueDate);
  const { rows: [project] } = await client.query(
    `SELECT to_char(due_date, 'YYYY-MM-DD') AS date_text FROM erp_project WHERE company_id = $1 AND branch_id = $2 AND id = $3`, scope,
  );
  if (!project) fail(404, 'Projeto não encontrado.', 'PROJECT_NOT_FOUND');
  if (due > project.date_text) fail(409, 'O marco não pode vencer após o prazo do projeto.', 'PROJECT_MILESTONE_DEADLINE');
  const { rows: [milestone] } = await client.query(
    `INSERT INTO erp_project_milestone (id, company_id, branch_id, project_id, name, due_date, created_by)
     VALUES ($4, $1, $2, $3, $5, $6, $7) RETURNING *, to_char(due_date, 'YYYY-MM-DD') AS date_text`,
    [...scope, randomUUID(), label(name, 120, 'o nome do marco'), due, actor.id],
  );
  return milestoneRow(milestone);
}

export async function submitProjectTime(client, actor, projectId, { milestoneId, workDate, minutes, description }) {
  authorize(actor, ['project_member']);
  const scope = projectScope(actor, projectId);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    fail(400, 'Informe um período de 1 a 1440 minutos inteiros.', 'INVALID_PROJECT_MINUTES');
  }
  if (typeof milestoneId !== 'string' || !uuidPattern.test(milestoneId)) fail(404, 'Marco não encontrado.', 'PROJECT_MILESTONE_NOT_FOUND');
  const { rows: [entry] } = await client.query(
    `INSERT INTO erp_project_time (id, company_id, branch_id, project_id, milestone_id, work_date, minutes,
       description, status, submitted_by)
     SELECT $5, company_id, branch_id, project_id, id, $6, $7, $8, 'SUBMITTED', $9 FROM erp_project_milestone
     WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4
     RETURNING *, to_char(work_date, 'YYYY-MM-DD') AS date_text`,
    [...scope, milestoneId, randomUUID(), requiredDate(workDate), minutes, label(description, 400, 'a descrição da atividade'), actor.id],
  );
  if (!entry) fail(404, 'Marco não encontrado nesse projeto.', 'PROJECT_MILESTONE_NOT_FOUND');
  return timeRow(entry);
}

export async function reviewProjectTime(client, actor, projectId, timeId, action, { reason }) {
  authorize(actor, ['project_manager']);
  const scope = projectScope(actor, projectId);
  if (typeof timeId !== 'string' || !uuidPattern.test(timeId)) fail(404, 'Apontamento não encontrado.', 'PROJECT_TIME_NOT_FOUND');
  if (!['approve', 'reject'].includes(action)) fail(400, 'Informe uma decisão válida.', 'INVALID_PROJECT_REVIEW');
  const justification = label(reason, 400, 'a justificativa');
  const entryScope = [...scope, timeId];
  const { rows: [entry] } = await client.query(
    'SELECT status, submitted_by FROM erp_project_time WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4 FOR UPDATE',
    entryScope,
  );
  if (!entry) fail(404, 'Apontamento não encontrado.', 'PROJECT_TIME_NOT_FOUND');
  if (entry.submitted_by === actor.id) fail(403, 'O autor não pode revisar o próprio apontamento.', 'PROJECT_TIME_SEGREGATION');
  if (entry.status !== 'SUBMITTED') fail(409, 'O apontamento já recebeu uma decisão.', 'PROJECT_TIME_DECIDED');
  const { rows: [reviewed] } = await client.query(
    `UPDATE erp_project_time SET status = $5, reviewed_by = $6, reviewed_at = clock_timestamp(), review_reason = $7
     WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $4
     RETURNING *, to_char(work_date, 'YYYY-MM-DD') AS date_text`,
    [...entryScope, action === 'approve' ? 'APPROVED' : 'REJECTED', actor.id, justification],
  );
  return timeRow(reviewed);
}
