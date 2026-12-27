import { randomUUID } from 'node:crypto';
import { findActiveCustomer } from '../master-data/index.mjs';
import { fail } from '../platform/errors.mjs';

const identifierPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const statuses = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
const pageSize = 100;
const transitions = new Map([
  ['start', { role: 'crm_agent', from: 'OPEN', to: 'IN_PROGRESS' }],
  ['resolve', { role: 'crm_agent', from: 'IN_PROGRESS', to: 'RESOLVED' }],
  ['close', { role: 'crm_manager', from: 'RESOLVED', to: 'CLOSED' }],
  ['reopen', { role: 'crm_manager', from: 'CLOSED', to: 'OPEN' }],
]);
function serviceTicketFields(observed = 'statement_timestamp()') {
  return `id, partner_id AS "partnerId", partner_name AS "partnerName", sales_order_id AS "salesOrderId",
  subject, description, status, version, created_by AS "createdBy", created_at AS "createdAt", updated_at AS "updatedAt",
  CASE WHEN policy_id IS NOT NULL THEN jsonb_build_object(
      'policyId', policy_id, 'version', policy_version, 'targetMinutes', target_minutes, 'dueAt', due_at, 'resolvedAt', resolved_at,
      'status', CASE WHEN resolved_at IS NOT NULL THEN CASE WHEN resolved_at <= due_at THEN 'MET' ELSE 'MISSED' END
                     WHEN ${observed} > due_at THEN 'OVERDUE' ELSE 'ON_TRACK' END
  ) END AS "serviceLevel"`;
}
const fields = serviceTicketFields();

function authorize(actor, role) {
  if (!['crm_agent', 'crm_manager'].includes(actor?.role) || (role && actor.role !== role) ||
      !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem permissão para esta ação de atendimento.', 'CRM_SERVICE_ACCESS_DENIED');
  }
}

function identifier(value) {
  if (typeof value !== 'string' || value.length !== 36 || !identifierPattern.test(value)) fail(400, 'Informe um identificador válido.', 'CRM_SERVICE_INVALID_ID');
  return value;
}

function text(value, label, maximum) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maximum) {
    fail(400, `Informe ${label} com até ${maximum} caracteres.`, 'CRM_SERVICE_INVALID_INPUT');
  }
  return value.trim();
}

function scope(actor) {
  return [actor.companyId, actor.branchId];
}

