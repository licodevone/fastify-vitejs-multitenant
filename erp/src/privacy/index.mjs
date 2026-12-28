import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = new Set(['privacy_intake', 'privacy_officer', 'privacy_decider', 'privacy_closer']);
const requestTypes = new Set(['ACCESS', 'RECTIFICATION', 'ERASURE', 'RESTRICTION', 'PORTABILITY', 'OBJECTION', 'CONSENT_WITHDRAWAL', 'OTHER']);
const outcomes = new Set(['VERIFIED', 'VERIFICATION_FAILED']);
const decisions = new Set(['APPROVED', 'PARTIALLY_APPROVED', 'DENIED']);
const statuses = new Set(['RECEIVED', ...outcomes, 'DECIDED', 'CLOSED']);
const targetStatuses = new Set(['OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_TARGET', 'CLOSED_ON_TARGET', 'CLOSED_AFTER_TARGET']);
const pageSize = 100;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const transitions = new Map([
  ['verify', { role: 'privacy_officer', from: ['RECEIVED'], field: 'received_iso' }],
  ['decide', { role: 'privacy_decider', from: ['VERIFIED', 'VERIFICATION_FAILED'], field: 'verification_iso' }],
  ['close', { role: 'privacy_closer', from: ['DECIDED'], field: 'decision_iso' }],
]);
const dateColumns = `to_char(r.received_date,'YYYY-MM-DD') AS received_iso, to_char(r.target_date,'YYYY-MM-DD') AS target_iso,
 to_char(r.verification_date,'YYYY-MM-DD') AS verification_iso, to_char(r.decision_date,'YYYY-MM-DD') AS decision_iso,
 to_char(r.closure_date,'YYYY-MM-DD') AS closure_iso`;
const columns = `r.*, ${dateColumns}`;
const registryColumns = `r.id, r.request_type, r.status, ${dateColumns}`;

function authorize(actor, role) {
  if (!roles.has(actor?.role) || (role && actor.role !== role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não pode executar esta operação de privacidade.', 'PRIVACY_ACCESS_DENIED');
  }
}

function identifier(value, field) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value) || value === '00000000-0000-0000-0000-000000000000') {
    fail(400, `Informe ${field} como UUID opaco.`, 'INVALID_PRIVACY_REFERENCE');
  }
  return value;
}

function date(value, field) {
  if (!isBusinessDate(value)) fail(400, `Informe ${field} no formato AAAA-MM-DD.`, 'INVALID_PRIVACY_DATE');
  return value;
}

function registryRow(row) {
  return {
    id: row.id, requestType: row.request_type, status: row.status, receivedDate: row.received_iso, targetDate: row.target_iso,
    verificationDate: row.verification_iso, decisionDate: row.decision_iso, closureDate: row.closure_iso,
    ...(row.target_status ? { targetStatus: row.target_status } : {}),
    ...(row.include_stage_age ? { stageAgeDays: row.stage_age_days } : {}),
    ...(row.include_resolution ? { resolutionDays: row.resolution_days } : {}),
  };
}

