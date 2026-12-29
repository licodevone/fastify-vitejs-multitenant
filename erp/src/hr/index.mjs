import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const codeFormat = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;

function authorize(actor, write = false) {
  if (actor?.role !== 'hr_manager' && (write || actor?.role !== 'hr_reader')) {
    fail(403, 'Perfil sem acesso a esta operação de RH.', 'HR_ACCESS_DENIED');
  }
}

function allowFields(payload, allowed) {
  if (Object.keys(payload).some(key => !allowed.includes(key))) {
    fail(400, 'Use somente os campos previstos para esta operação de RH.', 'HR_UNSUPPORTED_FIELDS');
  }
}

function label(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_HR_FIELD');
  }
  return value.trim().normalize('NFC');
}

function id(value) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(404, 'Registro de RH não encontrado.', 'HR_RECORD_NOT_FOUND');
  return value;
}

function requiredDate(value) {
  if (!isBusinessDate(value)) fail(400, 'Informe uma data válida no formato AAAA-MM-DD.', 'INVALID_HR_DATE');
  return value;
}

function iso(value) { return value === null ? null : new Date(value).toISOString(); }

function today() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function teamRow(row) {
  return { id: row.id, name: row.name, createdBy: row.created_by, createdAt: iso(row.created_at) };
}

function positionRow(row) {
  return {
    id: row.id, teamId: row.team_id, title: row.title, supervisorPositionId: row.supervisor_position_id,
    createdBy: row.created_by, createdAt: iso(row.created_at),
  };
}

function assignmentRow(row, asOf) {
  const status = row.starts_text > asOf ? 'SCHEDULED' : row.ends_text && row.ends_text <= asOf ? 'ENDED' : 'ACTIVE';
  return {
    id: row.id, positionId: row.position_id, startsOn: row.starts_text, endsOn: row.ends_text, status,
    createdBy: row.created_by, createdAt: iso(row.created_at), endedBy: row.ended_by, endedAt: iso(row.ended_at), endReason: row.end_reason,
  };
}

function collaboratorRow(row, assignments, asOf) {
  return {
    id: row.id, code: row.code, name: row.name, createdBy: row.created_by, createdAt: iso(row.created_at),
    assignments: assignments.map(assignment => assignmentRow(assignment, asOf)),
  };
}

const dates = `to_char(starts_on, 'YYYY-MM-DD') AS starts_text, to_char(ends_on, 'YYYY-MM-DD') AS ends_text`;
const collaboratorAssignments = `ARRAY(SELECT to_jsonb(entry) FROM (
  SELECT *, ${dates} FROM erp_hr_assignment assignment
  WHERE assignment.company_id = collaborator.company_id AND assignment.branch_id = collaborator.branch_id
    AND assignment.collaborator_id = collaborator.id ORDER BY starts_on DESC, id DESC
) entry)`;
const registryPageSize = 100;
const lists = `WITH anchor AS (
    SELECT code, id FROM erp_hr_collaborator WHERE company_id = $1 AND branch_id = $2 AND id = $9::uuid
  ), filtered AS NOT MATERIALIZED (
    SELECT collaborator.* FROM erp_hr_collaborator collaborator
    LEFT JOIN LATERAL (
      SELECT position.team_id, position.id AS position_id
      FROM erp_hr_assignment assignment
      JOIN erp_hr_position position ON (position.company_id, position.branch_id, position.id) =
        (assignment.company_id, assignment.branch_id, assignment.position_id)
      WHERE ($6::text IS NOT NULL OR $7::uuid IS NOT NULL OR $11::uuid IS NOT NULL)
        AND (assignment.company_id, assignment.branch_id, assignment.collaborator_id) =
          (collaborator.company_id, collaborator.branch_id, collaborator.id)
        AND assignment.starts_on <= $5::date AND (assignment.ends_on IS NULL OR assignment.ends_on > $5::date)
      ORDER BY assignment.starts_on DESC, assignment.id DESC LIMIT 1
    ) active_assignment ON true
    WHERE collaborator.company_id = $1 AND collaborator.branch_id = $2
      AND ($3::text IS NULL OR collaborator.code = $3) AND ($4::text IS NULL OR strpos(lower(collaborator.name), lower($4)) > 0)
      AND ($6::text IS NULL OR (active_assignment.team_id IS NOT NULL) = ($6 = 'ASSIGNED'))
      AND ($7::uuid IS NULL OR active_assignment.team_id = $7)
      AND ($11::uuid IS NULL OR active_assignment.position_id = $11)
  ), page AS (
    SELECT * FROM filtered WHERE $9::uuid IS NULL OR (code, id) > (SELECT code, id FROM anchor)
    ORDER BY code, id LIMIT $8
  ) SELECT
    ARRAY(SELECT to_jsonb(team) FROM erp_hr_team team WHERE company_id = $1 AND branch_id = $2 ORDER BY lower(name), id) AS teams,
    ARRAY(SELECT to_jsonb(position) FROM erp_hr_position position WHERE company_id = $1 AND branch_id = $2 ORDER BY lower(title), id) AS positions,
    ARRAY(SELECT to_jsonb(collaborator) || jsonb_build_object('assignments', ${collaboratorAssignments})
      FROM page collaborator ORDER BY collaborator.code, collaborator.id) AS collaborators,
    CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
    ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS "cursorFound"`;

