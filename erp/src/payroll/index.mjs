import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { isBusinessDate } from '../platform/business-date.mjs';

const preparer = 'payroll_preparer';
const officer = 'payroll_officer';
const roles = new Set([preparer, officer]);
const units = new Set(['hours', 'days', 'units']);
const inputStatuses = new Set(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED']);
const statusBlockers = { DRAFT: 'DRAFT_INPUTS', SUBMITTED: 'SUBMITTED_INPUTS', REJECTED: 'REJECTED_INPUTS' };
const invalidAssignmentBlocker = 'INVALID_ASSIGNMENTS';
const blockerCodes = [...Object.values(statusBlockers), invalidAssignmentBlocker];
const actions = {
  revise: [['version', 'eventDate', 'quantity'], ['note']],
  submit: [['version'], []],
  review: [['version', 'decision', 'reason'], []],
};
const periodFormat = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/;
const dateFormat = /^[1-9]\d{3}-\d{2}-\d{2}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const codes = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const references = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;
const collaboratorCodes = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;
const quantities = /^(?:0|[1-9]\d{0,5})(?:\.\d{1,4})?$/;
const pageSize = 100;
const categoryFields = 'code, name, unit, created_by AS "createdBy", created_at AS "createdAt"';
const validAssignment = '(assignment.starts_on <= revision.event_date AND (assignment.ends_on IS NULL OR assignment.ends_on > revision.event_date))';
const inputFields = `entry.id, to_char(entry.period, 'YYYY-MM') AS period, entry.collaborator_id AS "collaboratorId",
  entry.assignment_id AS "assignmentId", entry.category_code AS "categoryCode", entry.reference, entry.owner_id AS "ownerId",
  category.name AS "categoryName", category.unit, worker.code AS "collaboratorCode", job.title AS "positionTitle",
  to_char(revision.event_date, 'YYYY-MM-DD') AS "eventDate", trim_scale(revision.quantity)::text AS quantity,
  revision.note, revision.status, revision.version, revision.action, revision.acted_by AS "actedBy",
  revision.acted_at AS "actedAt", revision.review_reason AS "reviewReason",
  ${validAssignment} AS "assignmentValid"`;
const lookupTables = `JOIN erp_payroll_category category ON category.company_id = entry.company_id
      AND category.branch_id = entry.branch_id AND category.code = entry.category_code
   JOIN erp_hr_assignment assignment ON assignment.id = entry.assignment_id
   JOIN erp_hr_collaborator worker ON worker.id = entry.collaborator_id
   JOIN erp_hr_position job ON job.id = assignment.position_id`;
const latestRevisionAt = cutoff => `JOIN LATERAL (
      SELECT * FROM erp_payroll_revision stored WHERE stored.input_id = entry.id
      ${cutoff ? `AND (${cutoff} IS NULL OR stored.acted_at < ${cutoff})` : ''}
      ORDER BY version DESC LIMIT 1
   ) revision ON true`;
const latestRevision = latestRevisionAt();

function requireRead(actor) {
  if (!roles.has(actor.role)) fail(403, 'Perfil sem acesso aos registros de folha.', 'PAYROLL_ACCESS_DENIED');
}

function shape(input, required, optional = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || required.some(key => !Object.hasOwn(input, key))
    || Object.keys(input).some(key => !required.includes(key) && !optional.includes(key))) {
    fail(400, 'Use somente os campos previstos nos apontamentos internos.', 'INVALID_PAYROLL_INPUT');
  }
}

function text(value, field, max) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > max || /[\u0000-\u001F\u007F]/.test(normalized)) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_PAYROLL_INPUT');
  }
  return normalized;
}

function month(value) {
  if (typeof value !== 'string' || !periodFormat.test(value)) fail(400, 'Informe a competência no formato AAAA-MM.', 'INVALID_PAYROLL_PERIOD');
  return `${value}-01`;
}

function id(value, statusCode = 400, errorCode = 'INVALID_PAYROLL_ID') {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(statusCode, 'Identificador de folha inválido.', errorCode);
  return value;
}

function code(value) {
  if (typeof value !== 'string' || !codes.test(value)) fail(400, 'Código de categoria inválido.', 'INVALID_PAYROLL_CATEGORY');
  return value;
}