function serialize(row) {
  return {
    ...registryRow(row), companyId: row.company_id, branchId: row.branch_id, externalReference: row.external_reference,
    verificationOutcome: row.verification_outcome, decision: row.decision, createdBy: row.created_by,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

async function event(client, id, actor, action, previous, next, effective, { evidence = null, verification = null, decision = null } = {}) {
  await client.query(
    `INSERT INTO erp_privacy_request_event (request_id, actor_id, action, previous_status, next_status,
      effective_date, evidence_reference, verification_outcome, decision)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, actor.id, action, previous, next, effective, evidence, verification, decision],
  );
}

async function readPrivacyRequests(db, actor, {
  status, requestType, requestId, receivedFrom, receivedTo, targetFrom, targetTo, targetStatus, closedFrom, closedTo,
  limit, cursor, stageAge, minStageDays, stageSummary, summary, resolution, minResolutionDays,
}, projection) {
  authorize(actor);
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para a consulta.', 'INVALID_PRIVACY_STATUS');
  }
  if (requestType !== undefined && !requestTypes.has(requestType)) {
    fail(400, 'Informe um tipo de pedido de privacidade válido.', 'INVALID_PRIVACY_TYPE');
  }
  if ((receivedFrom !== undefined && !isBusinessDate(receivedFrom)) || (receivedTo !== undefined && !isBusinessDate(receivedTo))
      || (receivedFrom && receivedTo && receivedFrom > receivedTo)) {
    fail(400, 'Informe um intervalo válido de datas de recebimento.', 'INVALID_PRIVACY_RECEIPT_WINDOW');
  }
  if ((targetFrom !== undefined && !isBusinessDate(targetFrom)) || (targetTo !== undefined && !isBusinessDate(targetTo))
      || (targetFrom && targetTo && targetFrom > targetTo)) {
    fail(400, 'Informe um intervalo válido de datas-alvo.', 'INVALID_PRIVACY_TARGET_WINDOW');
  }
  if ((closedFrom !== undefined && !isBusinessDate(closedFrom)) || (closedTo !== undefined && !isBusinessDate(closedTo))
      || (closedFrom && closedTo && closedFrom > closedTo)) {
    fail(400, 'Informe um intervalo válido de datas de encerramento.', 'INVALID_PRIVACY_CLOSURE_WINDOW');
  }
  if (targetStatus !== undefined && !targetStatuses.has(targetStatus)) {
    fail(400, 'Informe uma situação válida para o prazo atribuído.', 'INVALID_PRIVACY_TARGET_STATUS');
  }
  if (stageAge !== undefined && stageAge !== '1') {
    fail(400, 'Use stageAge=1 para consultar os dias na etapa.', 'INVALID_PRIVACY_STAGE_AGE');
  }
  if (stageSummary !== undefined && stageSummary !== '1') {
    fail(400, 'Use stageSummary=1 para resumir as solicitações abertas por etapa.', 'INVALID_PRIVACY_STAGE_SUMMARY');
  }
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para consultar as contagens do recorte.', 'INVALID_PRIVACY_SUMMARY');
  }
  if (resolution !== undefined && resolution !== '1') {
    fail(400, 'Use resolution=1 para consultar o tempo de encerramento.', 'INVALID_PRIVACY_RESOLUTION');
  }
  const resolutionMinimum = typeof minResolutionDays === 'string' && /^(?:0|[1-9]\d{0,6})$/.test(minResolutionDays)
    ? Number(minResolutionDays) : minResolutionDays;
  if (resolutionMinimum !== undefined && (!Number.isInteger(resolutionMinimum) || resolutionMinimum < 0 || resolutionMinimum > 3652058)) {
    fail(400, 'Informe um mínimo válido de dias até o encerramento.', 'INVALID_PRIVACY_MIN_RESOLUTION_DAYS');
  }
  const includeResolution = resolution === '1' || resolutionMinimum !== undefined;
  const minimum = typeof minStageDays === 'string' && /^(?:0|[1-9]\d{0,6})$/.test(minStageDays) ? Number(minStageDays) : minStageDays;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 0 || minimum > 3652058)) {
    fail(400, 'Informe um mínimo válido de dias na etapa.', 'INVALID_PRIVACY_MIN_STAGE_DAYS');
  }
  const includeStageAge = stageAge === '1' || minimum !== undefined || stageSummary === '1';
  const id = requestId === undefined ? undefined : identifier(requestId, 'o identificador interno do pedido').toLowerCase();
  const size = typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit ?? pageSize;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um tamanho de página entre 1 e 100.', 'INVALID_PRIVACY_PAGE_LIMIT');
  }
  const anchor = cursor === undefined ? undefined : identifier(cursor, 'o cursor da página').toLowerCase();
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(
    `WITH local_clock AS (
       SELECT (statement_timestamp() AT TIME ZONE CASE
         WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
         ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
           THEN 'America/Sao_Paulo' ELSE 'UTC' END) END)::date AS today
       FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
       WHERE branch.company_id = $1 AND branch.id = $2
     ), anchor AS (
       SELECT id, created_at FROM erp_privacy_request WHERE company_id = $1 AND branch_id = $2 AND id = $10::uuid
     ), filtered AS (
     SELECT r.*, deadline.target_status, age.stage_age_days, r.closure_date - r.received_date AS resolution_days
     FROM erp_privacy_request r CROSS JOIN local_clock
     CROSS JOIN LATERAL (
       SELECT CASE WHEN r.target_date IS NULL THEN 'NO_TARGET'
         WHEN r.status = 'CLOSED' AND r.closure_date > r.target_date THEN 'CLOSED_AFTER_TARGET'
         WHEN r.status = 'CLOSED' THEN 'CLOSED_ON_TARGET'
         WHEN r.target_date < local_clock.today THEN 'OVERDUE'
         WHEN r.target_date = local_clock.today THEN 'DUE_TODAY'
         ELSE 'UPCOMING' END AS target_status
     ) deadline
     CROSS JOIN LATERAL (
       SELECT CASE WHEN $13::boolean AND r.status <> 'CLOSED'
         THEN coalesce(r.decision_date, r.verification_date, r.received_date) END AS started_on
     ) stage
     CROSS JOIN LATERAL (
       SELECT CASE WHEN stage.started_on <= local_clock.today THEN local_clock.today - stage.started_on END AS stage_age_days
     ) age
     WHERE r.company_id = $1 AND r.branch_id = $2
     AND ($3::text IS NULL OR r.status = $3) AND ($4::text IS NULL OR r.request_type = $4)
     AND ($6::uuid IS NULL OR r.id = $6)
     AND ($7::date IS NULL OR r.target_date >= $7) AND ($8::date IS NULL OR r.target_date <= $8)
     AND ($9::text IS NULL OR deadline.target_status = $9)
     AND ($12::integer IS NULL OR age.stage_age_days >= $12)
     AND ($15::date IS NULL OR r.closure_date >= $15) AND ($16::date IS NULL OR r.closure_date <= $16)
     AND ($17::date IS NULL OR r.received_date >= $17) AND ($18::date IS NULL OR r.received_date <= $18)
     AND ($20::integer IS NULL OR r.closure_date - r.received_date >= $20)
     ), open_by_stage AS (
       SELECT status, count(*)::text AS count, count(stage_age_days)::text AS "measuredCount",
         count(*) FILTER (WHERE target_status = 'OVERDUE')::text AS "overdueCount",
         min(stage_age_days)::text AS "minimumDays", floor(avg(stage_age_days))::text AS "averageDays",
         max(stage_age_days)::text AS "maximumDays"
       FROM filtered WHERE $21::boolean AND status <> 'CLOSED' GROUP BY status
     ), resolution_by_type AS (
       SELECT request_type AS "requestType", count(*)::text AS count,
         min(resolution_days)::text AS "minimumDays", max(resolution_days)::text AS "maximumDays",
         floor(avg(resolution_days))::text AS "averageDays",
         count(*) FILTER (WHERE target_status = 'CLOSED_ON_TARGET')::text AS "withinTarget",
         count(*) FILTER (WHERE target_status = 'CLOSED_AFTER_TARGET')::text AS "afterTarget",
         count(*) FILTER (WHERE target_status = 'NO_TARGET')::text AS "withoutTarget"
       FROM filtered WHERE $19::boolean AND resolution_days IS NOT NULL GROUP BY request_type
     ), page AS (
       SELECT ${projection}, r.target_status, r.stage_age_days, $13::boolean AS include_stage_age,
         r.resolution_days, $19::boolean AS include_resolution,
         CASE WHEN $11::boolean THEN r.created_at ELSE r.updated_at END AS paging_at
       FROM filtered r WHERE $10::uuid IS NULL OR (r.created_at, r.id) < (SELECT created_at, id FROM anchor)
       ORDER BY paging_at DESC, r.id DESC LIMIT $5
     )
     SELECT page.*, meta.total, meta.summary, meta.resolution_summary, meta.stage_summary,
       ($10::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor)) AS cursor_found
     FROM (SELECT CASE WHEN $11::boolean THEN (SELECT count(*)::text FROM filtered) END AS total,
       CASE WHEN $14::boolean THEN ARRAY(SELECT jsonb_build_object('status', status, 'targetStatus', target_status, 'count', count(*)::text)
         FROM filtered GROUP BY status, target_status ORDER BY status, target_status) END AS summary,
       CASE WHEN $21::boolean THEN ARRAY(SELECT to_jsonb(open_by_stage) FROM open_by_stage ORDER BY status) END AS stage_summary,
       CASE WHEN $19::boolean THEN ARRAY(SELECT to_jsonb(resolution_by_type) FROM resolution_by_type ORDER BY "requestType")
       END AS resolution_summary) meta LEFT JOIN page ON true
     ORDER BY page.paging_at DESC, page.id DESC`, [
      actor.companyId, actor.branchId, status ?? null, requestType ?? null, size + 1, id ?? null, targetFrom ?? null, targetTo ?? null,
      targetStatus ?? null, anchor ?? null, paged, minimum ?? null, includeStageAge, summary === '1', closedFrom ?? null, closedTo ?? null,
      receivedFrom ?? null, receivedTo ?? null, includeResolution, resolutionMinimum ?? null, stageSummary === '1',
    ],
  );
  if (!rows[0].cursor_found) fail(400, 'Informe um cursor da filial consultada.', 'INVALID_PRIVACY_PAGE_CURSOR');
  const filters = { status: status ?? null, requestType: requestType ?? null,
    ...Object.fromEntries(Object.entries({ requestId: id, receivedFrom, receivedTo, targetFrom, targetTo, targetStatus, closedFrom, closedTo, cursor: anchor,
      stageAge, minStageDays: minimum, stageSummary, summary, resolution, minResolutionDays: resolutionMinimum }).filter(([, value]) => value !== undefined)),
    ...(limit === undefined ? {} : { limit: size }) };
  const truncated = rows.length > size;
  const page = rows[0].id ? rows.slice(0, size) : [];
  return { rows: page, filters, truncated, ...(summary === '1' ? { summary: rows[0].summary } : {}),
    ...(stageSummary === '1' ? { stageSummary: rows[0].stage_summary } : {}),
    ...(includeResolution ? { resolutionSummary: rows[0].resolution_summary } : {}),
    ...(paged ? { pagination: { total: rows[0].total, nextCursor: truncated ? page.at(-1).id : null } } : {}) };
}

export async function listPrivacyRequests(db, actor, selection = {}) {
  return (await listPrivacyRequestPage(db, actor, selection)).requests;
}

export async function listPrivacyRequestPage(db, actor, selection = {}) {
  const { rows, pagination, summary, resolutionSummary, stageSummary } = await readPrivacyRequests(db, actor, selection, columns);
  return { requests: rows.map(serialize), ...pagination, ...(summary === undefined ? {} : { summary }),
    ...(stageSummary === undefined ? {} : { stageSummary }),
    ...(resolutionSummary === undefined ? {} : { resolutionSummary }) };
}

export async function exportPrivacyRequestRegistry(db, actor, selection = {}) {
  const { rows, filters, truncated, pagination, summary, resolutionSummary, stageSummary } = await readPrivacyRequests(db, actor, selection, registryColumns);
  return {
    schemaVersion: 1, filters,
    requests: rows.map(registryRow), truncated, ...pagination, ...(summary === undefined ? {} : { summary }),
    ...(stageSummary === undefined ? {} : { stageSummary }),
    ...(resolutionSummary === undefined ? {} : { resolutionSummary }),
  };
}

export async function getPrivacyRequest(db, actor, id) {
  authorize(actor);
  const { rows: [row] } = await db.query(
    `SELECT ${columns}, coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'actorId', e.actor_id,
      'previousStatus', e.previous_status, 'nextStatus', e.next_status, 'effectiveDate', to_char(e.effective_date, 'YYYY-MM-DD'),
      'evidenceReference', e.evidence_reference, 'verificationOutcome', e.verification_outcome,
      'decision', e.decision, 'occurredAt', e.occurred_at) ORDER BY e.id)
      FROM erp_privacy_request_event e WHERE e.request_id = r.id), '[]'::jsonb) AS history
     FROM erp_privacy_request r WHERE r.company_id = $1 AND r.branch_id = $2 AND r.id = $3`,
    [actor.companyId, actor.branchId, identifier(id, 'um pedido')],
  );
  if (!row) fail(404, 'Pedido de privacidade não encontrado nesta filial.', 'PRIVACY_REQUEST_NOT_FOUND');
  return { ...serialize(row), history: row.history };
}

export async function exportPrivacyRequestDossier(db, actor, id) {
  const { id: requestId, companyId, branchId, requestType, status, receivedDate, targetDate, closureDate,
    verificationOutcome, decision, history } = await getPrivacyRequest(db, actor, id);
  const elapsedDays = (start, end) => (Date.parse(end) - Date.parse(start)) / 86_400_000;
  const stages = history.map(({ action, previousStatus, nextStatus, effectiveDate }, index) => ({
    action, previousStatus, nextStatus, effectiveDate,
    daysSincePrevious: index === 0 ? null : elapsedDays(history[index - 1].effectiveDate, effectiveDate),
  }));
  return { schemaVersion: 1, companyId, branchId, requestId, requestType, status, receivedDate, targetDate,
    closureDate, verificationOutcome, decision, stages,
    elapsedToClosureDays: closureDate ? elapsedDays(receivedDate, closureDate) : null,
    closureDaysFromTarget: closureDate && targetDate ? elapsedDays(targetDate, closureDate) : null,
  };
}

export async function createPrivacyRequest(client, actor, { externalReference, requestType, receivedDate, targetDate }) {
  authorize(actor, 'privacy_intake');
  identifier(externalReference, 'a referência externa');
  if (!requestTypes.has(requestType)) fail(400, 'Informe um tipo de pedido de privacidade válido.', 'INVALID_PRIVACY_TYPE');
  date(receivedDate, 'a data de recebimento');
  if (targetDate !== undefined && targetDate !== null && date(targetDate, 'a data-alvo') < receivedDate) {
    fail(409, 'A data-alvo deve ser igual ou posterior ao recebimento.', 'PRIVACY_DATE_ORDER');
  }
  const id = randomUUID();
  const inserted = await client.query(
    `INSERT INTO erp_privacy_request (id, company_id, branch_id, external_reference, request_type, status,
      received_date, target_date, created_by) VALUES ($1, $2, $3, $4, $5, 'RECEIVED', $6, $7, $8)
     ON CONFLICT (company_id, external_reference) DO NOTHING`,
    [id, actor.companyId, actor.branchId, externalReference, requestType, receivedDate, targetDate ?? null, actor.id],
  );
  if (!inserted.rowCount) fail(409, 'A referência externa já está registrada nesta empresa.', 'PRIVACY_REFERENCE_DUPLICATE');
  await event(client, id, actor, 'create', null, 'RECEIVED', receivedDate);
  return getPrivacyRequest(client, actor, id);
}

export async function actOnPrivacyRequest(client, actor, id, action, { effectiveDate, evidenceReference, verificationOutcome, decision }) {
  const transition = transitions.get(action);
  if (!transition) fail(400, 'Ação de privacidade inválida.', 'INVALID_PRIVACY_ACTION');
  authorize(actor, transition.role);
  date(effectiveDate, 'a data da ação');
  const evidence = identifier(evidenceReference, 'a referência de evidência');
  if (action === 'verify' ? !outcomes.has(verificationOutcome) : verificationOutcome !== undefined) {
    fail(400, 'Informe a verificação somente na etapa de verificação.', 'INVALID_PRIVACY_VERIFICATION');
  }
  if (action === 'decide' ? !decisions.has(decision) : decision !== undefined) {
    fail(400, 'Informe a decisão somente na etapa de decisão.', 'INVALID_PRIVACY_DECISION');
  }
  const { rows: [row] } = await client.query(
    `SELECT ${columns} FROM erp_privacy_request r WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
    [actor.companyId, actor.branchId, identifier(id, 'um pedido')],
  );
  if (!row) fail(404, 'Pedido de privacidade não encontrado nesta filial.', 'PRIVACY_REQUEST_NOT_FOUND');
  if (!transition.from.includes(row.status)) fail(409, 'O pedido não está na etapa exigida para a ação.', 'PRIVACY_STATE_CONFLICT');
  if (effectiveDate < row[transition.field]) fail(409, 'A data informada antecede a etapa anterior.', 'PRIVACY_DATE_ORDER');
  if (action === 'decide' && row.verification_outcome === 'VERIFICATION_FAILED' && decision !== 'DENIED') {
    fail(409, 'A verificação sem êxito só permite registrar o indeferimento neste fluxo.', 'PRIVACY_VERIFICATION_REQUIRED');
  }
  const prior = await client.query('SELECT 1 FROM erp_privacy_request_event WHERE request_id = $1 AND actor_id = $2 LIMIT 1',
    [id, actor.id]);
  if (prior.rowCount) fail(403, 'A etapa exige uma identidade independente das etapas anteriores.', 'PRIVACY_SEGREGATION_REQUIRED');
  const next = action === 'verify' ? verificationOutcome : action === 'decide' ? 'DECIDED' : 'CLOSED';
  await client.query(
    `UPDATE erp_privacy_request SET status = $2, updated_at = clock_timestamp(),
      verification_outcome = CASE WHEN $3 = 'verify' THEN $2 ELSE verification_outcome END,
      verification_date = CASE WHEN $3 = 'verify' THEN $4::date ELSE verification_date END,
      decision = CASE WHEN $3 = 'decide' THEN $5 ELSE decision END,
      decision_date = CASE WHEN $3 = 'decide' THEN $4::date ELSE decision_date END,
      closure_date = CASE WHEN $3 = 'close' THEN $4::date ELSE closure_date END
     WHERE id = $1`, [id, next, action, effectiveDate, decision ?? null],
  );
  await event(client, id, actor, action, row.status, next, effectiveDate, {
    evidence, verification: verificationOutcome ?? null, decision: decision ?? null,
  });
  return getPrivacyRequest(client, actor, id);
}
