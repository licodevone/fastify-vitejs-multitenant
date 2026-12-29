import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const roles = new Set(['regulatory_analyst', 'regulatory_reviewer', 'regulatory_release']);
const statuses = new Set(['DRAFT', 'PREPARED', 'SIMULATED', 'IN_REVIEW', 'APPROVED', 'ACTIVATION_RECORDED']);
const reviewOutcomes = new Map([['ALL', null], ['NO_DECISION', 'NONE'], ['APPROVED', 'approve'], ['CHANGES_REQUESTED', 'request_changes']]);
const deadlineStatuses = new Set(['OVERDUE', 'DUE_TODAY', 'UPCOMING']);
const deadlineEvidenceStatuses = new Set(['PREPARATION_MISSING', 'SIMULATION_MISSING', 'COMPLETE']);
const currentCycleEvidence = `SELECT max(event.evidence_reference) FILTER (WHERE event.action = 'prepare') AS preparation,
  max(event.evidence_reference) FILTER (WHERE event.action = 'simulate') AS simulation
  FROM erp_regulatory_change_event event WHERE event.change_id = c.id AND event.action IN ('prepare', 'simulate')
    AND event.id > (SELECT coalesce(max(reset.id), 0) FROM erp_regulatory_change_event reset
      WHERE reset.change_id = c.id AND reset.next_status = 'DRAFT')`;
const deadlineEvidenceStatus = `CASE WHEN evidence.preparation IS NULL THEN 'PREPARATION_MISSING'
  WHEN evidence.simulation IS NULL THEN 'SIMULATION_MISSING' ELSE 'COMPLETE' END`;
const registryLimit = 100;
const analystActions = ['create', 'revise', 'prepare', 'simulate', 'submit'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const columns = "c.*, to_char(c.effective_date, 'YYYY-MM-DD') AS effective_iso";
const branchTimeZone = `CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
  ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
    THEN 'America/Sao_Paulo' ELSE 'UTC' END) END`;
const transitions = new Map([
  ['revise', { role: 'regulatory_analyst', from: 'DRAFT', to: 'DRAFT' }],
  ['prepare', { role: 'regulatory_analyst', from: 'DRAFT', to: 'PREPARED', evidence: true }],
  ['simulate', { role: 'regulatory_analyst', from: 'PREPARED', to: 'SIMULATED', evidence: true }],
  ['submit', { role: 'regulatory_analyst', from: 'SIMULATED', to: 'IN_REVIEW' }],
  ['request_changes', { role: 'regulatory_reviewer', from: 'IN_REVIEW', to: 'DRAFT', independentOf: analystActions }],
  ['approve', { role: 'regulatory_reviewer', from: 'IN_REVIEW', to: 'APPROVED', independentOf: analystActions }],
  ['record_activation', { role: 'regulatory_release', from: 'APPROVED', to: 'ACTIVATION_RECORDED', evidence: true,
    independentOf: [...analystActions, 'request_changes', 'approve'] }],
]);

function authorize(actor, role) {
  if (!roles.has(actor?.role) || (role && actor.role !== role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem acesso a esta operação regulatória.', 'REGULATORY_ACCESS_DENIED');
  }
}

function identifier(id) {
  if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id)) fail(400, 'Informe uma mudança regulatória válida.', 'INVALID_REGULATORY_IDENTIFIER');
  return id;
}

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, `Informe ${field} com até ${max} caracteres.`, 'INVALID_REGULATORY_INPUT');
  }
  return value.trim();
}

