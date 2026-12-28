import { randomUUID } from 'node:crypto';
import { fail } from '../platform/errors.mjs';
import { getServiceTicket } from './service.mjs';

const roles = ['crm_agent', 'crm_manager'];
const identifierPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const limit = 100;
const queueStatuses = new Set(['PENDING', 'ACKNOWLEDGED', 'ALL']);
const queueScopes = new Set(['BRANCH', 'MINE']);
const cycleStatuses = new Set(['CURRENT', 'PREVIOUS']);
const recordFields = `escalation.id, escalation.ticket_id AS "ticketId", escalation.cycle_version AS "cycleVersion",
    escalation.ticket_version AS "ticketVersion", to_json(escalation.due_at) AS "dueAt", escalation.reason,
    escalation.evidence_reference AS "evidenceReference", escalation.created_by AS "createdBy", escalation.created_at AS "createdAt",
    CASE WHEN ack.escalation_id IS NULL THEN 'PENDING' ELSE 'ACKNOWLEDGED' END AS status,
    ack.acknowledged_by AS "acknowledgedBy", ack.acknowledged_at AS "acknowledgedAt", ack.note`;
const recordTables = `erp_crm_service_escalation escalation LEFT JOIN erp_crm_service_escalation_ack ack ON ack.escalation_id = escalation.id`;
const records = `SELECT ${recordFields} FROM ${recordTables}
  WHERE escalation.company_id = $1 AND escalation.branch_id = $2 AND escalation.ticket_id = $3`;
const queueSelection = `FROM ${recordTables}
  JOIN erp_crm_service_ticket ticket ON ticket.company_id = escalation.company_id
    AND ticket.branch_id = escalation.branch_id AND ticket.id = escalation.ticket_id
  CROSS JOIN LATERAL (
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM erp_crm_service_ticket_event event
      WHERE event.company_id = escalation.company_id AND event.branch_id = escalation.branch_id
        AND event.ticket_id = escalation.ticket_id AND event.version > escalation.cycle_version AND event.action = 'reopen'
    ) THEN 'PREVIOUS' ELSE 'CURRENT' END AS status
  ) cycle
  WHERE escalation.company_id = $1 AND escalation.branch_id = $2
    AND ($3 = 'ALL' OR (ack.escalation_id IS NULL) = ($3 = 'PENDING'))
    AND ($4 = 'BRANCH' OR escalation.created_by = $5 OR ack.acknowledged_by = $5)
    AND ($6::uuid IS NULL OR escalation.ticket_id = $6)
    AND ($7::text IS NULL OR strpos(lower(escalation.evidence_reference), lower($7)) > 0)
    AND ($8::text IS NULL OR cycle.status = $8)
    AND ($9::int IS NULL OR (ack.escalation_id IS NULL
      AND escalation.created_at <= transaction_timestamp() - $9 * interval '1 minute'))`;

function identifier(value) {
  if (typeof value !== 'string' || !identifierPattern.test(value)) {
    fail(400, 'Informe um identificador válido de atendimento.', 'CRM_ESCALATION_INVALID_ID');
  }
  return value;
}

function branchScope(actor, role) {
  if (!actor?.id || !actor.companyId || !actor.branchId || !(role ? actor.role === role : roles.includes(actor.role))) {
    fail(403, 'Perfil sem acesso ao escalonamento de atendimento.', 'CRM_ESCALATION_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

function scope(actor, ticketId, role) {
  return [...branchScope(actor, role), identifier(ticketId)];
}

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || value.includes('\0')) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'CRM_ESCALATION_INVALID_INPUT');
  }
  return value.trim();
}