function validateEventWindow(eventFrom, eventTo) {
  if ((eventFrom !== undefined && !isBusinessDate(eventFrom)) || (eventTo !== undefined && !isBusinessDate(eventTo))
    || (eventFrom && eventTo && eventFrom > eventTo)) {
    fail(400, 'Informe um intervalo válido de datas dos movimentos.', 'INVALID_PAYROLL_EVENT_WINDOW');
  }
}

function validatedEvent(input, period, unit) {
  const { eventDate, quantity } = input;
  if (typeof eventDate !== 'string' || !dateFormat.test(eventDate) || !eventDate.startsWith(period + '-')
    || !Number.isFinite(Date.parse(eventDate)) || new Date(eventDate).toISOString().slice(0, 10) !== eventDate) {
    fail(400, 'A data do apontamento deve ser válida e pertencer à competência.', 'INVALID_PAYROLL_DATE');
  }
  if (typeof quantity !== 'string' || !quantities.test(quantity) || !/[1-9]/.test(quantity)
      || (unit === 'units' && quantity.includes('.'))) {
    fail(400, 'Informe uma quantidade textual positiva. A unidade simples exige inteiro; horas e dias admitem até quatro casas.', 'INVALID_PAYROLL_QUANTITY');
  }
  return { eventDate, quantity, note: input.note == null ? null : text(input.note, 'a observação', 400) };
}

async function requireAssignment(client, actor, assignmentId, collaboratorId, eventDate) {
  const exists = await client.query(
    `SELECT id FROM erp_hr_assignment WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND collaborator_id = $4
       AND starts_on <= $5 AND (ends_on IS NULL OR ends_on > $5) FOR SHARE`,
    [actor.companyId, actor.branchId, assignmentId, collaboratorId, eventDate],
  );
  if (!exists.rowCount) fail(409, 'Confirme o vínculo do colaborador na filial e na data apontada.', 'PAYROLL_ASSIGNMENT_MISMATCH');
}

function paginated(rows, name, cursorKey = 'id') {
  return { [name]: rows.slice(0, pageSize), nextCursor: rows.length > pageSize ? rows[pageSize - 1][cursorKey] : null };
}

function summarizeBlockers(counts) {
  return blockerCodes.flatMap(code => counts[code] ? [{ code, count: counts[code] }] : []);
}

export async function listPayrollCategories(db, actor) {
  requireRead(actor);
  const { rows } = await db.query(
    `SELECT ${categoryFields} FROM erp_payroll_category WHERE company_id = $1 AND branch_id = $2 ORDER BY code`,
    [actor.companyId, actor.branchId],
  );
  return { categories: rows };
}

export async function exportPayrollCategories(db, actor) {
  const { categories } = await listPayrollCategories(db, actor);
  return { schemaVersion: 1, categories: categories.map(({ code, name, unit }) => ({ code, name, unit })) };
}

export async function createPayrollCategory(client, actor, input) {
  if (actor.role !== officer) fail(403, 'Somente a revisão de folha pode cadastrar categorias.', 'PAYROLL_ACCESS_DENIED');
  shape(input, ['code', 'name', 'unit']);
  if (!units.has(input.unit)) fail(400, 'Selecione a unidade da categoria.', 'INVALID_PAYROLL_UNIT');
  const { rows: [category] } = await client.query(
    `INSERT INTO erp_payroll_category (company_id, branch_id, code, name, unit, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING ${categoryFields}`,
    [actor.companyId, actor.branchId, code(input.code), text(input.name, 'o nome', 120), input.unit, actor.id],
  );
  if (!category) fail(409, 'Já existe uma categoria com esse código na filial.', 'DUPLICATE_PAYROLL_CATEGORY');
  return category;
}

function readCollaboratorCode(value) {
  if (value === undefined) return null;
  const workerCode = text(value, 'o código completo do colaborador', 32).toUpperCase();
  if (!collaboratorCodes.test(workerCode)) fail(400, 'Informe um código de colaborador válido.', 'INVALID_PAYROLL_SEARCH');
  return workerCode;
}