function normalizeSourceUrl(value) {
  const input = text(value, 'o endereço da fonte', 2000);
  const authority = /^https:\/\/([^/?#]+)/i.exec(input)?.[1];
  if (!authority || authority.includes('@') || /[\\\s\u0000-\u001f\u007f]/.test(input)) {
    fail(400, 'Informe uma URL HTTPS explícita, sem credenciais ou espaços.', 'INVALID_REGULATORY_SOURCE');
  }
  let parsed;
  try { parsed = new URL(input); } catch {
    fail(400, 'O endereço HTTPS da fonte é inválido.', 'INVALID_REGULATORY_SOURCE');
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.href.length > 2000) {
    fail(400, 'Informe uma URL HTTPS válida e sem credenciais.', 'INVALID_REGULATORY_SOURCE');
  }
  return parsed.href;
}

function normalizeJurisdiction(value) {
  const jurisdiction = text(value, 'a jurisdição', 40).toUpperCase();
  if (!/^[A-Z]{2}(?:-[A-Z0-9]{1,12})*$/.test(jurisdiction)) {
    fail(400, 'Informe a jurisdição como país ou subdivisão, por exemplo BR ou BR-SP.', 'INVALID_REGULATORY_JURISDICTION');
  }
  return jurisdiction;
}

function fields(payload) {
  const jurisdiction = normalizeJurisdiction(payload.jurisdiction);
  if (!isBusinessDate(payload.effectiveDate)) fail(400, 'Informe a vigência no formato AAAA-MM-DD.', 'INVALID_REGULATORY_DATE');
  return {
    title: text(payload.title, 'o título', 160), jurisdiction, effectiveDate: payload.effectiveDate,
    sourceUrl: normalizeSourceUrl(payload.sourceUrl), impact: text(payload.impact, 'a avaliação de impacto', 2000),
  };
}

function details(row) {
  return { title: row.title, jurisdiction: row.jurisdiction, effectiveDate: row.effective_iso, sourceUrl: row.source_url, impact: row.impact };
}

function serialize(row) {
  return {
    id: row.id, companyId: row.company_id, branchId: row.branch_id, ...details(row), status: row.status,
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

async function event(client, id, actor, action, previous, next, reason = null, evidenceReference = null, revision = null) {
  await client.query(
    `INSERT INTO erp_regulatory_change_event (change_id, actor_id, action, previous_status, next_status, reason, evidence_reference, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, actor.id, action, previous, next, reason, evidenceReference, revision],
  );
}

function validateEffectiveWindow(effectiveFrom, effectiveTo) {
  if ((effectiveFrom !== undefined && !isBusinessDate(effectiveFrom)) || (effectiveTo !== undefined && !isBusinessDate(effectiveTo))
      || (effectiveFrom && effectiveTo && effectiveFrom > effectiveTo)) {
    fail(400, 'Informe um intervalo válido de vigência para as mudanças.', 'INVALID_REGULATORY_EFFECTIVE_WINDOW');
  }
}

function titleFilter(title) {
  const search = title === undefined ? undefined : text(title, 'o trecho do título', 160);
  if (search?.includes('\0')) fail(400, 'Informe um trecho de título válido.', 'INVALID_REGULATORY_INPUT');
  return search;
}

async function readRegulatoryRegistry(db, actor, {
  status, jurisdiction, title, effectiveFrom, effectiveTo, evidenceReference, decidedFrom, decidedTo, reviewOutcome, limit, cursor, summary,
} = {}) {
  authorize(actor);
  if (status !== undefined && !statuses.has(status)) {
    fail(400, 'Informe uma situação válida para a mudança regulatória.', 'INVALID_REGULATORY_STATUS');
  }
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para consultar o resumo por jurisdição e etapa.', 'INVALID_REGULATORY_REGISTRY_SUMMARY');
  }
  if (reviewOutcome !== undefined && !reviewOutcomes.has(reviewOutcome)) {
    fail(400, 'Selecione um resultado válido para o último parecer regulatório.', 'INVALID_REGULATORY_REVIEW_OUTCOME');
  }
  const code = jurisdiction === undefined ? undefined : normalizeJurisdiction(jurisdiction);
  const search = titleFilter(title);
  validateEffectiveWindow(effectiveFrom, effectiveTo);
  if ((decidedFrom !== undefined && !isBusinessDate(decidedFrom)) || (decidedTo !== undefined && !isBusinessDate(decidedTo))
      || (decidedFrom && decidedTo && decidedFrom > decidedTo)) {
    fail(400, 'Informe um intervalo válido de datas do último parecer em UTC.', 'INVALID_REGULATORY_DECIDED_WINDOW');
  }
  const evidence = evidenceReference === undefined ? undefined : text(evidenceReference, 'a referência da evidência', 400);
  if (evidence?.includes('\0')) fail(400, 'Informe uma referência da evidência válida.', 'INVALID_REGULATORY_INPUT');
  const pageSize = limit === undefined ? registryLimit : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > registryLimit) {
    fail(400, 'Informe um limite de 1 a 100 mudanças.', 'INVALID_REGULATORY_REGISTRY_LIMIT');
  }
  const position = typeof cursor === 'string' && cursor.length === 64 ? cursor.split('|') : [];
  const [cursorTime, cursorId] = position;
  if (cursor !== undefined && (position.length !== 2 || !uuid.test(cursorId) || !isBusinessDate(cursorTime.slice(0, 10))
      || !/^.{10}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/.test(cursorTime))) {
    fail(400, 'Informe um cursor válido para o registro de mudanças.', 'INVALID_REGULATORY_REGISTRY_CURSOR');
  }
  const showPage = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(
    `WITH filtered AS NOT MATERIALIZED (
      SELECT c.*, decision.action AS review_action, decision.occurred_at AS review_occurred_at
      FROM erp_regulatory_change c
      LEFT JOIN LATERAL (
        SELECT event.action, event.occurred_at FROM erp_regulatory_change_event event
        WHERE ($12::date IS NOT NULL OR $13::date IS NOT NULL OR $15::boolean)
          AND event.change_id = c.id AND event.action IN ('approve', 'request_changes')
        ORDER BY event.id DESC LIMIT 1
      ) decision ON true
      WHERE company_id = $1 AND branch_id = $2
        AND ($3::text IS NULL OR c.status = $3) AND ($5::text IS NULL OR c.jurisdiction = $5)
        AND ($6::date IS NULL OR c.effective_date >= $6) AND ($7::date IS NULL OR c.effective_date <= $7)
        AND ($8::text IS NULL OR EXISTS (SELECT 1 FROM erp_regulatory_change_event event
          WHERE event.change_id = c.id AND strpos(lower(event.evidence_reference), lower($8)) > 0))
        AND ($12::date IS NULL OR decision.occurred_at >= ($12::date::timestamp AT TIME ZONE 'UTC'))
        AND ($13::date IS NULL OR decision.occurred_at < (($13::date + 1)::timestamp AT TIME ZONE 'UTC'))
        AND ($16::text IS NULL OR coalesce(decision.action, 'NONE') = $16)
        AND ($17::text IS NULL OR strpos(lower(c.title), lower($17)) > 0)
    ), page AS (
      SELECT * FROM filtered WHERE ($9::timestamptz IS NULL OR (updated_at, id) < ($9, $10::uuid))
      ORDER BY updated_at DESC, id DESC LIMIT $4
    ), jurisdiction_totals AS (
      SELECT jurisdiction, status, count(*) AS count
      FROM filtered WHERE $14::boolean GROUP BY jurisdiction, status
    ), totals AS (
      SELECT CASE WHEN $11::boolean THEN (SELECT count(*)::text FROM filtered) END AS "filteredCount",
        CASE WHEN $14::boolean THEN (SELECT jsonb_build_object(
          'total', coalesce(sum(count), 0)::text,
          'groups', coalesce(jsonb_agg(jsonb_build_object('jurisdiction', jurisdiction, 'status', status, 'total', count::text)
            ORDER BY jurisdiction, status), '[]'::jsonb)
        ) FROM jurisdiction_totals) END AS summary
    )
    SELECT ${columns}, totals."filteredCount", totals.summary,
      to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
    FROM totals LEFT JOIN page c ON true ORDER BY c.updated_at DESC, c.id DESC`, [
      actor.companyId, actor.branchId, status ?? null, pageSize + 1, code ?? null, effectiveFrom ?? null, effectiveTo ?? null,
      evidence ?? null, cursorTime ?? null, cursorId ?? null, showPage, decidedFrom ?? null, decidedTo ?? null, summary === '1',
      reviewOutcome !== undefined, reviewOutcomes.get(reviewOutcome) ?? null, search ?? null,
    ],
  );
  const page = rows[0].id ? rows.slice(0, pageSize) : [];
  const truncated = rows.length > pageSize;
  const last = page.at(-1);
  const filters = { status: status ?? null,
    ...Object.fromEntries(Object.entries({ jurisdiction: code, title: search, effectiveFrom, effectiveTo, evidenceReference: evidence, decidedFrom, decidedTo,
      reviewOutcome, limit: limit === undefined ? undefined : pageSize, cursor, summary }).filter(([, value]) => value !== undefined)) };
  const changes = page.map(row => ({
    ...serialize(row),
    ...(reviewOutcome === undefined ? {} : { latestReview: row.review_action === null ? null : {
      outcome: row.review_action === 'approve' ? 'APPROVED' : 'CHANGES_REQUESTED', occurredAt: row.review_occurred_at,
    } }),
  }));
  return { filters, changes, truncated, ...(summary === '1' ? { summary: rows[0].summary } : {}),
    ...(showPage ? { filteredCount: rows[0].filteredCount,
    nextCursor: truncated ? `${last.cursor_time}|${last.id}` : null } : {}) };
}

export async function listRegulatoryChanges(db, actor, selection) {
  const { changes } = await readRegulatoryRegistry(db, actor, selection);
  return changes;
}

export async function listRegulatoryChangeRegistry(db, actor, selection) {
  const { changes, filteredCount, nextCursor, truncated, summary } = await readRegulatoryRegistry(db, actor, selection);
  return { changes, ...(summary === undefined ? {} : { summary }),
    ...(filteredCount === undefined ? {} : { filteredCount, nextCursor, truncated }) };
}

export async function exportRegulatoryRegistry(db, actor, selection) {
  return { schemaVersion: 1, ...await readRegulatoryRegistry(db, actor, selection) };
}

function overdueDayBound(value) {
  if (value === undefined) return null;
  const parsed = typeof value === 'string' && /^[1-9]\d{0,6}$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3652058) {
    fail(400, 'Informe uma quantidade inteira e positiva de dias de atraso.', 'INVALID_REGULATORY_OVERDUE_RANGE');
  }
  return parsed;
}

async function readRegulatoryDeadlines(db, actor, {
  days = 30, jurisdiction, status, deadlineStatus, overdueFrom, overdueTo, effectiveFrom, effectiveTo, title, evidenceStatus, limit, cursor,
} = {}) {
  authorize(actor);
  const horizon = typeof days === 'string' && /^[1-9]\d{0,2}$/.test(days) ? Number(days) : days;
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 180) {
    fail(400, 'Informe um horizonte de 1 a 180 dias.', 'INVALID_REGULATORY_DEADLINE_HORIZON');
  }
  const jurisdictionCode = jurisdiction === undefined ? null : normalizeJurisdiction(jurisdiction);
  const search = titleFilter(title);
  validateEffectiveWindow(effectiveFrom, effectiveTo);
  if (status !== undefined && (!statuses.has(status) || status === 'ACTIVATION_RECORDED')) {
    fail(400, 'Informe uma etapa válida para uma mudança em aberto.', 'INVALID_REGULATORY_STATUS');
  }
  if (deadlineStatus !== undefined && !deadlineStatuses.has(deadlineStatus)) {
    fail(400, 'Informe uma situação de prazo válida.', 'INVALID_REGULATORY_DEADLINE_STATUS');
  }
  if (evidenceStatus !== undefined && !deadlineEvidenceStatuses.has(evidenceStatus)) {
    fail(400, 'Informe uma situação válida para as evidências do ciclo atual.', 'INVALID_REGULATORY_DEADLINE_EVIDENCE_STATUS');
  }
  const oldest = overdueDayBound(overdueTo);
  const youngest = overdueDayBound(overdueFrom);
  if (youngest !== null && oldest !== null && youngest > oldest) {
    fail(400, 'Informe os limites de dias de atraso em ordem crescente.', 'INVALID_REGULATORY_OVERDUE_RANGE');
  }
  const pageSize = limit === undefined ? registryLimit
    : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > registryLimit) {
    fail(400, 'Informe um limite de 1 a 100 mudanças.', 'INVALID_REGULATORY_DEADLINE_LIMIT');
  }
  const position = typeof cursor === 'string' && cursor.length === 47 ? cursor.split('|') : [];
  const [cursorDate, cursorId] = position;
  if (cursor !== undefined && (position.length !== 2 || !isBusinessDate(cursorDate) || !uuid.test(cursorId))) {
    fail(400, 'Informe um cursor válido para a fila de prazos.', 'INVALID_REGULATORY_DEADLINE_CURSOR');
  }
  const { rows } = await db.query(`WITH zone AS (
    SELECT ${branchTimeZone} AS time_zone
    FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
    WHERE branch.company_id = $1 AND branch.id = $2
  ), local_clock AS (
    SELECT time_zone, (statement_timestamp() AT TIME ZONE time_zone)::date AS as_of FROM zone
  ), classified AS (
    SELECT change.*, CASE WHEN effective_date < clock.as_of THEN 'OVERDUE'
      WHEN effective_date = clock.as_of THEN 'DUE_TODAY' ELSE 'UPCOMING' END AS deadline_status
    FROM local_clock clock CROSS JOIN erp_regulatory_change change
    WHERE company_id = $1 AND branch_id = $2 AND status <> 'ACTIVATION_RECORDED'
      AND effective_date <= clock.as_of + $3::integer
      AND ($4::text IS NULL OR jurisdiction = $4)
      AND ($5::text IS NULL OR status = $5)
      AND ($12::date IS NULL OR effective_date >= $12)
      AND ($13::date IS NULL OR effective_date <= $13)
      AND ($14::text IS NULL OR strpos(lower(change.title), lower($14)) > 0)
      AND (($10::int IS NULL AND $11::int IS NULL) OR (effective_date < clock.as_of
        AND ($10::int IS NULL OR clock.as_of - effective_date >= $10)
        AND ($11::int IS NULL OR clock.as_of - effective_date <= $11)))
  ), filtered AS (
    SELECT c.* FROM classified c WHERE ($6::text IS NULL OR deadline_status = $6)
      AND ($15::text IS NULL OR EXISTS (SELECT 1 FROM LATERAL (${currentCycleEvidence}) evidence
        WHERE (${deadlineEvidenceStatus}) = $15))
  ), deadline_counts AS (
    SELECT status, deadline_status, count(*)::text AS total FROM filtered GROUP BY status, deadline_status
  ), summary AS (
    SELECT coalesce(jsonb_agg(jsonb_build_object('status', status, 'deadlineStatus', deadline_status, 'total', total)
      ORDER BY status, deadline_status), '[]'::jsonb) AS groups FROM deadline_counts
  ), page AS (
    SELECT * FROM filtered WHERE ($8::date IS NULL OR (effective_date, id) > ($8::date, $9::uuid))
    ORDER BY effective_date, id LIMIT $7
  )
  SELECT ${columns}, clock.time_zone AS "timeZone", to_char(clock.as_of, 'YYYY-MM-DD') AS "asOf",
    to_char(clock.as_of + $3::integer, 'YYYY-MM-DD') AS through, summary.groups,
    ($9::uuid IS NULL OR EXISTS (
      SELECT 1 FROM erp_regulatory_change
      WHERE company_id = $1 AND branch_id = $2 AND id = $9::uuid AND effective_date = $8::date
        AND ($4::text IS NULL OR jurisdiction = $4)
    )) AS "cursorFound",
    c.effective_date - clock.as_of AS "daysUntilEffective", evidence.preparation, evidence.simulation,
    CASE WHEN $15::text IS NOT NULL THEN ${deadlineEvidenceStatus} END AS "evidenceStatus"
    FROM local_clock clock CROSS JOIN summary LEFT JOIN page c ON true
    LEFT JOIN LATERAL (${currentCycleEvidence}) evidence ON true ORDER BY c.effective_date, c.id`, [
    actor.companyId, actor.branchId, horizon, jurisdictionCode, status ?? null, deadlineStatus ?? null,
    pageSize + 1, cursorDate ?? null, cursorId ?? null, youngest, oldest, effectiveFrom ?? null, effectiveTo ?? null, search ?? null,
    evidenceStatus ?? null,
  ]);
  if (!rows.length) fail(404, 'Filial não encontrada.', 'REGULATORY_BRANCH_NOT_FOUND');
  const { asOf, through, timeZone, groups, cursorFound } = rows[0];
  if (!cursorFound) fail(400, 'Informe um cursor da filial e da jurisdição consultadas.', 'INVALID_REGULATORY_DEADLINE_CURSOR');
  const changes = rows[0].id ? rows.slice(0, pageSize).map(row => ({
    ...serialize(row), daysUntilEffective: row.daysUntilEffective,
    deadlineStatus: row.deadline_status,
    evidence: { preparation: row.preparation, simulation: row.simulation },
    ...(evidenceStatus === undefined ? {} : { evidenceStatus: row.evidenceStatus }),
  })) : [];
  const truncated = rows.length > pageSize;
  const last = changes.at(-1);
  const nextCursor = truncated ? `${last.effectiveDate}|${last.id}` : null;
  return {
    report: { asOf, through, timeZone, days: horizon, changes, truncated, nextCursor,
      summary: { total: String(groups.reduce((total, group) => total + BigInt(group.total), 0n)), groups } },
    filters: { days: horizon, jurisdiction: jurisdictionCode, ...(status ? { status } : {}),
      ...(effectiveFrom === undefined ? {} : { effectiveFrom }), ...(effectiveTo === undefined ? {} : { effectiveTo }),
      ...(search === undefined ? {} : { title: search }),
      ...(evidenceStatus === undefined ? {} : { evidenceStatus }),
      ...(youngest !== null ? { overdueFrom: youngest } : {}), ...(oldest !== null ? { overdueTo: oldest } : {}),
      ...(deadlineStatus ? { deadlineStatus } : {}), ...(limit !== undefined ? { limit: pageSize } : {}),
      ...(cursor !== undefined ? { cursor } : {}) },
  };
}

export async function listRegulatoryDeadlines(db, actor, options) {
  const { report } = await readRegulatoryDeadlines(db, actor, options);
  return report;
}

export async function exportRegulatoryDeadlines(db, actor, options) {
  const { report, filters } = await readRegulatoryDeadlines(db, actor, options);
  return { schemaVersion: 1, ...report, filters };
}

function transitionBlocker(actor, status, transition, participated = false) {
  if (actor.role !== transition.role) return 'REGULATORY_ACCESS_DENIED';
  if (status !== transition.from) return 'REGULATORY_STATE_CONFLICT';
  return participated ? 'REGULATORY_SEGREGATION_REQUIRED' : null;
}

export async function getRegulatoryChange(db, actor, id, { asOf, actions } = {}) {
  authorize(actor);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_REGULATORY_DOSSIER_CUTOFF');
  }
  if (actions !== undefined && actions !== '1') {
    fail(400, 'Use actions=1 para consultar as ações regulatórias disponíveis.', 'INVALID_REGULATORY_ACTION_DIAGNOSIS');
  }
  const { rows: [row] } = await db.query(
    `WITH cutoff AS (SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at)
      SELECT ${columns}, future.previous_details, zone.time_zone, to_char(activation.local_date, 'YYYY-MM-DD') AS activation_date,
      activation.local_date - coalesce((future.previous_details->>'effectiveDate')::date, c.effective_date) AS activation_offset_days,
      coalesce((SELECT jsonb_agg(jsonb_build_object('action', e.action, 'actorId', e.actor_id,
      'previousStatus', e.previous_status, 'nextStatus', e.next_status, 'reason', e.reason,
      'evidenceReference', e.evidence_reference, 'details', e.details, 'occurredAt', e.occurred_at) ORDER BY e.id)
      FROM erp_regulatory_change_event e WHERE e.change_id = c.id AND (ends_at IS NULL OR e.occurred_at < ends_at)), '[]'::jsonb) AS history
     FROM erp_regulatory_change c CROSS JOIN cutoff
     JOIN erp_branch branch ON branch.company_id = c.company_id AND branch.id = c.branch_id
     LEFT JOIN erp_accounting_policy policy ON policy.company_id = c.company_id
     CROSS JOIN LATERAL (SELECT ${branchTimeZone} AS time_zone) zone
     LEFT JOIN LATERAL (
       SELECT e.details->'before' AS previous_details
       FROM erp_regulatory_change_event e WHERE e.change_id = c.id AND e.action = 'revise' AND e.occurred_at >= ends_at
       ORDER BY e.id LIMIT 1
     ) future ON true
     LEFT JOIN LATERAL (
       SELECT (e.occurred_at AT TIME ZONE zone.time_zone)::date AS local_date
       FROM erp_regulatory_change_event e WHERE e.change_id = c.id AND e.action = 'record_activation'
         AND (ends_at IS NULL OR e.occurred_at < ends_at)
       ORDER BY e.id DESC LIMIT 1
     ) activation ON true
     WHERE c.company_id = $1 AND c.branch_id = $2 AND c.id = $3 AND (ends_at IS NULL OR c.created_at < ends_at)`,
    [actor.companyId, actor.branchId, identifier(id), asOf ?? null],
  );
  if (!row) fail(404, 'Mudança regulatória não encontrada nesta filial.', 'REGULATORY_CHANGE_NOT_FOUND');
  const activationTiming = row.activation_date === null ? null : {
    localDate: row.activation_date, timeZone: row.time_zone, daysFromEffective: row.activation_offset_days,
  };
  const change = { ...serialize(row), history: row.history, activationTiming };
  if (asOf !== undefined) {
    const last = row.history.at(-1);
    Object.assign(change, row.previous_details, { status: last?.nextStatus ?? 'DRAFT',
      updatedAt: last ? new Date(last.occurredAt) : change.createdAt, asOf });
  }
  if (actions === '1') {
    const ownActions = new Set(row.history.filter(event => event.actorId === actor.id).map(event => event.action));
    change.actions = Object.fromEntries([...transitions].map(([action, transition]) => {
      const blocker = asOf ? 'REGULATORY_HISTORICAL_READ_ONLY' : transitionBlocker(actor, change.status, transition,
        transition.independentOf?.some(step => ownActions.has(step)));
      return [action, { allowed: blocker === null, blocker }];
    }));
  }
  return change;
}

export async function exportRegulatoryChangeDossier(db, actor, id, selection) {
  return { schemaVersion: 1, change: await getRegulatoryChange(db, actor, id, selection) };
}

function reviewCycle(events, number, openedAt) {
  const byAction = new Map(events.map(entry => [entry.action, entry]));
  const fact = action => {
    const entry = byAction.get(action);
    return entry ? { actorId: entry.actorId, occurredAt: entry.occurredAt, reason: entry.reason,
      evidenceReference: entry.evidenceReference } : null;
  };
  return { number, openedAt, preparation: fact('prepare'), simulation: fact('simulate'),
    submission: fact('submit'), approval: fact('approve'), activation: fact('record_activation') };
}

function cycleTiming(cycle) {
  const minutesBetween = (from, to) => {
    const elapsed = Date.parse(to) - Date.parse(from);
    return Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed / 60_000) : null;
  };
  const decision = cycle.approval ?? cycle.decision;
  return {
    openingToPreparationMinutes: minutesBetween(cycle.openedAt, cycle.preparation?.occurredAt),
    preparationToSimulationMinutes: minutesBetween(cycle.preparation?.occurredAt, cycle.simulation?.occurredAt),
    simulationToSubmissionMinutes: minutesBetween(cycle.simulation?.occurredAt, cycle.submission?.occurredAt),
    submissionToDecisionMinutes: minutesBetween(cycle.submission?.occurredAt, decision?.occurredAt),
    approvalToActivationMinutes: minutesBetween(cycle.approval?.occurredAt, cycle.activation?.occurredAt),
  };
}

export async function compareRegulatoryReviewCycles(db, actor, id, { includeTiming, asOf } = {}) {
  authorize(actor);
  if (includeTiming !== undefined && includeTiming !== '1') {
    fail(400, 'Use includeTiming=1 para consultar os tempos dos ciclos.', 'INVALID_REGULATORY_REVIEW_TIMING');
  }
  const change = await getRegulatoryChange(db, actor, id, { asOf });
  const cutoff = asOf === undefined ? {} : { asOf };
  const { history } = change;
  const returns = history.flatMap((entry, index) => entry.action === 'request_changes' ? [index] : []);
  const lastReturn = returns.at(-1);
  const earlierReturn = returns.at(-2);
  const events = history.slice((lastReturn ?? -1) + 1);
  const currentCycle = reviewCycle(events, returns.length + 1, history[lastReturn]?.occurredAt ?? change.createdAt);
  if (lastReturn === undefined) {
    return { schemaVersion: 1, changeId: change.id, status: change.status, ...cutoff, currentCycle, returnedCycle: null, changes: [],
      ...(includeTiming === '1' ? { timing: { current: cycleTiming(currentCycle), returned: null } } : {}) };
  }
  const decision = history[lastReturn];
  const returnedCycle = {
    ...reviewCycle(history.slice((earlierReturn ?? -1) + 1, lastReturn), returns.length,
      history[earlierReturn]?.occurredAt ?? change.createdAt),
    decision: { actorId: decision.actorId, occurredAt: decision.occurredAt, reason: decision.reason },
  };
  const baseline = events.find(entry => entry.action === 'revise')?.details?.before;
  const changes = baseline ? Object.entries(baseline)
    .filter(([field, before]) => change[field] !== before)
    .map(([field, before]) => ({ field, before, after: change[field] })) : [];
  return { schemaVersion: 1, changeId: change.id, status: change.status, ...cutoff, currentCycle, returnedCycle, changes,
    ...(includeTiming === '1' ? { timing: { current: cycleTiming(currentCycle), returned: cycleTiming(returnedCycle) } } : {}) };
}

export async function createRegulatoryChange(client, actor, payload) {
  authorize(actor, 'regulatory_analyst');
  const entry = fields(payload);
  const id = randomUUID();
  await client.query(
    `INSERT INTO erp_regulatory_change (id, company_id, branch_id, title, jurisdiction, effective_date,
      source_url, impact, status, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'DRAFT', $9)`,
    [id, actor.companyId, actor.branchId, entry.title, entry.jurisdiction, entry.effectiveDate, entry.sourceUrl, entry.impact, actor.id],
  );
  await event(client, id, actor, 'create', null, 'DRAFT');
  return getRegulatoryChange(client, actor, id);
}

export async function actOnRegulatoryChange(client, actor, id, action, payload) {
  const transition = transitions.get(action);
  if (!transition) fail(400, 'Ação regulatória inválida.', 'INVALID_REGULATORY_ACTION');
  authorize(actor, transition.role);
  const reason = text(payload.reason, 'a justificativa', 400);
  const evidence = transition.evidence ? text(payload.evidenceReference, 'a referência da evidência', 400) : null;
  if (!transition.evidence && payload.evidenceReference !== undefined) {
    fail(400, 'Esta ação não recebe uma referência de evidência.', 'INVALID_REGULATORY_INPUT');
  }
  const { rows: [row] } = await client.query(
    `SELECT ${columns} FROM erp_regulatory_change c WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
    [actor.companyId, actor.branchId, identifier(id)],
  );
  if (!row) fail(404, 'Mudança regulatória não encontrada nesta filial.', 'REGULATORY_CHANGE_NOT_FOUND');
  if (transitionBlocker(actor, row.status, transition) === 'REGULATORY_STATE_CONFLICT') {
    fail(409, 'A mudança não está na etapa exigida para a ação.', 'REGULATORY_STATE_CONFLICT');
  }
  if (transition.independentOf) {
    const { rowCount } = await client.query(
      'SELECT 1 FROM erp_regulatory_change_event WHERE change_id = $1 AND actor_id = $2 AND action = ANY($3::text[]) LIMIT 1',
      [id, actor.id, transition.independentOf],
    );
    if (transitionBlocker(actor, row.status, transition, rowCount > 0) === 'REGULATORY_SEGREGATION_REQUIRED') {
      fail(403, 'A etapa exige uma identidade independente das etapas anteriores.', 'REGULATORY_SEGREGATION_REQUIRED');
    }
  }
  let revision = null;
  if (action === 'revise') {
    const before = details(row);
    const after = fields({ ...before, ...payload });
    if (Object.keys(before).every(key => before[key] === after[key])) fail(400, 'Altere ao menos um campo da mudança.', 'INVALID_REGULATORY_INPUT');
    revision = { before, after };
    await client.query(
      `UPDATE erp_regulatory_change SET title = $2, jurisdiction = $3, effective_date = $4, source_url = $5,
        impact = $6, updated_at = clock_timestamp() WHERE id = $1`, [id, after.title, after.jurisdiction, after.effectiveDate, after.sourceUrl, after.impact],
    );
  } else {
    await client.query(
      'UPDATE erp_regulatory_change SET status = $2, updated_at = clock_timestamp() WHERE id = $1', [id, transition.to],
    );
  }
  await event(client, id, actor, action, row.status, transition.to, reason, evidence, revision);
  return getRegulatoryChange(client, actor, id);
}