async function loadTicket(db, params, lock = false) {
  const { rows: [ticket] } = await db.query(`SELECT status IN ('OPEN', 'IN_PROGRESS') AND COALESCE(due_at < clock_timestamp(), false) AS overdue
    FROM erp_crm_service_ticket WHERE company_id = $1 AND branch_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, params);
  if (!ticket) fail(404, 'Chamado não encontrado nesta filial.', 'CRM_SERVICE_NOT_FOUND');
  return ticket;
}

async function cycleVersion(db, params) {
  const { rows: [row] } = await db.query(`SELECT version FROM erp_crm_service_ticket_event
    WHERE company_id = $1 AND branch_id = $2 AND ticket_id = $3 AND action IN ('create', 'reopen')
    ORDER BY version DESC LIMIT 1`, params);
  return row.version;
}

async function getEscalation(db, params, escalationId) {
  const { rows: [record] } = await db.query(`${records} AND escalation.id = $4`, [...params, escalationId]);
  return record;
}

async function readServiceEscalations(db, params) {
  const { rows } = await db.query(`${records} ORDER BY escalation.cycle_version DESC LIMIT $4`, [...params, limit + 1]);
  return { escalations: rows.slice(0, limit), truncated: rows.length > limit };
}

export async function listServiceEscalations(db, actor, ticketId) {
  const params = scope(actor, ticketId);
  const ticket = await loadTicket(db, params);
  const currentCycle = await cycleVersion(db, params);
  const { escalations, truncated } = await readServiceEscalations(db, params);
  const eligible = actor.role === 'crm_agent' && ticket.overdue && escalations[0]?.cycleVersion !== currentCycle;
  return { escalations, truncated, eligible };
}

export async function exportServiceTicketDossier(client, actor, id) {
  const { id: ticketId, partnerId, salesOrderId, status, version, serviceLevel, history, historyTruncated } =
    await getServiceTicket(client, actor, id);
  const { escalations, truncated: escalationsTruncated } = await readServiceEscalations(client, scope(actor, ticketId));
  return { schemaVersion: 1, companyId: actor.companyId, branchId: actor.branchId,
    ticket: { id: ticketId, partnerId, salesOrderId, status, version, serviceLevel },
    history, historyTruncated, escalations, escalationsTruncated };
}

function queueParameters(actor, { status, ownership, ticketId, evidenceReference, cycleStatus, minPendingMinutes, timing }) {
  const branch = branchScope(actor);
  if (!queueStatuses.has(status) || !queueScopes.has(ownership)) {
    fail(400, 'Informe filtros válidos de ciência e responsabilidade.', 'CRM_ESCALATION_INVALID_QUEUE_FILTER');
  }
  if (ticketId !== undefined && (typeof ticketId !== 'string' || ticketId.length !== 36 || !identifierPattern.test(ticketId))) {
    fail(400, 'Informe o UUID completo do chamado.', 'CRM_ESCALATION_INVALID_QUEUE_FILTER');
  }
  if (cycleStatus !== undefined && !cycleStatuses.has(cycleStatus)) {
    fail(400, 'Selecione o ciclo atual ou os ciclos anteriores.', 'CRM_ESCALATION_INVALID_CYCLE_STATUS');
  }
  const minutes = typeof minPendingMinutes === 'string' && /^(?:0|[1-9]\d{0,5})$/.test(minPendingMinutes)
    ? Number(minPendingMinutes) : minPendingMinutes;
  if (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 525600)) {
    fail(400, 'Informe uma espera mínima de 0 a 525600 minutos.', 'CRM_ESCALATION_INVALID_PENDING_MINUTES');
  }
  if (timing !== undefined && timing !== '1') {
    fail(400, 'Use timing=1 para incluir o tempo de espera.', 'CRM_ESCALATION_INVALID_TIMING');
  }
  const id = ticketId?.toLowerCase();
  const reference = evidenceReference === undefined ? undefined : requiredText(evidenceReference, 'um trecho da referência da evidência', 160);
  const filters = { ...(id === undefined ? {} : { ticketId: id }), ...(reference === undefined ? {} : { evidenceReference: reference }),
    ...(cycleStatus === undefined ? {} : { cycleStatus }),
    ...(minutes === undefined ? {} : { minPendingMinutes: minutes }), ...(timing === undefined ? {} : { timing }) };
  return { params: [...branch, status, ownership, actor.id, id ?? null, reference ?? null, cycleStatus ?? null, minutes ?? null],
    applied: Object.keys(filters).length ? { filters } : {}, includeTiming: timing === '1' || minutes !== undefined };
}

export async function listServiceEscalationQueue(db, actor, { status = 'PENDING', ownership = 'BRANCH', ...selection } = {}) {
  const { params, applied, includeTiming } = queueParameters(actor, { status, ownership, ...selection });
  const { rows } = await db.query(`SELECT ${recordFields}, ticket.subject, ticket.status AS "ticketStatus", cycle.status AS "cycleStatus"
    ${includeTiming ? `, greatest(0, floor(extract(epoch FROM
      (coalesce(ack.acknowledged_at, transaction_timestamp()) - escalation.created_at)) / 60))::text AS "waitingMinutes"` : ''}
    ${queueSelection}
    ORDER BY (ack.escalation_id IS NOT NULL), escalation.due_at, escalation.created_at, escalation.id LIMIT $10`,
  [...params, limit + 1]);
  return { status, ownership, ...applied, escalations: rows.slice(0, limit), truncated: rows.length > limit };
}

export async function summarizeServiceEscalationQueue(db, actor, { status = 'ALL', ownership = 'BRANCH', ...selection } = {}) {
  const { params, applied } = queueParameters(actor, { status, ownership, ...selection });
  const { rows: [totalRow, ...owners] } = await db.query(`SELECT escalation.created_by AS "createdBy",
    (count(*) FILTER (WHERE ack.escalation_id IS NULL))::text AS pending,
    (count(ack.escalation_id))::text AS acknowledged,
    (count(*) FILTER (WHERE ack.escalation_id IS NULL AND ticket.status = 'CLOSED'))::text AS "pendingClosed"
    ${queueSelection}
    GROUP BY GROUPING SETS ((), (escalation.created_by))
    ORDER BY escalation.created_by NULLS FIRST`, params);
  const { pending, acknowledged, pendingClosed } = totalRow;
  return { status, ownership, ...applied, owners, totals: { pending, acknowledged, pendingClosed } };
}

export async function exportServiceEscalationQueue(client, actor, filters) {
  const report = await listServiceEscalationQueue(client, actor, filters);
  const { owners, totals } = await summarizeServiceEscalationQueue(client, actor,
    { status: report.status, ownership: report.ownership, ...report.filters });
  return { schemaVersion: 1, ...report, owners, totals };
}

export async function createServiceEscalation(client, actor, ticketId, { reason, evidenceReference } = {}) {
  const params = scope(actor, ticketId, 'crm_agent');
  const explanation = requiredText(reason, 'a justificativa', 400);
  const evidence = requiredText(evidenceReference, 'a referência da evidência', 160);
  const ticket = await loadTicket(client, params, true);
  if (!ticket.overdue) fail(409, 'O escalonamento exige chamado ativo com prazo vencido.', 'CRM_ESCALATION_NOT_OVERDUE');
  const currentCycle = await cycleVersion(client, params);
  const id = randomUUID();
  const { rowCount } = await client.query(`INSERT INTO erp_crm_service_escalation
    (id, company_id, branch_id, ticket_id, cycle_version, ticket_version, due_at, reason, evidence_reference, created_by)
    SELECT $1, company_id, branch_id, id, $5, version, due_at, $6, $7, $8 FROM erp_crm_service_ticket
    WHERE company_id = $2 AND branch_id = $3 AND id = $4
    ON CONFLICT (company_id, branch_id, ticket_id, cycle_version) DO NOTHING`, [id, ...params, currentCycle, explanation, evidence, actor.id]);
  if (!rowCount) fail(409, 'Já existe escalonamento neste ciclo do chamado.', 'CRM_ESCALATION_ALREADY_EXISTS');
  return getEscalation(client, params, id);
}

export async function acknowledgeServiceEscalation(client, actor, ticketId, escalationId, { note } = {}) {
  const params = scope(actor, ticketId, 'crm_manager');
  const id = identifier(escalationId);
  const explanation = requiredText(note, 'o parecer de ciência', 400);
  const escalation = await getEscalation(client, params, id);
  if (!escalation) fail(404, 'Escalonamento não encontrado neste chamado.', 'CRM_ESCALATION_NOT_FOUND');
  if (actor.id === escalation.createdBy) fail(403, 'A ciência exige responsável distinto.', 'CRM_ESCALATION_SEGREGATION');
  const { rowCount } = await client.query(`INSERT INTO erp_crm_service_escalation_ack
    (escalation_id, created_by, acknowledged_by, note) VALUES ($1,$2,$3,$4)
    ON CONFLICT (escalation_id) DO NOTHING`, [id, escalation.createdBy, actor.id, explanation]);
  if (!rowCount) fail(409, 'O escalonamento já recebeu ciência.', 'CRM_ESCALATION_ALREADY_ACKNOWLEDGED');
  return getEscalation(client, params, id);
}