async function writeEvent(client, actor, ticket, action, reason = null) {
  await client.query(`INSERT INTO erp_crm_service_ticket_event
    (company_id, branch_id, ticket_id, version, action, status, actor_id, reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [...scope(actor), ticket.id, ticket.version, action, ticket.status, actor.id, reason]);
}

async function readServiceTicketRegistry(db, actor, { status, partnerId, ticketId, salesOrderId, subject, limit, cursor } = {}) {
  authorize(actor);
  if (status !== undefined && !statuses.includes(status)) {
    fail(400, 'Informe um estado válido para filtrar os atendimentos.', 'CRM_SERVICE_INVALID_STATUS');
  }
  const partner = partnerId === undefined ? null : identifier(partnerId).toLowerCase();
  const ticket = ticketId === undefined ? undefined : identifier(ticketId).toLowerCase();
  const sale = salesOrderId === undefined ? undefined : identifier(salesOrderId).toLowerCase();
  if (typeof subject === 'string' && subject.includes('\0')) {
    fail(400, 'Informe um trecho válido do assunto.', 'CRM_SERVICE_INVALID_INPUT');
  }
  const term = subject === undefined ? undefined : text(subject, 'o trecho do assunto', 160);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite entre 1 e 100 chamados.', 'CRM_SERVICE_INVALID_REGISTRY_LIMIT');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !identifierPattern.test(cursor))) {
    fail(400, 'Informe um cursor válido para os chamados.', 'CRM_SERVICE_INVALID_REGISTRY_CURSOR');
  }
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(`WITH anchor AS (
      SELECT id, created_at FROM erp_crm_service_ticket WHERE company_id = $1 AND branch_id = $2 AND id = $9::uuid
    ), filtered AS NOT MATERIALIZED (
    SELECT * FROM erp_crm_service_ticket WHERE company_id = $1 AND branch_id = $2
      AND ($3::text IS NULL OR status = $3) AND ($4::uuid IS NULL OR partner_id = $4)
      AND ($6::uuid IS NULL OR id = $6) AND ($7::uuid IS NULL OR sales_order_id = $7)
      AND ($8::text IS NULL OR strpos(lower(subject), lower($8)) > 0)
    ), page AS (
      SELECT ${fields}, CASE WHEN $10::boolean THEN created_at ELSE updated_at END AS paging_at
      FROM filtered WHERE $9::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor)
      ORDER BY paging_at DESC, id DESC LIMIT $5
    ) SELECT page.*, meta.total, ($9::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS cursor_found
    FROM (SELECT CASE WHEN $10::boolean THEN (SELECT count(*)::text FROM filtered) END AS total) meta
    LEFT JOIN page ON true ORDER BY page.paging_at DESC, page.id DESC`,
  [...scope(actor), status ?? null, partner, size + 1, ticket ?? null, sale ?? null, term ?? null, cursor ?? null, paged]);
  if (!rows[0].cursor_found) fail(400, 'Informe um cursor da filial consultada.', 'CRM_SERVICE_INVALID_REGISTRY_CURSOR');
  const filters = { status: status ?? null, partnerId: partner,
    ...Object.fromEntries(Object.entries({ ticketId: ticket, salesOrderId: sale, subject: term }).filter(([, value]) => value !== undefined)),
    ...(limit === undefined ? {} : { limit: size }), ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }) };
  const tickets = rows[0].id === null ? [] : rows.slice(0, size).map(({ paging_at, total, cursor_found, ...row }) => row);
  const truncated = rows.length > size;
  return { filters, tickets, truncated,
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? tickets.at(-1).id : null } : {}) };
}

export async function listServiceTickets(db, actor, selection) {
  const { filters, ...registry } = await readServiceTicketRegistry(db, actor, selection);
  return registry;
}

export async function exportServiceTicketRegistry(db, actor, selection) {
  const registry = await readServiceTicketRegistry(db, actor, selection);
  return { schemaVersion: 1, ...registry };
}

const slaBuckets = ['OVERDUE', 'DUE_SOON', 'ON_TRACK', 'NO_SLA', 'RESOLVED_LATE'];

function validSlaTimestamp(value) {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/.test(value)
    || value.startsWith('0000')) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === `${value.slice(0, 23)}Z`;
}

function readSlaCursor(cursor, selection) {
  if (cursor === undefined) return {};
  let position;
  if (typeof cursor === 'string' && cursor.length <= 2048 && /^[\w-]+$/.test(cursor)) {
    try { position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { /* handled below */ }
  }
  if (!position || position.companyId !== selection.companyId || position.branchId !== selection.branchId
    || position.bucket !== selection.bucket || position.soonMinutes !== selection.soonMinutes
    || position.partnerId !== selection.partnerId
    || !validSlaTimestamp(position.observed) || !validSlaTimestamp(position.createdAt)
    || !Number.isInteger(position.priority) || position.priority < 1 || position.priority > slaBuckets.length
    || typeof position.sortTime !== 'string' || !/^-?[0-9]{1,16}(?:\.[0-9]{1,6})?$/.test(position.sortTime)
    || typeof position.id !== 'string' || !identifierPattern.test(position.id)) {
    fail(400, 'Informe um cursor válido para esta consulta da fila de prazos.', 'CRM_SERVICE_INVALID_SLA_CURSOR');
  }
  return position;
}

export async function listServiceSlaQueue(db, actor, { bucket = 'ALL', soonMinutes = 1440, partnerId, cursor } = {}) {
  authorize(actor);
  if (bucket !== 'ALL' && !slaBuckets.includes(bucket)) {
    fail(400, 'Informe uma faixa de prazo válida para a fila.', 'CRM_SERVICE_INVALID_SLA_BUCKET');
  }
  if (typeof soonMinutes === 'string' && /^[1-9]\d{0,4}$/.test(soonMinutes)) soonMinutes = Number(soonMinutes);
  if (!Number.isInteger(soonMinutes) || soonMinutes < 1 || soonMinutes > 10080) {
    fail(400, 'Informe um horizonte de 1 a 10.080 minutos.', 'CRM_SERVICE_INVALID_SLA_HORIZON');
  }
  const partner = partnerId === undefined ? undefined : identifier(partnerId).toLowerCase();
  const selection = { companyId: actor.companyId, branchId: actor.branchId, bucket, soonMinutes,
    ...(partner === undefined ? {} : { partnerId: partner }) };
  const position = readSlaCursor(cursor, selection);
  const { rows: [queue] } = await db.query(`WITH reference AS (
      SELECT coalesce($6::timestamptz, statement_timestamp()) AS observed
    ), checkpoint AS (
      SELECT observed, observed + make_interval(mins => $3::integer) AS horizon FROM reference
    ), classified AS (
      SELECT ticket.*, observed, CASE
        WHEN status IN ('RESOLVED', 'CLOSED') THEN CASE WHEN resolved_at > due_at THEN 'RESOLVED_LATE' END
        WHEN due_at IS NULL THEN 'NO_SLA'
        WHEN due_at < observed THEN 'OVERDUE'
        WHEN due_at <= horizon THEN 'DUE_SOON'
        ELSE 'ON_TRACK'
      END AS bucket
      FROM erp_crm_service_ticket ticket CROSS JOIN checkpoint
      WHERE company_id = $1 AND branch_id = $2 AND created_at <= observed
        AND ($11::uuid IS NULL OR partner_id = $11)
    ), counted AS (
      SELECT bucket, count(*) AS total FROM classified WHERE bucket IS NOT NULL GROUP BY bucket
    ), ordered AS (
      SELECT classified.*, CASE bucket WHEN 'OVERDUE' THEN 1 WHEN 'DUE_SOON' THEN 2 WHEN 'ON_TRACK' THEN 3
        WHEN 'NO_SLA' THEN 4 ELSE 5 END AS priority,
        CASE WHEN bucket = 'RESOLVED_LATE' THEN -extract(epoch FROM resolved_at)
             ELSE coalesce(extract(epoch FROM due_at), 0) END AS sort_time
      FROM classified WHERE bucket IS NOT NULL AND ($4 = 'ALL' OR bucket = $4)
    ), page AS (
      SELECT ${serviceTicketFields('observed')}, bucket AS "slaBucket", priority, sort_time, created_at,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
      FROM ordered WHERE $7::integer IS NULL OR (priority, sort_time, created_at, id) > ($7, $8::numeric, $9::timestamptz, $10::uuid)
      ORDER BY priority, sort_time, created_at, id LIMIT $5
    )
    SELECT observed AS "asOf", horizon AS "dueSoonThrough",
      to_char(observed AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorObserved",
      (SELECT COALESCE(jsonb_object_agg(bucket, total), '{}'::jsonb) FROM counted) AS counts,
      (SELECT COALESCE(jsonb_agg((to_jsonb(page) - ARRAY['sort_time', 'created_at']) ||
        jsonb_build_object('sortTime', sort_time::text) ORDER BY priority, sort_time, created_at, id), '[]'::jsonb) FROM page) AS tickets
    FROM checkpoint`, [...scope(actor), soonMinutes, bucket, pageSize + 1,
    position.observed ?? null, position.priority ?? null, position.sortTime ?? null, position.createdAt ?? null, position.id ?? null, partner ?? null]);
  const rows = queue.tickets.slice(0, pageSize);
  const truncated = queue.tickets.length > pageSize;
  let nextCursor = null;
  if (truncated) {
    const { id, priority, sortTime, cursor_created_at: createdAt } = rows.at(-1);
    nextCursor = Buffer.from(JSON.stringify({ ...selection, observed: queue.cursorObserved, id, priority, sortTime, createdAt }))
      .toString('base64url');
  }
  return { asOf: queue.asOf, dueSoonThrough: queue.dueSoonThrough, soonMinutes,
    ...(partner === undefined ? {} : { partnerId: partner }),
    counts: Object.fromEntries(slaBuckets.map(key => [key, queue.counts[key] ?? 0])),
    tickets: rows.map(({ priority, sortTime, cursor_created_at, ...ticket }) => ticket), truncated,
    ...(truncated || cursor !== undefined ? { nextCursor } : {}) };
}

export async function exportServiceSlaQueue(db, actor, { bucket = 'ALL', soonMinutes, partnerId, cursor } = {}) {
  return { schemaVersion: 1, bucket, ...(cursor === undefined ? {} : { cursor }),
    ...await listServiceSlaQueue(db, actor, { bucket, soonMinutes, partnerId, cursor }) };
}

export async function readServiceSlaCycles(db, actor, id) {
  authorize(actor);
  const { rows: [report] } = await db.query(`WITH ticket AS (
      SELECT id, status, created_at, due_at, resolved_at, policy_version, target_minutes
      FROM erp_crm_service_ticket WHERE company_id = $1 AND branch_id = $2 AND id = $3
    ), events AS MATERIALIZED (
      SELECT version, action, occurred_at FROM erp_crm_service_ticket_event
      WHERE company_id = $1 AND branch_id = $2 AND ticket_id = $3
    ), starts AS (
      SELECT 1 AS version, created_at AS opened_at FROM ticket
      UNION ALL
      SELECT version, occurred_at FROM events WHERE action = 'reopen'
    ), boundaries AS (
      SELECT version, opened_at, lead(version) OVER (ORDER BY version) AS next_version FROM starts
    ), page AS (
      SELECT * FROM boundaries ORDER BY version DESC LIMIT $4
    ), evidence AS (
      SELECT page.version, page.opened_at, page.next_version IS NULL AS is_current,
        CASE WHEN page.next_version IS NULL THEN coalesce(ticket.resolved_at, resolution.occurred_at)
             ELSE resolution.occurred_at END AS resolved_at,
        CASE WHEN page.next_version IS NULL AND ticket.resolved_at IS NOT NULL THEN 'TICKET_RESOLUTION'
             WHEN resolution.occurred_at IS NOT NULL THEN 'RESOLUTION_EVENT' END AS resolution_source,
        closure.occurred_at AS closed_at
      FROM page CROSS JOIN ticket
      LEFT JOIN LATERAL (
        SELECT occurred_at FROM events WHERE action = 'resolve' AND version > page.version
          AND (page.next_version IS NULL OR version < page.next_version)
        ORDER BY version DESC LIMIT 1
      ) resolution ON true
      LEFT JOIN LATERAL (
        SELECT occurred_at FROM events WHERE action = 'close' AND version > page.version
          AND (page.next_version IS NULL OR version < page.next_version)
        ORDER BY version DESC LIMIT 1
      ) closure ON true
    )
    SELECT ticket.id AS "ticketId", ticket.status, ticket.due_at AS "dueAt", ticket.policy_version AS "policyVersion",
      ticket.target_minutes AS "targetMinutes", (SELECT count(*)::text FROM boundaries) AS "cycleCount",
      ARRAY(SELECT jsonb_build_object('version', version, 'openedAt', opened_at, 'closedAt', closed_at, 'current', is_current,
          'resolvedAt', evidence.resolved_at, 'resolutionSource', resolution_source,
          'result', CASE WHEN ticket.due_at IS NULL THEN 'NO_SLA'
             WHEN evidence.resolved_at IS NOT NULL THEN CASE WHEN evidence.resolved_at <= ticket.due_at THEN 'MET' ELSE 'MISSED' END
             WHEN NOT is_current OR ticket.status IN ('RESOLVED', 'CLOSED') THEN 'UNAVAILABLE'
             WHEN statement_timestamp() > ticket.due_at THEN 'OVERDUE' ELSE 'ON_TRACK' END)
        FROM evidence ORDER BY version DESC) AS cycles
    FROM ticket`, [...scope(actor), identifier(id), pageSize]);
  if (!report) fail(404, 'Atendimento não encontrado nesta filial.', 'CRM_SERVICE_NOT_FOUND');
  return { schemaVersion: 1, ...report, truncated: BigInt(report.cycleCount) > BigInt(report.cycles.length) };
}

export async function getServiceTicket(db, actor, id) {
  authorize(actor);
  const { rows: [ticket] } = await db.query(`SELECT ${fields},
    ARRAY(SELECT jsonb_build_object('version', event.version, 'action', event.action, 'status', event.status,
      'actorId', event.actor_id, 'reason', event.reason, 'occurredAt', event.occurred_at)
      FROM erp_crm_service_ticket_event event
      WHERE (event.company_id, event.branch_id, event.ticket_id) = (ticket.company_id, ticket.branch_id, ticket.id)
      ORDER BY event.version DESC LIMIT $4) AS history
    FROM erp_crm_service_ticket ticket WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [...scope(actor), identifier(id), pageSize + 1]);
  if (!ticket) fail(404, 'Atendimento não encontrado nesta filial.', 'CRM_SERVICE_NOT_FOUND');
  return { ...ticket, history: ticket.history.slice(0, pageSize), historyTruncated: ticket.history.length > pageSize };
}

export async function exportServiceTicketHistory(db, actor, id) {
  const { id: ticketId, status, history, historyTruncated } = await getServiceTicket(db, actor, id);
  return { schemaVersion: 1, ticketId, status, history, historyTruncated };
}

export async function listEligibleServiceSales(db, actor, partnerId) {
  authorize(actor, 'crm_agent');
  const { rows } = await db.query(`SELECT sale.id, sale.snapshot->>'status' AS status,
    sale.snapshot->>'currency' AS currency, sale.snapshot->>'totalMinor' AS "totalMinor"
    FROM erp_sales_order sale JOIN erp_partner partner ON partner.company_id = sale.company_id AND partner.id = $3::uuid
    WHERE sale.company_id = $1 AND sale.branch_id = $2 AND sale.snapshot->'customerPartner'->>'id' = partner.id::text
      AND sale.snapshot->>'status' <> 'CANCELLED' AND partner.active AND partner.kind IN ('customer', 'both')
    ORDER BY sale.updated_at DESC, sale.id DESC LIMIT $4`, [...scope(actor), identifier(partnerId), pageSize + 1]);
  return { orders: rows.slice(0, pageSize), truncated: rows.length > pageSize };
}

export async function createServiceTicket(client, actor, payload) {
  authorize(actor, 'crm_agent');
  if (Object.keys(payload).some(key => !['partnerId', 'salesOrderId', 'subject', 'description'].includes(key))) {
    fail(400, 'Informe apenas os campos de abertura do atendimento.', 'CRM_SERVICE_INVALID_INPUT');
  }
  const subject = text(payload.subject, 'o assunto', 160);
  const description = text(payload.description, 'a descrição', 2000);
  const salesOrderId = payload.salesOrderId === undefined ? null : identifier(payload.salesOrderId);
  const partner = await findActiveCustomer(client, actor, identifier(payload.partnerId));
  if (salesOrderId) {
    const { rows } = await client.query(`SELECT id FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 AND id = $3
      AND snapshot->'customerPartner'->>'id' = $4 AND snapshot->>'status' <> 'CANCELLED' FOR SHARE`,
      [...scope(actor), salesOrderId, partner.id]);
    if (!rows.length) fail(409, 'O pedido não está disponível para este cliente e filial.', 'CRM_SERVICE_SALE_INELIGIBLE');
  }
  const { rows: [ticket] } = await client.query(`INSERT INTO erp_crm_service_ticket
    (id, company_id, branch_id, partner_id, partner_name, sales_order_id, subject, description, created_by, created_at, updated_at,
     policy_id, policy_version, target_minutes, due_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,statement_timestamp(),statement_timestamp(),policy.id,policy.version,policy.target_minutes,
      statement_timestamp() + make_interval(mins => policy.target_minutes)
    FROM (VALUES (1)) anchor(row)
    LEFT JOIN LATERAL (
      SELECT id, version, target_minutes FROM erp_crm_service_level_policy
      WHERE company_id = $2 AND branch_id = $3 ORDER BY version DESC LIMIT 1
    ) policy ON true RETURNING ${fields}`,
    [randomUUID(), ...scope(actor), partner.id, partner.name, salesOrderId, subject, description, actor.id]);
  await writeEvent(client, actor, ticket, 'create');
  return ticket;
}

export async function actOnServiceTicket(client, actor, id, action, payload) {
  const transition = transitions.get(action);
  if (!transition) fail(400, 'Ação de atendimento inválida.', 'CRM_SERVICE_INVALID_ACTION');
  authorize(actor, transition.role);
  const { version } = payload;
  if (!Number.isSafeInteger(version) || version < 1 || Object.keys(payload).some(key => !['version', 'reason'].includes(key))) {
    fail(400, 'Informe apenas a versão do atendimento e a justificativa.', 'CRM_SERVICE_INVALID_INPUT');
  }
  const reason = text(payload.reason, 'a justificativa', 400);
  const scoped = [...scope(actor), identifier(id)];
  const { rows: [previous] } = await client.query(`SELECT ${fields}
    FROM erp_crm_service_ticket WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, scoped);
  if (!previous) fail(404, 'Atendimento não encontrado nesta filial.', 'CRM_SERVICE_NOT_FOUND');
  if (previous.version !== version || previous.status !== transition.from) {
    fail(409, 'O atendimento mudou. Recarregue antes de executar a ação.', 'CRM_SERVICE_STATE_CONFLICT');
  }
  if (action === 'close') {
    const { rows: [resolution] } = await client.query(`SELECT actor_id FROM erp_crm_service_ticket_event
      WHERE company_id = $1 AND branch_id = $2 AND ticket_id = $3 AND version = $4 AND action = 'resolve'`, [...scoped, version]);
    if (previous.createdBy === actor.id || resolution?.actor_id === actor.id) {
      fail(403, 'O encerramento deve ser feito por alguém diferente de quem abriu e resolveu o atendimento.', 'CRM_SERVICE_SEGREGATION_REQUIRED');
    }
  }
  const { rows: [ticket] } = await client.query(`UPDATE erp_crm_service_ticket SET status = $4, version = version + 1,
    updated_at = statement_timestamp(),
    resolved_at = CASE WHEN policy_id IS NULL OR $4 = 'OPEN' THEN NULL
                       WHEN $4 = 'RESOLVED' THEN statement_timestamp() ELSE resolved_at END
    WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${fields}`, [...scoped, transition.to]);
  await writeEvent(client, actor, ticket, action, reason);
  return ticket;
}
