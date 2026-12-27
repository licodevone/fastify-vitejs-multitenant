import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pageSize = 100;
const allocationStatus = "CASE WHEN release.staffing_id IS NULL THEN 'ALLOCATED' ELSE 'RELEASED' END";
const plannedOverlap = '($4::date IS NULL OR staffing.ends_on >= $4) AND ($5::date IS NULL OR staffing.starts_on <= $5)';
const projection = `SELECT staffing.id, staffing.project_id AS "projectId", staffing.collaborator_id AS "collaboratorId",
    collaborator.code AS "collaboratorCode", collaborator.name AS "collaboratorName",
    to_char(staffing.starts_on, 'YYYY-MM-DD') AS "startsOn", to_char(staffing.ends_on, 'YYYY-MM-DD') AS "endsOn",
    staffing.weekly_minutes AS "weeklyMinutes", staffing.reason, staffing.created_by AS "createdBy", staffing.created_at AS "createdAt",
    ${allocationStatus} AS status,
    release.released_by AS "releasedBy", release.released_at AS "releasedAt", release.reason AS "releaseReason"
  FROM erp_project_staffing staffing
  JOIN erp_hr_collaborator collaborator ON collaborator.company_id = staffing.company_id
    AND collaborator.branch_id = staffing.branch_id AND collaborator.id = staffing.collaborator_id
  LEFT JOIN erp_project_staffing_release release ON release.staffing_id = staffing.id
  WHERE staffing.company_id = $1 AND staffing.branch_id = $2 AND staffing.project_id = $3`;

function scoped(actor, projectId, roles = ['project_manager', 'controller']) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !roles.includes(actor.role)) {
    fail(403, 'Perfil sem acesso à alocação de colaboradores.', 'PROJECT_STAFFING_ACCESS_DENIED');
  }
  if (typeof projectId !== 'string' || !uuid.test(projectId)) fail(404, 'Projeto não encontrado.', 'PROJECT_NOT_FOUND');
  return [actor.companyId, actor.branchId, projectId];
}

async function findProject(db, scope) {
  const { rows: [project] } = await db.query(`SELECT to_char(due_date, 'YYYY-MM-DD') AS "dueDate"
    FROM erp_project WHERE company_id = $1 AND branch_id = $2 AND id = $3`, scope);
  if (!project) fail(404, 'Projeto não encontrado.', 'PROJECT_NOT_FOUND');
  return project;
}

function period(input) {
  const { startsOn, endsOn } = input;
  if (!isBusinessDate(startsOn) || !isBusinessDate(endsOn) || endsOn < startsOn) {
    fail(400, 'Informe datas válidas de início e fim da alocação.', 'INVALID_PROJECT_STAFFING_PERIOD');
  }
  return [startsOn, endsOn];
}

function justification(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 400 || reason.includes('\0')) {
    fail(400, 'Informe a justificativa da alocação com até 400 caracteres.', 'INVALID_PROJECT_STAFFING_REASON');
  }
  return reason.trim();
}

async function getAllocation(db, scope, id) {
  const { rows: [row] } = await db.query(`${projection} AND staffing.id = $4`, [...scope, id]);
  if (!row) fail(404, 'Alocação não encontrada neste projeto.', 'PROJECT_STAFFING_NOT_FOUND');
  return row;
}

function plannedWindow({ plannedOn, plannedFrom, plannedTo }) {
  if (plannedOn !== undefined && !isBusinessDate(plannedOn)) {
    fail(400, 'Informe uma data planejada válida no formato AAAA-MM-DD.', 'INVALID_PROJECT_STAFFING_PLANNED_DATE');
  }
  if ((plannedFrom !== undefined && !isBusinessDate(plannedFrom)) || (plannedTo !== undefined && !isBusinessDate(plannedTo))
    || (plannedFrom && plannedTo && plannedFrom > plannedTo)
    || (plannedOn && (plannedFrom !== undefined || plannedTo !== undefined))) {
    fail(400, 'Informe um intervalo planejado válido ou uma única data planejada.', 'INVALID_PROJECT_STAFFING_PLANNED_WINDOW');
  }
  const filters = Object.fromEntries(Object.entries({ plannedOn, plannedFrom, plannedTo }).filter(([, value]) => value !== undefined));
  return { dates: [plannedOn ?? plannedFrom ?? null, plannedOn ?? plannedTo ?? null], filters };
}