export async function listHrRegistry(db, actor, { code, name, assignmentStatus, teamId, positionId, asOf: referenceDate, limit, cursor } = {}) {
  authorize(actor);
  const selectedCode = code === undefined ? null : label(code, 32, 'o código interno').toUpperCase();
  if (selectedCode !== null && !codeFormat.test(selectedCode)) fail(400, 'Informe um código interno válido.', 'INVALID_HR_CODE');
  const selectedName = name === undefined ? null : label(name, 160, 'o trecho do nome profissional');
  if (assignmentStatus !== undefined && !['ASSIGNED', 'UNASSIGNED'].includes(assignmentStatus)) {
    fail(400, 'Informe uma situação de atribuição válida.', 'INVALID_HR_REGISTRY_ASSIGNMENT_STATUS');
  }
  if (teamId !== undefined && (typeof teamId !== 'string' || teamId.length !== 36 || !uuid.test(teamId))) {
    fail(400, 'Informe um identificador de equipe válido.', 'INVALID_HR_REGISTRY_TEAM');
  }
  if (positionId !== undefined && (typeof positionId !== 'string' || positionId.length !== 36 || !uuid.test(positionId))) {
    fail(400, 'Informe um identificador de posição válido.', 'INVALID_HR_REGISTRY_POSITION');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? registryPageSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > registryPageSize) {
    fail(400, 'Informe um limite entre 1 e 100 colaboradores.', 'INVALID_HR_REGISTRY_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Use um cursor de colaborador desta filial.', 'INVALID_HR_REGISTRY_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const asOf = referenceDate === undefined ? today() : requiredDate(referenceDate);
  const { rows: [result] } = await db.query(lists, [
    actor.companyId, actor.branchId, selectedCode, selectedName, asOf, assignmentStatus ?? null, teamId ?? null,
    paged ? size + 1 : size, cursor ?? null, paged, positionId ?? null,
  ]);
  if (!result.cursorFound) fail(400, 'Use um cursor de colaborador desta filial.', 'INVALID_HR_REGISTRY_CURSOR');
  const collaborators = result.collaborators.slice(0, size).map(row => collaboratorRow(row, row.assignments, asOf));
  const nextCursor = result.collaborators.length > size ? collaborators.at(-1).id : null;
  return { asOf, teams: result.teams.map(teamRow), positions: result.positions.map(positionRow),
    collaborators, ...(paged ? { total: result.total, nextCursor } : {}) };
}

export async function exportHrCollaborator(db, actor, collaboratorId, { asOf: referenceDate } = {}) {
  authorize(actor);
  const asOf = referenceDate === undefined ? today() : requiredDate(referenceDate);
  const { rows: [record] } = await db.query(`SELECT collaborator.*, ${collaboratorAssignments} AS assignments
    FROM erp_hr_collaborator collaborator WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
  [actor.companyId, actor.branchId, id(collaboratorId)]);
  if (!record) fail(404, 'Colaborador não encontrado na filial.', 'HR_COLLABORATOR_NOT_FOUND');
  return { schemaVersion: 1, asOf, collaborator: collaboratorRow(record, record.assignments, asOf) };
}

export async function listHrPositions(db, actor, { teamId, title, supervisorPositionId } = {}) {
  authorize(actor);
  if (teamId !== undefined && (typeof teamId !== 'string' || !uuid.test(teamId))) {
    fail(400, 'Informe um identificador de equipe válido.', 'INVALID_HR_POSITION_TEAM');
  }
  if (supervisorPositionId !== undefined && (typeof supervisorPositionId !== 'string'
    || supervisorPositionId.length !== 36 || !uuid.test(supervisorPositionId))) {
    fail(400, 'Informe um identificador de posição superior válido.', 'INVALID_HR_POSITION_SUPERVISOR');
  }
  const search = title === undefined ? null : label(title, 160, 'o trecho do título da posição');
  const { rows: positions } = await db.query(
    `SELECT id, team_id AS "teamId", title, supervisor_position_id AS "supervisorPositionId"
     FROM erp_hr_position
     WHERE company_id = $1 AND branch_id = $2 AND ($3::uuid IS NULL OR team_id = $3)
       AND ($4::text IS NULL OR strpos(lower(title), lower($4)) > 0)
       AND ($5::uuid IS NULL OR supervisor_position_id = $5)
     ORDER BY lower(title), id`, [actor.companyId, actor.branchId, teamId ?? null, search, supervisorPositionId ?? null],
  );
  return { positions };
}

export async function exportHrPositions(db, actor, { teamId, title, supervisorPositionId } = {}) {
  const registry = await listHrPositions(db, actor, { teamId, title, supervisorPositionId });
  return { schemaVersion: 1, filters: { teamId: teamId?.toLowerCase() ?? null,
    ...(title === undefined ? {} : { title: title.trim().normalize('NFC') }),
    ...(supervisorPositionId === undefined ? {} : { supervisorPositionId: supervisorPositionId.toLowerCase() }) }, ...registry };
}

export async function getHrStaffingSummary(db, actor, { teamId: selectedTeamId, asOf: selectedDate, includePlanned, plannedThrough } = {}) {
  authorize(actor);
  if (selectedTeamId !== undefined && (typeof selectedTeamId !== 'string' || !uuid.test(selectedTeamId))) {
    fail(400, 'Informe um identificador de equipe válido.', 'INVALID_HR_STAFFING_TEAM');
  }
  if (includePlanned !== undefined && includePlanned !== '1') {
    fail(400, 'Use includePlanned=1 para consultar posições com atribuições futuras.', 'INVALID_HR_STAFFING_PLANNED_FILTER');
  }
  const asOf = selectedDate === undefined ? today() : requiredDate(selectedDate);
  if (plannedThrough !== undefined && (!isBusinessDate(plannedThrough) || plannedThrough <= asOf)) {
    fail(400, 'Informe uma data final de planejamento posterior à data de referência.', 'INVALID_HR_STAFFING_PLANNED_THROUGH');
  }
  const showPlanned = includePlanned === '1' || plannedThrough !== undefined;
  const { rows } = await db.query(`WITH future_positions AS (
    SELECT position_id, min(starts_on) AS next_start FROM erp_hr_assignment
    WHERE $5::boolean AND company_id = $1 AND branch_id = $2 AND starts_on > $3::date
    GROUP BY position_id
  ) SELECT team.id AS "teamId", team.name,
    count(DISTINCT position.id)::integer AS "positionCount",
    count(DISTINCT position.id) FILTER (WHERE assignment.id IS NOT NULL)::integer AS "positionsWithAssignment",
    (count(DISTINCT position.id) - count(DISTINCT position.id) FILTER (WHERE assignment.id IS NOT NULL))::integer AS "positionsWithoutAssignment",
    count(DISTINCT future.position_id) FILTER (WHERE assignment.id IS NULL)::integer AS "positionsWithoutAssignmentWithFuture",
    count(DISTINCT future.position_id) FILTER (WHERE assignment.id IS NULL AND future.next_start <= $6::date)::integer AS "positionsStartingThrough",
    count(DISTINCT assignment.collaborator_id)::integer AS "assignedCollaborators"
    FROM erp_hr_team team
    LEFT JOIN erp_hr_position position ON (position.company_id, position.branch_id, position.team_id) = (team.company_id, team.branch_id, team.id)
    LEFT JOIN erp_hr_assignment assignment ON (assignment.company_id, assignment.branch_id, assignment.position_id) =
      (position.company_id, position.branch_id, position.id)
      AND assignment.starts_on <= $3::date AND (assignment.ends_on IS NULL OR assignment.ends_on > $3::date)
    LEFT JOIN future_positions future ON future.position_id = position.id
    WHERE team.company_id = $1 AND team.branch_id = $2 AND ($4::uuid IS NULL OR team.id = $4)
    GROUP BY GROUPING SETS ((team.id, team.name), ())
    ORDER BY lower(team.name) NULLS LAST, team.id`, [actor.companyId, actor.branchId, asOf, selectedTeamId ?? null, showPlanned, plannedThrough ?? null]);
  const teams = rows.map(({ positionsWithoutAssignmentWithFuture, positionsStartingThrough, ...row }) => ({
    ...row,
    ...(showPlanned ? { positionsWithoutAssignmentWithFuture,
      positionsWithoutAssignmentWithoutFuture: row.positionsWithoutAssignment - positionsWithoutAssignmentWithFuture } : {}),
    ...(plannedThrough === undefined ? {} : { positionsStartingThrough,
      positionsStartingAfter: positionsWithoutAssignmentWithFuture - positionsStartingThrough }),
  }));
  const { teamId, name, ...totals } = teams.pop();
  return { asOf, teams, totals, ...(plannedThrough === undefined ? {} : { plannedThrough }) };
}

export async function exportHrStaffingSummary(db, actor, { teamId, asOf, includePlanned, plannedThrough } = {}) {
  const report = await getHrStaffingSummary(db, actor, { teamId, asOf, includePlanned, plannedThrough });
  return { schemaVersion: 1, ...report, filters: { teamId: teamId?.toLowerCase() ?? null,
    ...(includePlanned === undefined ? {} : { includePlanned }), ...(plannedThrough === undefined ? {} : { plannedThrough }) } };
}

export async function listHrStaffingHistory(db, actor, { from, to, teamId } = {}) {
  authorize(actor);
  const start = requiredDate(from);
  const end = requiredDate(to);
  const monthIndex = value => Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7));
  if (start > end || monthIndex(end) - monthIndex(start) >= 24) {
    fail(400, 'Informe um intervalo de até 24 competências, com a data inicial anterior ou igual à final.', 'INVALID_HR_STAFFING_HISTORY_RANGE');
  }
  if (teamId !== undefined && (typeof teamId !== 'string' || teamId.length !== 36 || !uuid.test(teamId))) {
    fail(400, 'Informe um identificador de equipe válido.', 'INVALID_HR_STAFFING_TEAM');
  }

  const { rows } = await db.query(`WITH teams AS (
    SELECT id, name FROM erp_hr_team
    WHERE company_id = $1 AND branch_id = $2 AND ($5::uuid IS NULL OR id = $5)
  ), positions AS (
    SELECT position.id
    FROM erp_hr_position position JOIN teams ON teams.id = position.team_id
    WHERE position.company_id = $1 AND position.branch_id = $2
  ), months AS (
    SELECT least((point + interval '1 month' - interval '1 day')::date, $4::date) AS as_of
    FROM generate_series(date_trunc('month', $3::date::timestamp), date_trunc('month', $4::date::timestamp),
      interval '1 month') AS series(point)
  )
  SELECT to_char(months.as_of, 'YYYY-MM-DD') AS "asOf",
    count(DISTINCT position.id)::text AS "positionCount",
    count(DISTINCT assignment.position_id)::text AS "positionsWithAssignment",
    (count(DISTINCT position.id) - count(DISTINCT assignment.position_id))::text AS "positionsWithoutAssignment",
    count(DISTINCT assignment.collaborator_id)::text AS "assignedCollaborators"
  FROM months
  LEFT JOIN positions position ON true
  LEFT JOIN erp_hr_assignment assignment ON assignment.company_id = $1 AND assignment.branch_id = $2
    AND assignment.position_id = position.id AND assignment.starts_on <= months.as_of
    AND (assignment.ends_on IS NULL OR assignment.ends_on > months.as_of)
  WHERE $5::uuid IS NULL OR EXISTS (SELECT 1 FROM teams)
  GROUP BY months.as_of ORDER BY months.as_of`, [actor.companyId, actor.branchId, start, end, teamId ?? null]);
  if (!rows.length) fail(404, 'Equipe não encontrada nesta filial.', 'HR_STAFFING_TEAM_NOT_FOUND');
  return { schemaVersion: 1, filters: { from: start, to: end, teamId: teamId?.toLowerCase() ?? null }, months: rows };
}

export async function compareHrStaffing(db, actor, { from, to, teamId, compareCollaborators } = {}) {
  authorize(actor);
  const start = requiredDate(from);
  const end = requiredDate(to);
  if (start > end) fail(400, 'Informe duas datas de lotação em ordem cronológica.', 'INVALID_HR_STAFFING_COMPARISON_RANGE');
  if (teamId !== undefined && (typeof teamId !== 'string' || teamId.length !== 36 || !uuid.test(teamId))) {
    fail(400, 'Informe um identificador de equipe válido.', 'INVALID_HR_STAFFING_TEAM');
  }
  if (compareCollaborators !== undefined && compareCollaborators !== '1') {
    fail(400, 'Use compareCollaborators=1 para comparar a continuidade das atribuições.', 'INVALID_HR_STAFFING_COLLABORATOR_COMPARISON');
  }
  const comparePeople = compareCollaborators === '1';
  const { rows } = await db.query(`WITH teams AS (
    SELECT id, name FROM erp_hr_team WHERE company_id = $1 AND branch_id = $2 AND ($5::uuid IS NULL OR id = $5)
  ), scoped_positions AS (
    SELECT position.id, position.team_id
    FROM erp_hr_position position JOIN teams ON teams.id = position.team_id
    WHERE position.company_id = $1 AND position.branch_id = $2
  ), assignments AS (
    SELECT position.id AS position_id, position.team_id, assignment.collaborator_id,
      assignment.starts_on <= $3::date AS active_before,
      assignment.ends_on IS NULL OR assignment.ends_on > $4::date AS active_after
    FROM scoped_positions position JOIN erp_hr_assignment assignment ON assignment.position_id = position.id
    WHERE assignment.company_id = $1 AND assignment.branch_id = $2
      AND assignment.starts_on <= $4::date AND (assignment.ends_on IS NULL OR assignment.ends_on > $3::date)
  ), positions AS (
    SELECT position.id, position.team_id,
      count(DISTINCT assignment.collaborator_id) FILTER (WHERE assignment.active_before) AS before_count,
      count(DISTINCT assignment.collaborator_id) FILTER (WHERE assignment.active_after) AS after_count
    FROM scoped_positions position LEFT JOIN assignments assignment ON assignment.position_id = position.id
    GROUP BY position.id, position.team_id
  ), continuity AS (
    SELECT team_id, bool_or(active_before) AS active_before, bool_or(active_after) AS active_after
    FROM assignments WHERE $6::boolean AND (active_before OR active_after)
    GROUP BY GROUPING SETS ((team_id, collaborator_id), (collaborator_id))
  ), compared_collaborators AS (
    SELECT team_id, jsonb_build_object(
      'bothDates', count(*) FILTER (WHERE active_before AND active_after)::text,
      'onlyBefore', count(*) FILTER (WHERE active_before AND NOT active_after)::text,
      'onlyAfter', count(*) FILTER (WHERE active_after AND NOT active_before)::text
    ) AS collaborators
    FROM continuity GROUP BY team_id
  ), compared_positions AS (
    SELECT team.id AS "teamId", team.name,
      count(position.id)::text AS "positionCount",
      count(*) FILTER (WHERE before_count > 0)::text AS "assignedBefore",
      count(*) FILTER (WHERE after_count > 0)::text AS "assignedAfter",
      count(*) FILTER (WHERE before_count = 0 AND after_count > 0)::text AS "gainedAssignments",
      count(*) FILTER (WHERE before_count > 0 AND after_count = 0)::text AS "lostAssignments",
      count(*) FILTER (WHERE before_count > 0 AND after_count > before_count)::text AS "increasedAssignments",
      count(*) FILTER (WHERE after_count > 0 AND after_count < before_count)::text AS "decreasedAssignments",
      count(*) FILTER (WHERE before_count = after_count)::text AS "unchangedCount"
    FROM teams team LEFT JOIN positions position ON position.team_id = team.id
    GROUP BY GROUPING SETS ((team.id, team.name), ())
  )
  SELECT compared_positions.*, compared_collaborators.collaborators FROM compared_positions
  LEFT JOIN compared_collaborators ON compared_collaborators.team_id IS NOT DISTINCT FROM compared_positions."teamId"
  ORDER BY lower(compared_positions.name) NULLS LAST, compared_positions."teamId"`,
  [actor.companyId, actor.branchId, start, end, teamId ?? null, comparePeople]);
  const report = rows.map(({ collaborators, ...row }) => comparePeople
    ? { ...row, collaborators: collaborators ?? { bothDates: '0', onlyBefore: '0', onlyAfter: '0' } } : row);
  const { teamId: _, name, ...totals } = report.pop();
  if (teamId !== undefined && !report.length) fail(404, 'Equipe não encontrada nesta filial.', 'HR_STAFFING_TEAM_NOT_FOUND');
  return { schemaVersion: 1, filters: { from: start, to: end, teamId: teamId?.toLowerCase() ?? null,
    ...(comparePeople ? { compareCollaborators } : {}) }, teams: report, totals };
}

export async function listHrStaffingMovements(db, actor, { from, to, teamId, monthly, transferRoutes } = {}) {
  authorize(actor);
  const start = requiredDate(from);
  const end = requiredDate(to);
  if (start > end) fail(400, 'A data inicial deve ser anterior ou igual à final.', 'INVALID_HR_MOVEMENT_RANGE');
  if (monthly !== undefined && monthly !== '1') {
    fail(400, 'Use monthly=1 para resumir as movimentações por mês.', 'INVALID_HR_MOVEMENT_MONTHLY');
  }
  if (transferRoutes !== undefined && transferRoutes !== '1') {
    fail(400, 'Use transferRoutes=1 para detalhar origem e destino das transferências.', 'INVALID_HR_TRANSFER_ROUTES');
  }
  if (teamId !== undefined && (typeof teamId !== 'string' || teamId.length !== 36 || !uuid.test(teamId))) {
    fail(400, 'Informe um identificador de equipe válido.', 'INVALID_HR_STAFFING_TEAM');
  }
  const { rows } = await db.query(`WITH timeline AS (
    SELECT position.team_id, assignment.starts_on, assignment.ends_on,
      lag(assignment.ends_on) OVER history AS previous_end,
      lag(position.team_id) OVER history AS previous_team,
      lead(assignment.starts_on) OVER history AS next_start,
      lead(position.team_id) OVER history AS next_team
    FROM erp_hr_assignment assignment
    JOIN erp_hr_position position ON (position.company_id, position.branch_id, position.id) =
      (assignment.company_id, assignment.branch_id, assignment.position_id)
    WHERE assignment.company_id = $1 AND assignment.branch_id = $2
    WINDOW history AS (PARTITION BY assignment.collaborator_id ORDER BY assignment.starts_on, assignment.id)
  ), movements AS (
    SELECT team_id, previous_team AS origin_team_id, starts_on AS effective_on, CASE WHEN previous_end IS DISTINCT FROM starts_on THEN 'START'
      WHEN previous_team = team_id THEN 'INTERNAL_TRANSFER' ELSE 'TRANSFER_IN' END AS kind
    FROM timeline WHERE starts_on BETWEEN $3::date AND $4::date
    UNION ALL
    SELECT team_id, NULL::uuid, ends_on, CASE WHEN next_start IS DISTINCT FROM ends_on THEN 'END' ELSE 'TRANSFER_OUT' END
    FROM timeline WHERE ends_on BETWEEN $3::date AND $4::date
      AND (next_start IS DISTINCT FROM ends_on OR next_team IS DISTINCT FROM team_id)
  ), scoped AS (
    SELECT team.id, team.name, kind, to_char(effective_on, 'YYYY-MM') AS month
    FROM movements JOIN erp_hr_team team ON team.id = movements.team_id
    WHERE team.company_id = $1 AND team.branch_id = $2 AND ($5::uuid IS NULL OR team.id = $5)
  ), route_counts AS (
    SELECT origin.id AS "originTeamId", origin.name AS "originName",
      destination.id AS "destinationTeamId", destination.name AS "destinationName", count(*)::text AS count
    FROM movements
    JOIN erp_hr_team origin ON (origin.company_id, origin.branch_id, origin.id) = ($1, $2, origin_team_id)
    JOIN erp_hr_team destination ON (destination.company_id, destination.branch_id, destination.id) = ($1, $2, team_id)
    WHERE $7::boolean AND kind IN ('TRANSFER_IN', 'INTERNAL_TRANSFER')
      AND ($5::uuid IS NULL OR origin.id = $5 OR destination.id = $5)
    GROUP BY origin.id, origin.name, destination.id, destination.name
  ), totals AS (
    SELECT id AS "teamId", name, month,
      (count(*) FILTER (WHERE kind = 'START'))::text AS "starts",
      (count(*) FILTER (WHERE kind = 'END'))::text AS "ends",
      (count(*) FILTER (WHERE kind = 'TRANSFER_IN'))::text AS "transfersIn",
      (count(*) FILTER (WHERE kind = 'TRANSFER_OUT'))::text AS "transfersOut",
      (count(*) FILTER (WHERE kind = 'INTERNAL_TRANSFER'))::text AS "internalTransfers"
    FROM scoped GROUP BY GROUPING SETS ((id, name), (), (month))
    HAVING GROUPING(month) = 1 OR $6::boolean
  )
  SELECT totals.*, CASE WHEN $7::boolean AND "teamId" IS NULL AND month IS NULL THEN (
    SELECT coalesce(jsonb_agg(route_counts ORDER BY lower("originName"), "originTeamId",
      lower("destinationName"), "destinationTeamId"), '[]'::jsonb) FROM route_counts
  ) END AS routes
  FROM totals ORDER BY month NULLS FIRST, lower(name) NULLS LAST, "teamId"`,
  [actor.companyId, actor.branchId, start, end, teamId ?? null, monthly === '1', transferRoutes === '1']);
  const teams = [];
  const months = [];
  let totals;
  let routes;
  for (const { teamId: id, name, month, routes: routeDetails, ...counts } of rows) {
    if (month !== null) months.push({ month, ...counts });
    else if (id !== null) teams.push({ teamId: id, name, ...counts });
    else {
      totals = counts;
      routes = routeDetails;
    }
  }
  return { schemaVersion: 1, filters: { from: start, to: end, teamId: teamId?.toLowerCase() ?? null,
    ...(monthly === '1' ? { monthly } : {}), ...(transferRoutes === '1' ? { transferRoutes } : {}) },
    teams, totals, ...(monthly === '1' ? { months } : {}), ...(transferRoutes === '1' ? { routes } : {}) };
}

export async function createHrTeam(client, actor, payload) {
  authorize(actor, true);
  allowFields(payload, ['name']);
  const { rows: [team] } = await client.query(
    `INSERT INTO erp_hr_team (id, company_id, branch_id, name, created_by)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING *`,
    [randomUUID(), actor.companyId, actor.branchId, label(payload.name, 120, 'o nome da equipe'), actor.id],
  );
  if (!team) fail(409, 'Já existe uma equipe com esse nome na filial.', 'HR_TEAM_DUPLICATE');
  return teamRow(team);
}

export async function createHrPosition(client, actor, payload) {
  authorize(actor, true);
  allowFields(payload, ['teamId', 'title', 'supervisorPositionId']);
  const { teamId, title, supervisorPositionId } = payload;
  const { rows: [position] } = await client.query(
    `INSERT INTO erp_hr_position (id, company_id, branch_id, team_id, title, supervisor_position_id, created_by)
     SELECT $1, team.company_id, team.branch_id, team.id, $5, supervisor.id, $7
     FROM erp_hr_team team
     LEFT JOIN erp_hr_position supervisor
       ON supervisor.company_id = team.company_id AND supervisor.branch_id = team.branch_id AND supervisor.id = $6
     WHERE team.company_id = $2 AND team.branch_id = $3 AND team.id = $4 AND ($6::uuid IS NULL OR supervisor.id IS NOT NULL)
     RETURNING *`,
    [randomUUID(), actor.companyId, actor.branchId, id(teamId), label(title, 120, 'o título'),
      supervisorPositionId === undefined ? null : id(supervisorPositionId), actor.id],
  );
  if (!position) fail(404, 'Equipe ou posição de supervisão não encontrada na filial.', 'HR_ORGANIZATION_NOT_FOUND');
  return positionRow(position);
}

async function ensurePosition(client, actor, positionId) {
  id(positionId);
  const result = await client.query(
    'SELECT id FROM erp_hr_position WHERE company_id = $1 AND branch_id = $2 AND id = $3',
    [actor.companyId, actor.branchId, positionId],
  );
  if (!result.rowCount) fail(404, 'Posição não encontrada na filial.', 'HR_POSITION_NOT_FOUND');
}

async function appendAssignment(client, actor, personId, positionId, start) {
  const { rows: [assignment] } = await client.query(
    `INSERT INTO erp_hr_assignment (id, company_id, branch_id, collaborator_id, position_id, starts_on, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *, ${dates}`,
    [randomUUID(), actor.companyId, actor.branchId, personId, positionId, start, actor.id],
  );
  return assignment;
}

export async function createHrCollaborator(client, actor, payload) {
  authorize(actor, true);
  allowFields(payload, ['code', 'name', 'positionId', 'startsOn']);
  const { code, name, positionId, startsOn } = payload;
  if (typeof code !== 'string' || !codeFormat.test(code)) fail(400, 'Informe um código interno válido.', 'INVALID_HR_CODE');
  const start = requiredDate(startsOn);
  await ensurePosition(client, actor, positionId);
  const { rows: [collaborator] } = await client.query(
    `INSERT INTO erp_hr_collaborator (id, company_id, branch_id, code, name, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING *`,
    [randomUUID(), actor.companyId, actor.branchId, code, label(name, 160, 'o nome profissional'), actor.id],
  );
  if (!collaborator) fail(409, 'O código interno já existe na filial.', 'HR_COLLABORATOR_DUPLICATE');
  const assignment = await appendAssignment(client, actor, collaborator.id, positionId, start);
  return collaboratorRow(collaborator, [assignment], today());
}

export async function changeHrAssignment(client, actor, collaboratorId, action, payload) {
  authorize(actor, true);
  if (!['transfer', 'end'].includes(action)) fail(400, 'Ação de lotação inválida.', 'INVALID_HR_ACTION');
  allowFields(payload, action === 'transfer' ? ['positionId', 'effectiveOn', 'reason'] : ['effectiveOn', 'reason']);
  const changeDate = requiredDate(payload.effectiveOn);
  const reason = label(payload.reason, 200, 'o motivo profissional');
  const scope = [actor.companyId, actor.branchId, id(collaboratorId)];
  const { rows: [person] } = await client.query(
    'SELECT * FROM erp_hr_collaborator WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', scope,
  );
  if (!person) fail(404, 'Colaborador não encontrado na filial.', 'HR_COLLABORATOR_NOT_FOUND');
  const { rows: [current] } = await client.query(
    `SELECT *, ${dates} FROM erp_hr_assignment
     WHERE company_id = $1 AND branch_id = $2 AND collaborator_id = $3 AND ends_on IS NULL`, scope,
  );
  if (!current) fail(409, 'O colaborador não tem lotação em aberto.', 'HR_ASSIGNMENT_CLOSED');
  if (changeDate <= current.starts_text) fail(409, 'A mudança precisa ocorrer após o início da lotação anterior.', 'HR_ASSIGNMENT_DATE_ORDER');
  if (action === 'transfer') {
    await ensurePosition(client, actor, payload.positionId);
    if (payload.positionId === current.position_id) fail(409, 'Selecione uma posição diferente.', 'HR_ASSIGNMENT_SAME_POSITION');
  }
  await client.query(
    `UPDATE erp_hr_assignment SET ends_on = $4, ended_by = $5, ended_at = clock_timestamp(), end_reason = $6
     WHERE company_id = $1 AND branch_id = $2 AND collaborator_id = $3 AND ends_on IS NULL`, [...scope, changeDate, actor.id, reason],
  );
  if (action === 'transfer') await appendAssignment(client, actor, person.id, payload.positionId, changeDate);
  const { rows } = await client.query(
    `SELECT *, ${dates} FROM erp_hr_assignment WHERE company_id = $1 AND branch_id = $2 AND collaborator_id = $3
     ORDER BY starts_on DESC, id DESC`, scope,
  );
  return collaboratorRow(person, rows, today());
}