export async function listPayrollAssignments(db, actor, { period, collaboratorCode, cursor = null } = {}) {
  requireRead(actor);
  const periodStart = month(period);
  const workerCode = readCollaboratorCode(collaboratorCode);
  const { rows } = await db.query(
    `SELECT assignment.id AS "assignmentId", worker.id AS "collaboratorId", worker.code AS "collaboratorCode",
       job.title AS "positionTitle", to_char(assignment.starts_on, 'YYYY-MM-DD') AS "startsOn",
       to_char(assignment.ends_on, 'YYYY-MM-DD') AS "endsOn"
     FROM erp_hr_assignment assignment JOIN erp_hr_collaborator worker ON worker.id = assignment.collaborator_id
     JOIN erp_hr_position job ON job.id = assignment.position_id
     WHERE assignment.company_id = $1 AND assignment.branch_id = $2
       AND assignment.starts_on < ($3::date + interval '1 month')
       AND (assignment.ends_on IS NULL OR assignment.ends_on > $3)
       AND ($6::text IS NULL OR worker.code = $6)
       AND ($4::uuid IS NULL OR assignment.id > $4) ORDER BY assignment.id LIMIT $5`,
    [actor.companyId, actor.branchId, periodStart, cursor === null ? null : id(cursor, 400, 'INVALID_CURSOR'), pageSize + 1, workerCode],
  );
  return paginated(rows, 'assignments', 'assignmentId');
}

export async function listPayrollInputs(db, actor, {
  period, cursor = null, status, reference, collaboratorCode, assignmentValidity, categoryCode, eventFrom, eventTo,
} = {}) {
  requireRead(actor);
  if (status !== undefined && !inputStatuses.has(status)) {
    fail(400, 'Informe uma situação válida para consultar os apontamentos.', 'PAYROLL_INVALID_STATUS');
  }
  if (assignmentValidity !== undefined && !['VALID', 'INVALID'].includes(assignmentValidity)) {
    fail(400, 'Selecione uma situação válida para o vínculo.', 'PAYROLL_INVALID_ASSIGNMENT_VALIDITY');
  }
  validateEventWindow(eventFrom, eventTo);
  const category = categoryCode === undefined ? null : code(categoryCode);
  const inputReference = reference === undefined ? null : text(reference, 'a referência completa', 80);
  const workerCode = readCollaboratorCode(collaboratorCode);
  if (inputReference !== null && !references.test(inputReference)) {
    fail(400, 'Informe uma referência ou um código de colaborador válido.', 'INVALID_PAYROLL_SEARCH');
  }
  const { rows } = await db.query(
    `SELECT ${inputFields} FROM erp_payroll_input entry ${lookupTables} ${latestRevision}
     WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period = $3
       AND ($4::uuid IS NULL OR entry.id > $4) AND ($5::text IS NULL OR revision.status = $5)
       AND ($7::text IS NULL OR entry.reference = $7) AND ($8::text IS NULL OR worker.code = $8)
       AND ($9::boolean IS NULL OR ${validAssignment} = $9)
       AND ($10::text IS NULL OR entry.category_code = $10)
       AND ($11::date IS NULL OR revision.event_date >= $11)
       AND ($12::date IS NULL OR revision.event_date <= $12)
     ORDER BY entry.id LIMIT $6`,
    [actor.companyId, actor.branchId, month(period), cursor === null ? null : id(cursor, 400, 'INVALID_CURSOR'), status ?? null, pageSize + 1,
      inputReference, workerCode, assignmentValidity === undefined ? null : assignmentValidity === 'VALID', category, eventFrom ?? null, eventTo ?? null],
  );
  return paginated(rows, 'inputs');
}

export async function getPayrollInput(db, actor, inputId, { asOf } = {}) {
  requireRead(actor);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte UTC válida para o dossiê.', 'INVALID_PAYROLL_INPUT_CUTOFF');
  }
  const { rows } = await db.query(
    `SELECT ${inputFields} FROM erp_payroll_input entry ${lookupTables}
     JOIN erp_payroll_revision revision ON revision.input_id = entry.id
     WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.id = $3
       AND ($5::date IS NULL OR revision.acted_at < (($5::date + 1)::timestamp AT TIME ZONE 'UTC'))
     ORDER BY revision.version DESC LIMIT $4`,
    [actor.companyId, actor.branchId, id(inputId, 404, 'PAYROLL_INPUT_NOT_FOUND'), pageSize + 1, asOf ?? null],
  );
  if (!rows.length) fail(404, 'Apontamento não encontrado.', 'PAYROLL_INPUT_NOT_FOUND');
  return { ...rows[0], history: rows.slice(0, pageSize), historyTruncated: rows.length > pageSize,
    ...(asOf === undefined ? {} : { asOf, assignmentBasis: 'CURRENT_ASSIGNMENT' }) };
}