export async function listProjectStaffing(db, actor, projectId, { status, limit, cursor, ...selection } = {}) {
  const scope = scoped(actor, projectId);
  if (status !== undefined && !['ALLOCATED', 'RELEASED'].includes(status)) {
    fail(400, 'Informe uma situação válida para consultar as alocações.', 'INVALID_PROJECT_STAFFING_STATUS');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? pageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 alocações.', 'INVALID_PROJECT_STAFFING_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor de alocação deste projeto.', 'INVALID_PROJECT_STAFFING_CURSOR');
  }
  const { dates } = plannedWindow(selection);
  const paged = limit !== undefined || cursor !== undefined;
  await findProject(db, scope);
  const { rows } = await db.query(`WITH anchor AS (
      SELECT created_at, id FROM erp_project_staffing WHERE company_id = $1 AND branch_id = $2 AND project_id = $3 AND id = $8::uuid
    ), filtered AS NOT MATERIALIZED (
      ${projection} AND ${plannedOverlap} AND ($6::text IS NULL OR ${allocationStatus} = $6)
    ), page AS (
      SELECT * FROM filtered WHERE $8::uuid IS NULL OR ("createdAt", id) < (SELECT created_at, id FROM anchor)
      ORDER BY "createdAt" DESC, id DESC LIMIT $7
    ) SELECT page.*, ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound",
      CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM filtered) END AS total
    FROM (SELECT 1) meta LEFT JOIN page ON true ORDER BY "createdAt" DESC, id DESC`,
  [...scope, ...dates, status ?? null, size + 1, cursor ?? null, paged]);
  if (!rows[0].cursorFound) fail(400, 'Informe um cursor de alocação deste projeto.', 'INVALID_PROJECT_STAFFING_CURSOR');
  const allocations = rows[0].id === null ? [] : rows.slice(0, size).map(({ cursorFound, total, ...row }) => row);
  const truncated = rows.length > size;
  return { allocations, truncated, ...(paged ? { total: rows[0].total, nextCursor: truncated ? allocations.at(-1).id : null } : {}) };
}

export async function exportProjectStaffingSummary(db, actor, projectId, selection = {}) {
  const keys = scoped(actor, projectId);
  const { dates, filters } = plannedWindow(selection);
  const { rows: [result] } = await db.query(`WITH positions AS (
      SELECT position.title AS "positionTitle",
        (count(*) FILTER (WHERE release.staffing_id IS NULL))::text AS "allocatedCount",
        (count(*) FILTER (WHERE release.staffing_id IS NOT NULL))::text AS "releasedCount",
        coalesce(sum(staffing.weekly_minutes) FILTER (WHERE release.staffing_id IS NULL), 0)::text AS "allocatedWeeklyMinutes"
      FROM erp_project_staffing staffing
      JOIN erp_hr_assignment assignment ON assignment.id = staffing.assignment_id
        AND assignment.company_id = staffing.company_id AND assignment.branch_id = staffing.branch_id
      JOIN erp_hr_position position ON position.id = assignment.position_id
        AND position.company_id = assignment.company_id AND position.branch_id = assignment.branch_id
      LEFT JOIN erp_project_staffing_release release ON release.staffing_id = staffing.id
      WHERE staffing.company_id = $1 AND staffing.branch_id = $2 AND staffing.project_id = $3 AND ${plannedOverlap}
      GROUP BY position.title
    )
    SELECT project.id AS "projectId", coalesce((SELECT jsonb_agg(positions ORDER BY "positionTitle") FROM positions), '[]') AS "byPosition"
    FROM erp_project project WHERE project.company_id = $1 AND project.branch_id = $2 AND project.id = $3`, [...keys, ...dates]);
  if (!result) fail(404, 'Projeto não encontrado.', 'PROJECT_NOT_FOUND');
  return { schemaVersion: 1, ...result, ...(Object.keys(filters).length ? { filters } : {}) };
}

const availablePerson = `NOT EXISTS (SELECT 1 FROM erp_project_staffing staffing
  LEFT JOIN erp_project_staffing_release release ON release.staffing_id = staffing.id
  WHERE staffing.company_id = collaborator.company_id AND staffing.branch_id = collaborator.branch_id
    AND staffing.collaborator_id = collaborator.id AND staffing.starts_on <= $4 AND staffing.ends_on >= $3 AND release.staffing_id IS NULL)`;

export async function listProjectStaffingCandidates(db, actor, projectId, filter = {}) {
  const scope = scoped(actor, projectId, ['project_manager']);
  const dates = period(filter);
  const project = await findProject(db, scope);
  if (dates[1] > project.dueDate) fail(409, 'A alocação não pode se estender após o prazo do projeto.', 'PROJECT_STAFFING_DEADLINE');
  const { rows } = await db.query(`SELECT collaborator.id, collaborator.code, collaborator.name
    FROM erp_hr_collaborator collaborator
    WHERE collaborator.company_id = $1 AND collaborator.branch_id = $2
      AND EXISTS (SELECT 1 FROM erp_hr_assignment assignment WHERE assignment.company_id = $1 AND assignment.branch_id = $2
        AND assignment.collaborator_id = collaborator.id AND assignment.starts_on <= $3 AND (assignment.ends_on IS NULL OR assignment.ends_on > $4))
      AND ${availablePerson}
    ORDER BY collaborator.name, collaborator.code, collaborator.id LIMIT $5`, [...scope.slice(0, 2), ...dates, pageSize + 1]);
  return { collaborators: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createProjectStaffing(client, actor, projectId, input = {}) {
  const scope = scoped(actor, projectId, ['project_manager']);
  const [startsOn, endsOn] = period(input);
  const { collaboratorId, weeklyMinutes } = input;
  if (typeof collaboratorId !== 'string' || !uuid.test(collaboratorId) || !Number.isInteger(weeklyMinutes) || weeklyMinutes < 1 || weeklyMinutes > 2400) {
    fail(400, 'Informe o colaborador e uma carga de 1 a 2400 minutos semanais.', 'INVALID_PROJECT_STAFFING_INPUT');
  }
  const reason = justification(input.reason);
  const project = await findProject(client, scope);
  if (endsOn > project.dueDate) fail(409, 'A alocação não pode se estender após o prazo do projeto.', 'PROJECT_STAFFING_DEADLINE');
  // Use the same collaborator lock as HR assignments and serialize concurrent placements across projects.
  const personScope = [...scope.slice(0, 2), collaboratorId];
  const { rowCount } = await client.query(`SELECT id FROM erp_hr_collaborator
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, personScope);
  if (!rowCount) fail(404, 'Colaborador não encontrado nesta filial.', 'PROJECT_STAFFING_COLLABORATOR_NOT_FOUND');
  const { rows: [assignment] } = await client.query(`SELECT id FROM erp_hr_assignment
    WHERE company_id = $1 AND branch_id = $2 AND collaborator_id = $3 AND starts_on <= $4 AND (ends_on IS NULL OR ends_on > $5)
    ORDER BY starts_on DESC, id DESC LIMIT 1`, [...personScope, startsOn, endsOn]);
  if (!assignment) fail(409, 'A atribuição de RH deve cobrir todo o período da alocação.', 'PROJECT_STAFFING_INACTIVE_COLLABORATOR');
  const { rows: [availability] } = await client.query(`SELECT ${availablePerson} AS available FROM erp_hr_collaborator collaborator
    WHERE collaborator.company_id = $1 AND collaborator.branch_id = $2 AND collaborator.id = $5`,
  [...scope.slice(0, 2), startsOn, endsOn, collaboratorId]);
  if (!availability.available) fail(409, 'O colaborador já está alocado em parte deste período.', 'PROJECT_STAFFING_OVERLAP');
  const id = randomUUID();
  await client.query(`INSERT INTO erp_project_staffing (id, company_id, branch_id, project_id, collaborator_id,
    assignment_id, starts_on, ends_on, weekly_minutes, reason, created_by) VALUES ($4,$1,$2,$3,$5,$6,$7,$8,$9,$10,$11)`,
  [...scope, id, collaboratorId, assignment.id, startsOn, endsOn, weeklyMinutes, reason, actor.id]);
  return getAllocation(client, scope, id);
}

export async function releaseProjectStaffing(client, actor, projectId, allocationId, { reason } = {}) {
  const scope = scoped(actor, projectId, ['project_manager']);
  if (typeof allocationId !== 'string' || !uuid.test(allocationId)) fail(404, 'Alocação não encontrada neste projeto.', 'PROJECT_STAFFING_NOT_FOUND');
  const explanation = justification(reason);
  const allocation = await getAllocation(client, scope, allocationId);
  const personScope = [...scope.slice(0, 2), allocation.collaboratorId];
  await client.query(`SELECT id FROM erp_hr_collaborator WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, personScope);
  const { rowCount } = await client.query(`INSERT INTO erp_project_staffing_release (staffing_id, released_by, reason)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [allocationId, actor.id, explanation]);
  if (!rowCount) fail(409, 'A alocação já foi liberada.', 'PROJECT_STAFFING_ALREADY_RELEASED');
  return getAllocation(client, scope, allocationId);
}