export async function exportPayrollInput(db, actor, inputId, selection) {
  return { schemaVersion: 1, input: await getPayrollInput(db, actor, inputId, selection) };
}

async function insertRevision(client, actor, inputId, period, version, event, status, action, reviewReason = null) {
  const { rows: [input] } = await client.query(
    `WITH revision AS (
       INSERT INTO erp_payroll_revision
         (input_id, period, version, event_date, quantity, note, status, action, acted_by, review_reason)
       VALUES ($3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *
     )
     SELECT ${inputFields} FROM erp_payroll_input entry ${lookupTables} JOIN revision ON revision.input_id = entry.id
     WHERE entry.company_id = $1 AND entry.branch_id = $2`,
    [actor.companyId, actor.branchId, inputId, month(period), version, event.eventDate, event.quantity, event.note,
      status, action, actor.id, reviewReason],
  );
  return input;
}

export async function createPayrollInput(client, actor, input) {
  if (actor.role !== preparer) fail(403, 'Somente a preparação de folha pode registrar apontamentos.', 'PAYROLL_ACCESS_DENIED');
  shape(input, ['period', 'collaboratorId', 'assignmentId', 'categoryCode', 'reference', 'eventDate', 'quantity'], ['note']);
  const firstDay = month(input.period);
  const collaboratorId = id(input.collaboratorId);
  const assignmentId = id(input.assignmentId);
  const selectedCategory = code(input.categoryCode);
  if (typeof input.reference !== 'string' || !references.test(input.reference)) {
    fail(400, 'Informe uma referência interna válida e sem espaços.', 'INVALID_PAYROLL_REFERENCE');
  }
  const { rows: [category] } = await client.query(
    'SELECT unit FROM erp_payroll_category WHERE company_id = $1 AND branch_id = $2 AND code = $3',
    [actor.companyId, actor.branchId, selectedCategory],
  );
  if (!category) fail(404, 'Categoria de folha não encontrada na filial.', 'PAYROLL_CATEGORY_NOT_FOUND');
  const event = validatedEvent(input, input.period, category.unit);
  await requireAssignment(client, actor, assignmentId, collaboratorId, event.eventDate);
  const { rows: [header] } = await client.query(
    `INSERT INTO erp_payroll_input (id, company_id, branch_id, period, collaborator_id, assignment_id, category_code, reference, owner_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
    [randomUUID(), actor.companyId, actor.branchId, firstDay, collaboratorId, assignmentId, selectedCategory, input.reference, actor.id],
  );
  if (!header) fail(409, 'Já existe um apontamento com essa referência na competência.', 'DUPLICATE_PAYROLL_INPUT');
  return insertRevision(client, actor, header.id, input.period, 1, event, 'DRAFT', 'create');
}

export async function applyPayrollAction(client, actor, inputId, action, input) {
  if (!Object.hasOwn(actions, action)) fail(404, 'Ação de folha não encontrada.', 'PAYROLL_ACTION_NOT_FOUND');
  if (actor.role !== (action === 'review' ? officer : preparer)) {
    fail(403, 'Perfil sem permissão para esta ação de folha.', 'PAYROLL_ACCESS_DENIED');
  }
  shape(input, ...actions[action]);
  if (!Number.isSafeInteger(input.version) || input.version < 1 || input.version > 2147483647) {
    fail(400, 'Informe a versão atual do apontamento.', 'INVALID_PAYROLL_VERSION');
  }
  const scope = [actor.companyId, actor.branchId, id(inputId, 404, 'PAYROLL_INPUT_NOT_FOUND')];
  const locked = await client.query(
    'SELECT id FROM erp_payroll_input WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE', scope,
  );
  if (!locked.rowCount) fail(404, 'Apontamento não encontrado.', 'PAYROLL_INPUT_NOT_FOUND');
  const { rows: [previous] } = await client.query(
    `SELECT ${inputFields} FROM erp_payroll_input entry ${lookupTables} ${latestRevision}
     WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.id = $3`, scope,
  );
  if (action === 'review' && previous.ownerId === actor.id) {
    fail(403, 'O preparador não pode revisar o próprio apontamento.', 'PAYROLL_SEGREGATION_REQUIRED');
  }
  if (action !== 'review' && previous.ownerId !== actor.id) {
    fail(403, 'Somente o preparador responsável pode alterar este apontamento.', 'PAYROLL_ASSIGNMENT_REQUIRED');
  }
  if (previous.version !== input.version) fail(409, 'O apontamento foi atualizado. Consulte a versão atual.', 'STALE_PAYROLL_VERSION');

  let event = previous;
  let status;
  let reason = null;
  if (action === 'revise') {
    if (!['DRAFT', 'REJECTED'].includes(previous.status)) fail(409, 'A revisão exige rascunho ou rejeição.', 'PAYROLL_INVALID_STATE');
    event = validatedEvent(input, previous.period, previous.unit);
    status = 'DRAFT';
  } else if (action === 'submit') {
    if (previous.status !== 'DRAFT') fail(409, 'Envie somente apontamentos em rascunho.', 'PAYROLL_INVALID_STATE');
    status = 'SUBMITTED';
  } else {
    if (previous.status !== 'SUBMITTED') fail(409, 'Decida somente apontamentos submetidos.', 'PAYROLL_INVALID_STATE');
    if (!['approve', 'reject'].includes(input.decision)) fail(400, 'Informe uma decisão válida.', 'INVALID_PAYROLL_DECISION');
    reason = text(input.reason, 'a justificativa', 400);
    status = input.decision === 'approve' ? 'APPROVED' : 'REJECTED';
  }
  if (status !== 'REJECTED') await requireAssignment(client, actor, previous.assignmentId, previous.collaboratorId, event.eventDate);
  return insertRevision(client, actor, previous.id, previous.period, previous.version + 1, event, status, action, reason);
}

function parseReviewTarget(reviewTargetHours) {
  const reviewTarget = reviewTargetHours === undefined ? null : Number(reviewTargetHours);
  if (reviewTarget !== null && (String(reviewTarget) !== reviewTargetHours || !Number.isInteger(reviewTarget)
    || reviewTarget < 1 || reviewTarget > 87600)) {
    fail(400, 'Informe uma meta interna de revisão de 1 a 87600 horas.', 'INVALID_PAYROLL_REVIEW_TARGET');
  }
  return reviewTarget;
}

export async function previewPayrollMonth(db, actor, { period, reviewFlow, reviewTargetHours } = {}) {
  requireRead(actor);
  if (reviewFlow !== undefined && reviewFlow !== '1') {
    fail(400, 'Use reviewFlow=1 para consultar os ciclos de revisão.', 'INVALID_PAYROLL_REVIEW_FLOW');
  }
  const reviewTarget = parseReviewTarget(reviewTargetHours);
  const includeReviewFlow = reviewFlow === '1' || reviewTarget !== null;
  const { rows: [result] } = await db.query(
    `WITH current_inputs AS MATERIALIZED (
       SELECT ${inputFields} FROM erp_payroll_input entry ${lookupTables} ${latestRevision}
       WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period = $3
     ), detail AS (SELECT * FROM current_inputs ORDER BY id LIMIT $4),
     status_totals AS (
       SELECT status, count(*) FILTER (WHERE "assignmentValid") AS valid,
         count(*) FILTER (WHERE NOT "assignmentValid") AS invalid
       FROM current_inputs GROUP BY status
     ),
     category_totals AS (
       SELECT "categoryCode", "categoryName", unit, count(*)::int AS total,
         count(*) FILTER (WHERE NOT "assignmentValid")::int AS "invalidAssignments",
         count(*) FILTER (WHERE status = 'APPROVED' AND "assignmentValid")::int AS "validApproved",
         trim_scale(coalesce(sum(quantity::numeric) FILTER (WHERE status = 'APPROVED' AND "assignmentValid"), 0))::text AS "approvedQuantity"
       FROM current_inputs GROUP BY "categoryCode", "categoryName", unit
     ), review_cycles AS (
       SELECT entry.category_code AS code, decision.status,
         greatest(0, extract(epoch FROM decision.acted_at - submission.acted_at)) AS seconds
       FROM erp_payroll_input entry
       JOIN erp_payroll_revision decision ON decision.input_id = entry.id AND decision.action = 'review'
       JOIN erp_payroll_revision submission ON submission.input_id = entry.id
         AND submission.version = decision.version - 1 AND submission.action = 'submit'
       WHERE $5::boolean AND entry.company_id = $1 AND entry.branch_id = $2 AND entry.period = $3
       UNION ALL
       SELECT "categoryCode", status, extract(epoch FROM statement_timestamp() - "actedAt")
       FROM current_inputs WHERE $5::boolean AND status = 'SUBMITTED'
     ), review_totals AS (
       SELECT code AS "categoryCode", count(*) FILTER (WHERE status = 'SUBMITTED')::text AS pending,
         count(*) FILTER (WHERE status = 'APPROVED')::text AS approved,
         count(*) FILTER (WHERE status = 'REJECTED')::text AS rejected,
         floor((min(seconds) FILTER (WHERE status <> 'SUBMITTED')) / 3600)::text AS "minimumHours",
         floor((avg(seconds) FILTER (WHERE status <> 'SUBMITTED')) / 3600)::text AS "averageHours",
         floor((max(seconds) FILTER (WHERE status <> 'SUBMITTED')) / 3600)::text AS "maximumHours",
         count(*) FILTER (WHERE status <> 'SUBMITTED' AND seconds <= $6::numeric * 3600)::text AS "withinTarget",
         count(*) FILTER (WHERE status <> 'SUBMITTED' AND seconds > $6::numeric * 3600)::text AS "overTarget",
         count(*) FILTER (WHERE status = 'SUBMITTED' AND seconds > $6::numeric * 3600)::text AS "pendingOverTarget"
       FROM review_cycles GROUP BY code
     )
     SELECT coalesce((SELECT jsonb_object_agg(status, jsonb_build_object('valid', valid, 'invalid', invalid))
         FROM status_totals), '{}') AS "statusTotals",
       coalesce((SELECT jsonb_agg(to_jsonb(detail) ORDER BY id) FROM detail), '[]') AS inputs,
       coalesce((SELECT jsonb_agg(to_jsonb(category_totals) ORDER BY "categoryCode") FROM category_totals), '[]') AS "categoryTotals",
       CASE WHEN $5::boolean THEN coalesce((SELECT jsonb_agg(CASE WHEN $6::numeric IS NULL
         THEN to_jsonb(review_totals) - ARRAY['withinTarget', 'overTarget', 'pendingOverTarget']
         ELSE to_jsonb(review_totals) END ORDER BY "categoryCode") FROM review_totals), '[]')
       END AS "reviewFlow"`,
    [actor.companyId, actor.branchId, month(period), pageSize, includeReviewFlow, reviewTarget],
  );
  const { statusTotals, inputs, categoryTotals } = result;
  const byStatus = [...inputStatuses].map(status => ({ status, ...(statusTotals[status] ?? { valid: 0, invalid: 0 }) }));
  const counts = Object.fromEntries(byStatus.map(({ status, valid, invalid }) => [status, valid + invalid]));
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const invalidAssignments = byStatus.reduce((sum, row) => sum + row.invalid, 0);
  const blockers = summarizeBlockers({
    ...Object.fromEntries(Object.entries(statusBlockers).map(([status, blocker]) => [blocker, counts[status]])),
    [invalidAssignmentBlocker]: invalidAssignments,
  });
  const readiness = { status: total === 0 ? 'EMPTY' : blockers.length ? 'PENDING' : 'REVIEWED', byStatus, blockers };
  return { kind: 'PAYROLL_INTERNAL_INPUTS', period, readyForSubmission: false,
    counts, total, invalidAssignments, categoryTotals, readiness, inputs, truncated: total > inputs.length,
    ...(includeReviewFlow ? { reviewFlow: result.reviewFlow } : {}),
    ...(reviewTarget === null ? {} : { reviewTargetHours: reviewTarget }) };
}

export async function exportPayrollMonthSummary(db, actor, selection) {
  const { kind, period, readyForSubmission, counts, total, invalidAssignments, categoryTotals, readiness, reviewFlow,
    reviewTargetHours } = await previewPayrollMonth(db, actor, selection);
  return { schemaVersion: 1, kind, period, readyForSubmission, counts, total, invalidAssignments, categoryTotals, readiness,
    ...(reviewFlow === undefined ? {} : { reviewFlow }), ...(reviewTargetHours === undefined ? {} : { reviewTargetHours }) };
}

export async function listPayrollReadiness(db, actor, {
  period, blocker, cursor = null, categoryCode, eventFrom, eventTo, revisionAge, minRevisionDays, categorySummary,
  reviewTargetHours, reviewTiming, asOf,
} = {}) {
  requireRead(actor);
  const periodDate = month(period);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte UTC válida para as pendências.', 'INVALID_PAYROLL_READINESS_CUTOFF');
  }
  if (blocker !== undefined && !blockerCodes.includes(blocker)) {
    fail(400, 'Selecione uma pendência válida da competência.', 'INVALID_PAYROLL_READINESS_BLOCKER');
  }
  if (revisionAge !== undefined && revisionAge !== '1') {
    fail(400, 'Use revisionAge=1 para consultar a idade da revisão vigente.', 'INVALID_PAYROLL_REVISION_AGE');
  }
  if (categorySummary !== undefined && categorySummary !== '1') {
    fail(400, 'Use categorySummary=1 para consultar as pendências do recorte por categoria.', 'INVALID_PAYROLL_READINESS_CATEGORY_SUMMARY');
  }
  const reviewTarget = parseReviewTarget(reviewTargetHours);
  if (reviewTiming !== undefined && (reviewTarget === null || !['WITHIN_TARGET', 'OVER_TARGET'].includes(reviewTiming))) {
    fail(400, 'Informe uma meta interna em horas e escolha uma situação válida para o prazo de revisão.', 'INVALID_PAYROLL_READINESS_REVIEW_TIMING');
  }
  const minimumDays = typeof minRevisionDays === 'string' && /^(?:0|[1-9]\d{0,3})$/.test(minRevisionDays)
    && String(Number(minRevisionDays)) === minRevisionDays ? Number(minRevisionDays) : minRevisionDays;
  if (minimumDays !== undefined && (!Number.isInteger(minimumDays) || minimumDays < 0 || minimumDays > 3650)) {
    fail(400, 'Informe uma idade mínima de revisão entre zero e 3650 dias completos.', 'INVALID_PAYROLL_MIN_REVISION_DAYS');
  }
  const includeAge = revisionAge === '1' || minimumDays !== undefined;
  validateEventWindow(eventFrom, eventTo);
  const category = categoryCode === undefined ? null : code(categoryCode);
  const start = cursor === null ? null : id(cursor, 400, 'INVALID_CURSOR');
  const { rows: [result] } = await db.query(
    `WITH cutoff AS (
       SELECT (($15::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at
     ), clock AS (
       SELECT ends_at, coalesce(ends_at - interval '1 microsecond', statement_timestamp()) AS measured_at FROM cutoff
     ), pending AS MATERIALIZED (
       SELECT entry.id, entry.reference, entry.category_code AS "categoryCode", category.name AS "categoryName",
         revision.event_date, to_char(revision.event_date, 'YYYY-MM-DD') AS "eventDate", revision.status, revision.version,
         CASE WHEN $10::boolean THEN greatest(0, floor(extract(epoch FROM clock.measured_at - revision.acted_at) / 86400))::int END AS "revisionAgeDays",
         CASE WHEN $13::int IS NOT NULL AND revision.status = 'SUBMITTED' THEN
           CASE WHEN clock.measured_at - revision.acted_at > $13::int * interval '1 hour' THEN 'OVER_TARGET'
             ELSE 'WITHIN_TARGET' END END AS "reviewTiming",
         array_remove(ARRAY[CASE revision.status
           WHEN 'DRAFT' THEN '${statusBlockers.DRAFT}' WHEN 'SUBMITTED' THEN '${statusBlockers.SUBMITTED}'
           WHEN 'REJECTED' THEN '${statusBlockers.REJECTED}' END,
           CASE WHEN NOT ${validAssignment} THEN '${invalidAssignmentBlocker}' END], NULL) AS blockers
       FROM erp_payroll_input entry ${lookupTables} CROSS JOIN clock ${latestRevisionAt('clock.ends_at')}
       WHERE entry.company_id = $1 AND entry.branch_id = $2 AND entry.period = $3
         AND (revision.status <> 'APPROVED' OR NOT ${validAssignment})
     ), selected AS MATERIALIZED (
       SELECT * FROM pending WHERE ($4::text IS NULL OR $4 = ANY(blockers))
         AND ($7::text IS NULL OR "categoryCode" = $7)
         AND ($8::date IS NULL OR event_date >= $8)
         AND ($9::date IS NULL OR event_date <= $9)
         AND ($11::int IS NULL OR "revisionAgeDays" >= $11)
         AND ($14::text IS NULL OR "reviewTiming" = $14)
     ), page AS (
       SELECT * FROM selected WHERE $5::uuid IS NULL OR id > $5 ORDER BY id LIMIT $6
     ), blocker_counts AS (
       SELECT code, count(*) AS total FROM pending CROSS JOIN LATERAL unnest(blockers) AS blocker(code) GROUP BY code
     ), category_totals AS (
       SELECT "categoryCode", "categoryName", count(*)::text AS total,
         count(*) FILTER (WHERE status = 'DRAFT')::text AS draft,
         count(*) FILTER (WHERE status = 'SUBMITTED')::text AS submitted,
         count(*) FILTER (WHERE status = 'REJECTED')::text AS rejected,
         count(*) FILTER (WHERE '${invalidAssignmentBlocker}' = ANY(blockers))::text AS "invalidAssignments"
       FROM selected WHERE $12::boolean GROUP BY "categoryCode", "categoryName"
     )
     SELECT (SELECT count(*)::int FROM pending) AS total,
       (SELECT count(*)::int FROM selected) AS "filteredTotal",
       coalesce((SELECT jsonb_object_agg(code, total) FROM blocker_counts), '{}') AS "blockerCounts",
       coalesce((SELECT jsonb_agg(to_jsonb(category_totals) ORDER BY "categoryCode") FROM category_totals), '[]') AS "categorySummary",
       coalesce((SELECT jsonb_agg(to_jsonb(page) - array_remove(ARRAY['event_date',
         CASE WHEN NOT $10 THEN 'revisionAgeDays' END, CASE WHEN $13::int IS NULL THEN 'reviewTiming' END], NULL)
         ORDER BY id) FROM page), '[]') AS rows`,
    [actor.companyId, actor.branchId, periodDate, blocker ?? null, start, pageSize + 1, category, eventFrom ?? null, eventTo ?? null,
      includeAge, minimumDays ?? null, categorySummary === '1', reviewTarget, reviewTiming ?? null, asOf ?? null],
  );
  return { schemaVersion: 1, kind: 'PAYROLL_INTERNAL_READINESS', period, readyForSubmission: false,
    ...(asOf === undefined ? {} : { assignmentBasis: 'CURRENT_ASSIGNMENT' }),
    filters: { ...(blocker === undefined ? {} : { blocker }), ...(cursor === null ? {} : { cursor }),
      ...(categoryCode === undefined ? {} : { categoryCode: category }), ...(asOf === undefined ? {} : { asOf }),
      ...(eventFrom === undefined ? {} : { eventFrom }), ...(eventTo === undefined ? {} : { eventTo }),
      ...(categorySummary === undefined ? {} : { categorySummary }),
      ...(reviewTarget === null ? {} : { reviewTargetHours: reviewTarget }), ...(reviewTiming === undefined ? {} : { reviewTiming }),
      ...(revisionAge === undefined ? {} : { revisionAge }), ...(minimumDays === undefined ? {} : { minRevisionDays: minimumDays }) },
    total: result.total, filteredTotal: result.filteredTotal, blockers: summarizeBlockers(result.blockerCounts),
    ...(categorySummary === '1' ? { categorySummary: result.categorySummary } : {}),
    ...paginated(result.rows, 'inputs') };
}
