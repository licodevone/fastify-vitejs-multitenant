import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const readRoles = ['manufacturing_planner', 'manufacturing_manager'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const resourceCode = /^[A-Z0-9][A-Z0-9._-]{0,59}$/;
const schedulePageSize = 200;
const time = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const resourceColumns = 'id, code, name, created_by AS "createdBy", created_at AS "createdAt"';
const calendarColumns = `resource_id AS "resourceId", to_char(work_date, 'YYYY-MM-DD') AS date,
  status, left(opens_at::text, 5) AS "opensAt", left(closes_at::text, 5) AS "closesAt", revision,
  reason, created_by AS "createdBy", created_at AS "createdAt"`;
const weeklyColumns = `resource_id AS "resourceId", to_char(effective_from, 'YYYY-MM-DD') AS "effectiveFrom",
  weekday, status, left(opens_at::text, 5) AS "opensAt", left(closes_at::text, 5) AS "closesAt", revision,
  reason, created_by AS "createdBy", created_at AS "createdAt"`;
const slotFields = `slot.id, slot.order_id AS "orderId", slot.sku, slot.step_sequence AS "stepSequence",
  slot.step_description AS "stepDescription", slot.resource_id AS "resourceId", resource.code AS "resourceCode",
  resource.name AS "resourceName", slot.minutes, slot.starts_at AS "startsAt", slot.ends_at AS "endsAt",
  slot.time_zone AS "timeZone", slot.reason, slot.created_by AS "createdBy", slot.created_at AS "createdAt"`;
const slotColumns = `${slotFields}, slot.status,
  slot.cancelled_by AS "cancelledBy", slot.cancelled_at AS "cancelledAt", slot.cancellation_reason AS "cancellationReason"`;
const zoneQuery = `SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
  ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
    THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
  FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
  WHERE branch.company_id = $1 AND branch.id = $2`;

function authorize(actor, roles = readRoles) {
  if (!roles.includes(actor?.role)) fail(403, 'Perfil sem acesso à agenda de produção.', 'PRODUCTION_SCHEDULE_ACCESS_DENIED');
  return [actor.companyId, actor.branchId];
}

function text(value, label, max) {
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length < 1 || value.trim().length > max) {
    fail(400, `Informe ${label} com até ${max} caracteres.`, 'INVALID_PRODUCTION_SCHEDULE_TEXT');
  }
  return value.trim();
}

function identifier(value, message, code) {
  if (typeof value !== 'string' || value.length !== 36 || !uuid.test(value)) fail(404, message, code);
  return value;
}

function inputFields(input, expected) {
  if (Object.keys(input).some(key => !expected.includes(key))) {
    fail(400, 'Informe somente os campos da agenda de produção.', 'INVALID_PRODUCTION_SCHEDULE_FIELDS');
  }
}

function serialize(slot) {
  return { ...slot, startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
    createdAt: slot.createdAt.toISOString(), cancelledAt: slot.cancelledAt?.toISOString() ?? null };
}

export async function resolvePlanningTimeZone(db, scope) {
  const { rows: [branch] } = await db.query(zoneQuery, scope);
  if (!branch) fail(404, 'Filial não encontrada.', 'PRODUCTION_SCHEDULE_BRANCH_NOT_FOUND');
  return branch.zone;
}

async function readProductionResources(db, actor, { q = '' } = {}) {
  const scope = authorize(actor);
  if (typeof q !== 'string' || q.includes('\0') || q.trim().length > 160) {
    fail(400, 'Informe até 160 caracteres para buscar recursos de produção.', 'INVALID_PRODUCTION_RESOURCE_SEARCH');
  }
  const term = q.trim();
  const { rows } = await db.query(
    `SELECT ${resourceColumns} FROM erp_production_resource WHERE company_id = $1 AND branch_id = $2
       AND ($3 = '' OR strpos(lower(code), lower($3)) > 0 OR strpos(lower(name), lower($3)) > 0)
     ORDER BY code LIMIT 101`, [...scope, term],
  );
  return { term, registry: { resources: rows.slice(0, 100), truncated: rows.length > 100 } };
}

export async function listProductionResources(db, actor, filters) {
  const { registry } = await readProductionResources(db, actor, filters);
  return registry;
}

export async function exportProductionResources(db, actor, filters) {
  const { term, registry } = await readProductionResources(db, actor, filters);
  return { schemaVersion: 1, ...(term ? { filters: { q: term } } : {}), ...registry };
}

export async function createProductionResource(client, actor, input = {}) {
  const scope = authorize(actor, ['manufacturing_manager']);
  inputFields(input, ['code', 'name']);
  const code = text(input.code, 'o código', 60).toUpperCase();
  if (!resourceCode.test(code)) fail(400, 'Informe um código de recurso válido.', 'INVALID_PRODUCTION_RESOURCE_CODE');
  const name = text(input.name, 'o nome', 160);
  const { rows: [resource] } = await client.query(
    `INSERT INTO erp_production_resource (id, company_id, branch_id, code, name, created_by)
     VALUES ($3, $1, $2, $4, $5, $6) ON CONFLICT (company_id, branch_id, code) DO NOTHING RETURNING ${resourceColumns}`,
    [...scope, randomUUID(), code, name, actor.id],
  );
  if (!resource) fail(409, 'Já existe um recurso com esse código nesta filial.', 'PRODUCTION_RESOURCE_CODE_CONFLICT');
  return resource;
}

async function getResource(db, scope, id, lock = false) {
  identifier(id, 'Recurso não encontrado.', 'PRODUCTION_RESOURCE_NOT_FOUND');
  const { rows: [resource] } = await db.query(
    `SELECT id FROM erp_production_resource WHERE company_id = $1 AND branch_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`,
    [...scope, id],
  );
  if (!resource) fail(404, 'Recurso não encontrado nesta filial.', 'PRODUCTION_RESOURCE_NOT_FOUND');
}

export async function listProductionCalendar(db, actor, { resourceId, from, to } = {}) {
  const scope = authorize(actor);
  if (!isBusinessDate(from) || !isBusinessDate(to) || from > to || Date.parse(to) - Date.parse(from) > 365 * 86400000) {
    fail(400, 'Informe um intervalo de 1 a 366 datas locais.', 'INVALID_PRODUCTION_SCHEDULE_RANGE');
  }
  await getResource(db, scope, resourceId);
  const zone = await resolvePlanningTimeZone(db, scope);
  const { rows: days } = await db.query(
    `SELECT DISTINCT ON (work_date) ${calendarColumns} FROM erp_production_resource_calendar
      WHERE company_id = $1 AND branch_id = $2 AND resource_id = $3 AND work_date BETWEEN $4 AND $5
      ORDER BY work_date, revision DESC`, [...scope, resourceId, from, to],
  );
  return { days, timeZone: zone };
}

export async function exportProductionCalendar(db, actor, { resourceId, from, to } = {}) {
  const report = await listProductionCalendar(db, actor, { resourceId, from, to });
  return { schemaVersion: 1, filters: { resourceId: resourceId.toLowerCase(), from, to }, ...report };
}

async function readProductionWeeklyCalendar(db, actor, { resourceId, weekday, limit, cursor } = {}) {
  const scope = authorize(actor);
  const day = typeof weekday === 'string' && /^[1-7]$/.test(weekday) ? Number(weekday) : weekday;
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit === undefined ? 100 : limit;
  if ((day !== undefined && (!Number.isInteger(day) || day < 1 || day > 7))
      || !Number.isInteger(size) || size < 1 || size > 100) {
    fail(400, 'Informe um dia da semana de 1 a 7 e um limite de 1 a 100 regras.', 'INVALID_PRODUCTION_WEEKLY_CALENDAR_FILTER');
  }
  const parts = typeof cursor === 'string' && cursor.length <= 23
    ? /^(\d{4}-\d{2}-\d{2})\/([1-7])\/([1-9]\d{0,9})$/.exec(cursor) : null;
  if (cursor !== undefined && (!parts || parts[0] !== cursor || !isBusinessDate(parts[1]) || Number(parts[3]) > 2147483647)) {
    fail(400, 'Informe um cursor válido para as regras semanais.', 'INVALID_PRODUCTION_WEEKLY_CALENDAR_CURSOR');
  }
  await getResource(db, scope, resourceId);
  const zone = await resolvePlanningTimeZone(db, scope);
  const paged = limit !== undefined || cursor !== undefined;
  const { rows } = await db.query(
    `WITH scoped AS NOT MATERIALIZED (
      SELECT * FROM erp_production_resource_weekly_calendar
      WHERE company_id = $1 AND branch_id = $2 AND resource_id = $3 AND ($4::int IS NULL OR weekday = $4)
    ), page AS (
      SELECT * FROM scoped WHERE $6::date IS NULL OR effective_from < $6 OR (effective_from = $6
        AND (weekday > $7 OR (weekday = $7 AND revision < $8)))
      ORDER BY effective_from DESC, weekday, revision DESC LIMIT $5
    ) SELECT ${weeklyColumns}, meta.total, meta."cursorFound" FROM (
      SELECT CASE WHEN $9::boolean THEN (SELECT count(*)::text FROM scoped) END AS total,
        ($6::date IS NULL OR EXISTS (SELECT 1 FROM scoped WHERE effective_from = $6 AND weekday = $7 AND revision = $8)) AS "cursorFound"
    ) meta LEFT JOIN page ON true ORDER BY effective_from DESC, weekday, revision DESC`,
    [...scope, resourceId, day ?? null, size + 1, parts?.[1] ?? null, parts?.[2] ?? null, parts?.[3] ?? null, paged],
  );
  if (!rows[0].cursorFound) fail(400, 'Use um cursor das regras do recurso e dia consultados.', 'INVALID_PRODUCTION_WEEKLY_CALENDAR_CURSOR');
  const rules = rows[0].resourceId ? rows.slice(0, size).map(({ total, cursorFound, ...rule }) => rule) : [];
  const truncated = rows.length > size;
  const last = rules.at(-1);
  const filters = { resourceId: resourceId.toLowerCase(), ...(day === undefined ? {} : { weekday: day }),
    ...(limit === undefined ? {} : { limit: size }), ...(cursor === undefined ? {} : { cursor }) };
  return { filters, report: { rules, truncated, timeZone: zone,
    ...(paged ? { total: rows[0].total, nextCursor: truncated ? `${last.effectiveFrom}/${last.weekday}/${last.revision}` : null } : {}) } };
}

export async function listProductionWeeklyCalendar(db, actor, selection) {
  return (await readProductionWeeklyCalendar(db, actor, selection)).report;
}

export async function exportProductionWeeklyCalendar(db, actor, selection) {
  const { filters, report } = await readProductionWeeklyCalendar(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

function validCalendarWindow(status, opensAt, closesAt) {
  return (status === 'OPEN' && typeof opensAt === 'string' && typeof closesAt === 'string'
    && time.test(opensAt) && (time.test(closesAt) || closesAt === '24:00') && opensAt < closesAt)
    || (status === 'CLOSED' && opensAt === undefined && closesAt === undefined);
}

export async function setProductionCalendarWeekday(client, actor, input = {}) {
  const scope = authorize(actor, ['manufacturing_manager']);
  inputFields(input, ['resourceId', 'effectiveFrom', 'weekday', 'status', 'opensAt', 'closesAt', 'reason']);
  const { resourceId, effectiveFrom, weekday, status, opensAt, closesAt } = input;
  const reason = text(input.reason, 'a justificativa', 400);
  if (!isBusinessDate(effectiveFrom) || !Number.isInteger(weekday) || weekday < 1 || weekday > 7
    || !validCalendarWindow(status, opensAt, closesAt)) {
    fail(400, 'Informe a vigência, o dia semanal e a janela ou indique que o dia é fechado.', 'INVALID_PRODUCTION_WEEKLY_CALENDAR');
  }
  await getResource(client, scope, resourceId, true);
  const zone = await resolvePlanningTimeZone(client, scope);
  const values = [...scope, resourceId, effectiveFrom, weekday, status, opensAt ?? null, closesAt ?? null];
  const { rowCount } = await client.query(`
    WITH effective AS (
      SELECT min(effective_from) AS until_date FROM erp_production_resource_weekly_calendar
      WHERE company_id = $1 AND branch_id = $2 AND resource_id = $3 AND weekday = $5 AND effective_from > $4
    ), affected AS (
      SELECT d.day::date AS day, slot.starts_at, slot.ends_at FROM erp_production_slot slot CROSS JOIN effective
      CROSS JOIN LATERAL generate_series((slot.starts_at AT TIME ZONE $9)::date::timestamp,
        (slot.ends_at AT TIME ZONE $9)::date::timestamp, interval '1 day') d(day)
      WHERE slot.company_id = $1 AND slot.branch_id = $2 AND slot.resource_id = $3 AND slot.status = 'SCHEDULED'
        AND slot.ends_at > ($4::date::timestamp AT TIME ZONE $9)
        AND (effective.until_date IS NULL OR slot.starts_at < (effective.until_date::timestamp AT TIME ZONE $9))
        AND d.day::date >= $4 AND (effective.until_date IS NULL OR d.day::date < effective.until_date)
        AND extract(isodow FROM d.day)::integer = $5
        AND NOT EXISTS (SELECT 1 FROM erp_production_resource_calendar daily
          WHERE daily.company_id = $1 AND daily.branch_id = $2 AND daily.resource_id = $3 AND daily.work_date = d.day::date)
    ), bounds AS (
      SELECT *, day::timestamp AT TIME ZONE $9 AS first, (day + 1)::timestamp AT TIME ZONE $9 AS last,
        (day + $7::time) AT TIME ZONE $9 AS opening, (day + $8::time) AT TIME ZONE $9 AS closing
      FROM affected
    )
    SELECT 1 FROM bounds WHERE starts_at < last AND ends_at > first AND ($6 = 'CLOSED'
      OR opening AT TIME ZONE $9 <> day + $7::time OR closing AT TIME ZONE $9 <> day + $8::time
      OR greatest(starts_at, first) < opening OR least(ends_at, last) > closing) LIMIT 1`, [...values, zone]);
  if (rowCount) fail(409, 'A regra semanal conflita com uma alocação existente.', 'PRODUCTION_CALENDAR_SLOT_CONFLICT');
  const { rows: [rule] } = await client.query(`
    INSERT INTO erp_production_resource_weekly_calendar
      (company_id, branch_id, resource_id, effective_from, weekday, status, opens_at, closes_at, reason, created_by, revision)
    SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce(max(revision), 0) + 1
    FROM erp_production_resource_weekly_calendar WHERE company_id = $1 AND branch_id = $2 AND resource_id = $3
      AND effective_from = $4 AND weekday = $5
    RETURNING ${weeklyColumns}`, [...values, reason, actor.id]);
  return rule;
}

export async function setProductionCalendarDay(client, actor, input = {}) {
  const scope = authorize(actor, ['manufacturing_manager']);
  inputFields(input, ['resourceId', 'date', 'status', 'opensAt', 'closesAt', 'reason']);
  const { resourceId, date, status, opensAt, closesAt } = input;
  const reason = text(input.reason, 'a justificativa', 400);
  if (!isBusinessDate(date) || !validCalendarWindow(status, opensAt, closesAt)) {
    fail(400, 'Informe uma data local e uma janela válida ou indique o dia como fechado.', 'INVALID_PRODUCTION_CALENDAR_DAY');
  }
  await getResource(client, scope, resourceId, true);
  const zone = await resolvePlanningTimeZone(client, scope);
  const values = [...scope, resourceId, date, status, opensAt ?? null, closesAt ?? null];
  const { rows: [checks] } = await client.query(`
    WITH local AS (SELECT $4::date AS day, $4::date + $6::time AS opens, $4::date + $7::time AS closes),
    bounds AS (SELECT day::timestamp AT TIME ZONE $8 AS first, (day + 1)::timestamp AT TIME ZONE $8 AS last,
      opens, closes, opens AT TIME ZONE $8 AS opening, closes AT TIME ZONE $8 AS closing FROM local)
    SELECT $5 = 'CLOSED' OR (opening AT TIME ZONE $8 = opens AND closing AT TIME ZONE $8 = closes) AS valid,
      EXISTS (SELECT 1 FROM erp_production_slot slot
        WHERE slot.company_id = $1 AND slot.branch_id = $2 AND slot.resource_id = $3 AND slot.status = 'SCHEDULED'
          AND slot.starts_at < bounds.last AND slot.ends_at > bounds.first
          AND ($5 = 'CLOSED' OR greatest(slot.starts_at, bounds.first) < bounds.opening
            OR least(slot.ends_at, bounds.last) > bounds.closing)) AS conflict
    FROM bounds`, [...values, zone]);
  if (!checks.valid) fail(400, 'Uma hora informada não existe no fuso da filial.', 'PRODUCTION_SLOT_LOCAL_TIME_INVALID');
  if (checks.conflict) fail(409, 'A janela proposta conflita com uma alocação existente.', 'PRODUCTION_CALENDAR_SLOT_CONFLICT');
  const { rows: [day] } = await client.query(`
    INSERT INTO erp_production_resource_calendar
      (company_id, branch_id, resource_id, work_date, status, opens_at, closes_at, reason, created_by, revision)
    SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce(max(revision), 0) + 1
    FROM erp_production_resource_calendar WHERE company_id = $1 AND branch_id = $2 AND resource_id = $3 AND work_date = $4
    RETURNING ${calendarColumns}`, [...values, reason, actor.id]);
  return day;
}

async function readProductionSchedule(db, actor, {
  from, to, resourceId, orderId, sku, status, cursor, limit, summary, asOf, cancelledFrom, cancelledTo, stepSequence, stepDescription,
} = {}) {
  const scope = authorize(actor);
  if (!isBusinessDate(from) || !isBusinessDate(to) || from > to || Date.parse(to) - Date.parse(from) > 365 * 86400000) {
    fail(400, 'Informe um intervalo de 1 a 366 datas locais.', 'INVALID_PRODUCTION_SCHEDULE_RANGE');
  }
  if (resourceId !== undefined) identifier(resourceId, 'Recurso não encontrado.', 'PRODUCTION_RESOURCE_NOT_FOUND');
  if ((orderId !== undefined && (typeof orderId !== 'string' || orderId.length !== 36 || !uuid.test(orderId)))
      || (status !== undefined && !['SCHEDULED', 'CANCELLED'].includes(status))) {
    fail(400, 'Informe uma ordem e uma situação válidas para filtrar a agenda.', 'INVALID_PRODUCTION_SCHEDULE_FILTERS');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length !== 36 || !uuid.test(cursor))) {
    fail(400, 'Informe um cursor válido da agenda de produção.', 'INVALID_PRODUCTION_SCHEDULE_CURSOR');
  }
  const size = limit === undefined ? schedulePageSize : typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > schedulePageSize) {
    fail(400, 'Informe um limite entre 1 e 200 horários.', 'INVALID_PRODUCTION_SCHEDULE_LIMIT');
  }
  if (summary !== undefined && summary !== '1') {
    fail(400, 'Use summary=1 para incluir o resumo de reservas.', 'INVALID_PRODUCTION_SCHEDULE_SUMMARY');
  }
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe a data de corte da agenda no formato AAAA-MM-DD.', 'INVALID_PRODUCTION_SCHEDULE_CUTOFF');
  }
  if ((cancelledFrom !== undefined && !isBusinessDate(cancelledFrom)) || (cancelledTo !== undefined && !isBusinessDate(cancelledTo))
      || (cancelledFrom && cancelledTo && cancelledFrom > cancelledTo)) {
    fail(400, 'Informe um intervalo válido de datas locais de cancelamento.', 'INVALID_PRODUCTION_SCHEDULE_CANCELLATION_RANGE');
  }
  const code = sku === undefined ? undefined : text(sku, 'o SKU completo', 80).toUpperCase();
  const order = orderId?.toLowerCase();
  const sequence = typeof stepSequence === 'string' && stepSequence === stepSequence.trim() && /^[1-9][0-9]?$/.test(stepSequence)
    ? Number(stepSequence) : stepSequence;
  if (sequence !== undefined && (!Number.isInteger(sequence) || sequence < 1 || sequence > 50)) {
    fail(400, 'Informe uma sequência de etapa entre 1 e 50.', 'INVALID_PRODUCTION_SCHEDULE_STEP');
  }
  const description = stepDescription === undefined ? undefined : text(stepDescription, 'o trecho da descrição da etapa', 160);
  const zone = await resolvePlanningTimeZone(db, scope);
  const { rows } = await db.query(
    `WITH cutoff AS (SELECT (($13::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at), filtered AS NOT MATERIALIZED (
       SELECT ${slotFields}, lifecycle.status,
         CASE WHEN lifecycle.status = 'CANCELLED' THEN slot.cancelled_by END AS "cancelledBy",
         CASE WHEN lifecycle.status = 'CANCELLED' THEN slot.cancelled_at END AS "cancelledAt",
         CASE WHEN lifecycle.status = 'CANCELLED' THEN slot.cancellation_reason END AS "cancellationReason"
       FROM erp_production_slot slot JOIN erp_production_resource resource ON resource.id = slot.resource_id
       CROSS JOIN cutoff CROSS JOIN LATERAL (SELECT CASE WHEN slot.cancelled_at >= cutoff.ends_at THEN 'SCHEDULED'
         ELSE slot.status END AS status) lifecycle
       WHERE slot.company_id = $1 AND slot.branch_id = $2 AND ($3::uuid IS NULL OR slot.resource_id = $3)
         AND (cutoff.ends_at IS NULL OR slot.created_at < cutoff.ends_at)
         AND slot.starts_at < (($5::date + 1)::timestamp AT TIME ZONE $6)
         AND slot.ends_at > ($4::date::timestamp AT TIME ZONE $6)
         AND ($7::uuid IS NULL OR slot.order_id = $7) AND ($8::text IS NULL OR slot.sku = $8)
         AND ($9::text IS NULL OR lifecycle.status = $9)
         AND ($16::integer IS NULL OR slot.step_sequence = $16)
         AND ($17::text IS NULL OR strpos(lower(slot.step_description), lower($17)) > 0)
         AND (($14::date IS NULL AND $15::date IS NULL) OR (lifecycle.status = 'CANCELLED'
           AND ($14::date IS NULL OR slot.cancelled_at >= ($14::date::timestamp AT TIME ZONE $6))
           AND ($15::date IS NULL OR slot.cancelled_at < (($15::date + 1)::timestamp AT TIME ZONE $6))))
     ), anchor AS (
       SELECT starts_at, id FROM erp_production_slot CROSS JOIN cutoff WHERE company_id = $1 AND branch_id = $2 AND id = $10
         AND (cutoff.ends_at IS NULL OR created_at < cutoff.ends_at)
         AND (($14::date IS NULL AND $15::date IS NULL AND $16::integer IS NULL AND $17::text IS NULL)
           OR EXISTS (SELECT 1 FROM filtered WHERE id = $10))
     ), page AS (
       SELECT * FROM filtered WHERE $10::uuid IS NULL OR ("startsAt", id) > (SELECT starts_at, id FROM anchor)
       ORDER BY "startsAt", id LIMIT $11
     ), resource_totals AS (
       SELECT "resourceId", "resourceCode", "resourceName", count(*) FILTER (WHERE status = 'SCHEDULED') AS scheduled,
         count(*) FILTER (WHERE status = 'CANCELLED') AS cancelled,
         coalesce(sum(extract(epoch FROM least("endsAt", ($5::date + 1)::timestamp AT TIME ZONE $6)
           - greatest("startsAt", $4::date::timestamp AT TIME ZONE $6))) FILTER (WHERE status = 'SCHEDULED'), 0) AS reserved_seconds
       FROM filtered WHERE $12::boolean GROUP BY "resourceId", "resourceCode", "resourceName"
     )
     SELECT page.*, validation."cursorFound", validation.summary FROM (
       SELECT $10::uuid IS NULL OR EXISTS (SELECT 1 FROM anchor) AS "cursorFound",
         CASE WHEN $12::boolean THEN (SELECT jsonb_build_object(
           'scheduledCount', coalesce(sum(scheduled), 0)::text, 'cancelledCount', coalesce(sum(cancelled), 0)::text,
           'reservedMinutes', floor(coalesce(sum(reserved_seconds), 0) / 60)::text,
           'resources', coalesce(jsonb_agg(jsonb_build_object(
             'resourceId', "resourceId", 'resourceCode', "resourceCode", 'resourceName', "resourceName",
             'scheduledCount', scheduled::text, 'cancelledCount', cancelled::text,
             'reservedMinutes', floor(reserved_seconds / 60)::text
           ) ORDER BY "resourceCode", "resourceId"), '[]'::jsonb)
         ) FROM resource_totals) END AS summary
     ) validation LEFT JOIN page ON true ORDER BY page."startsAt", page.id`,
    [...scope, resourceId ?? null, from, to, zone, order ?? null, code ?? null, status ?? null, cursor ?? null,
      size + 1, summary === '1', asOf ?? null, cancelledFrom ?? null, cancelledTo ?? null, sequence ?? null, description ?? null],
  );
  if (!rows[0].cursorFound) fail(400, 'Use um cursor da agenda de produção desta filial.', 'INVALID_PRODUCTION_SCHEDULE_CURSOR');
  const slots = rows.filter(row => row.id);
  const truncated = slots.length > size;
  const filters = { from, to, resourceId: resourceId?.toLowerCase() ?? null,
    ...Object.fromEntries(Object.entries({ orderId: order, sku: code, status, summary, asOf, cancelledFrom, cancelledTo,
      stepSequence: sequence, stepDescription: description, cursor: cursor?.toLowerCase(),
      limit: limit === undefined ? undefined : size }).filter(([, value]) => value !== undefined)) };
  return { filters, report: { slots: slots.slice(0, size).map(({ cursorFound, summary: aggregate, ...slot }) => serialize(slot)),
    timeZone: zone, truncated, ...(truncated ? { nextCursor: slots[size - 1].id } : {}),
    ...(asOf === undefined ? {} : { asOf }),
    ...(summary === '1' ? { summary: rows[0].summary } : {}) } };
}

export async function listProductionSchedule(db, actor, selection) {
  return (await readProductionSchedule(db, actor, selection)).report;
}

export async function exportProductionSchedule(db, actor, selection) {
  const { filters, report } = await readProductionSchedule(db, actor, selection);
  return { schemaVersion: 1, filters, ...report };
}

export async function scheduleProductionStep(client, actor, input = {}) {
  const scope = authorize(actor, ['manufacturing_planner']);
  inputFields(input, ['orderId', 'stepSequence', 'resourceId', 'startsOn', 'startsAt', 'minutes', 'reason']);
  const { orderId, stepSequence, resourceId, startsOn, startsAt, minutes } = input;
  identifier(orderId, 'Ordem não encontrada.', 'PRODUCTION_SCHEDULE_ORDER_NOT_FOUND');
  identifier(resourceId, 'Recurso não encontrado.', 'PRODUCTION_RESOURCE_NOT_FOUND');
  if (!Number.isInteger(stepSequence) || stepSequence < 1 || stepSequence > 50 ||
      !isBusinessDate(startsOn) || typeof startsAt !== 'string' || !time.test(startsAt) ||
      !Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
    fail(400, 'Informe uma etapa, data e hora locais e 1 a 10080 minutos.', 'INVALID_PRODUCTION_SLOT');
  }
  const reason = text(input.reason, 'a justificativa', 400);
  const { rows: [order] } = await client.query(
    `SELECT sku, status, routing_snapshot FROM erp_production_order WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
    [...scope, orderId],
  );
  if (!order) fail(404, 'Ordem não encontrada nesta filial.', 'PRODUCTION_SCHEDULE_ORDER_NOT_FOUND');
  if (!['DRAFT', 'RELEASED'].includes(order.status)) fail(409, 'A ordem precisa estar em rascunho ou liberada.', 'PRODUCTION_SCHEDULE_ORDER_NOT_ACTIVE');
  const step = order.routing_snapshot?.steps.find(item => item.sequence === stepSequence);
  if (!step) fail(409, 'Selecione uma etapa do roteiro congelado da ordem.', 'PRODUCTION_SCHEDULE_STEP_UNAVAILABLE');
  const { rowCount: finished } = await client.query(
    `SELECT 1 FROM erp_production_route_step_event WHERE order_id = $1 AND step_sequence = $2 AND action = 'finish'`,
    [orderId, stepSequence],
  );
  if (finished) fail(409, 'A etapa do roteiro já foi encerrada.', 'PRODUCTION_SCHEDULE_STEP_FINISHED');
  await getResource(client, scope, resourceId, true);
  const zone = await resolvePlanningTimeZone(client, scope);
  const { rows: [interval] } = await client.query(
    `WITH local_time AS (SELECT ($1::date + $2::time) AS wall_time),
     bounds AS (SELECT wall_time, wall_time AT TIME ZONE $3 AS first FROM local_time)
     SELECT first, first + $4 * interval '1 minute' AS last,
            (first AT TIME ZONE $3 = wall_time) AS valid FROM bounds`, [startsOn, startsAt, zone, minutes],
  );
  if (!interval.valid) fail(400, 'A hora informada não existe no fuso da filial.', 'PRODUCTION_SLOT_LOCAL_TIME_INVALID');
  const calendarConflict = await client.query(`
    WITH calendar AS (
      SELECT day::date AS work_date, effective.*
      FROM generate_series(($4::timestamptz AT TIME ZONE $6)::date::timestamp,
        ($5::timestamptz AT TIME ZONE $6)::date::timestamp, interval '1 day') day
      CROSS JOIN LATERAL erp_production_effective_calendar($1, $2, $3, day::date) effective
    ), bounds AS (
      SELECT status, work_date::timestamp AT TIME ZONE $6 AS first, (work_date + 1)::timestamp AT TIME ZONE $6 AS last,
        work_date + opens_at AS local_open, work_date + closes_at AS local_close,
        (work_date + opens_at) AT TIME ZONE $6 AS opening, (work_date + closes_at) AT TIME ZONE $6 AS closing FROM calendar
    )
    SELECT 1 FROM bounds WHERE $4 < last AND $5 > first
      AND (status = 'CLOSED' OR opening AT TIME ZONE $6 <> local_open OR closing AT TIME ZONE $6 <> local_close
        OR greatest($4, first) < opening OR least($5, last) > closing) LIMIT 1`,
  [...scope, resourceId, interval.first, interval.last, zone]);
  if (calendarConflict.rowCount) fail(409, 'A alocação está fora do calendário operacional do recurso.', 'PRODUCTION_SLOT_OUTSIDE_CALENDAR');
  const conflict = await client.query(
    `SELECT 1 FROM erp_production_slot WHERE status = 'SCHEDULED' AND company_id = $1 AND branch_id = $2
     AND ((order_id = $3 AND step_sequence = $4)
       OR ((order_id = $3 OR resource_id = $5) AND starts_at < $7 AND ends_at > $6)) LIMIT 1`,
    [...scope, orderId, stepSequence, resourceId, interval.first, interval.last],
  );
  if (conflict.rowCount) fail(409, 'A etapa já está agendada ou o intervalo conflita com o recurso ou a ordem.', 'PRODUCTION_SLOT_CONFLICT');
  const { rows: [slot] } = await client.query(
    `WITH slot AS (
       INSERT INTO erp_production_slot (id, company_id, branch_id, resource_id, order_id, step_sequence, step_description,
         sku, starts_at, ends_at, minutes, time_zone, reason, created_by)
       VALUES ($3, $1, $2, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *
     ) SELECT ${slotColumns} FROM slot JOIN erp_production_resource resource ON resource.id = slot.resource_id`,
    [...scope, randomUUID(), resourceId, orderId, stepSequence, step.description, order.sku, interval.first, interval.last, minutes, zone, reason, actor.id],
  );
  return serialize(slot);
}

export async function cancelProductionSlot(client, actor, id, input = {}) {
  const scope = authorize(actor, ['manufacturing_planner']);
  identifier(id, 'Alocação não encontrada.', 'PRODUCTION_SLOT_NOT_FOUND');
  inputFields(input, ['reason']);
  const reason = text(input.reason, 'a justificativa', 400);
  const { rows: [slot] } = await client.query(
    `WITH slot AS (
       UPDATE erp_production_slot SET status = 'CANCELLED', cancelled_by = $4, cancelled_at = clock_timestamp(), cancellation_reason = $5
       WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND status = 'SCHEDULED' RETURNING *
     ) SELECT ${slotColumns} FROM slot JOIN erp_production_resource resource ON resource.id = slot.resource_id`,
    [...scope, id, actor.id, reason],
  );
  if (slot) return serialize(slot);
  const existing = await client.query('SELECT 1 FROM erp_production_slot WHERE company_id = $1 AND branch_id = $2 AND id = $3', [...scope, id]);
  if (existing.rowCount) fail(409, 'A alocação já foi cancelada.', 'PRODUCTION_SLOT_ALREADY_CANCELLED');
  fail(404, 'Alocação não encontrada nesta filial.', 'PRODUCTION_SLOT_NOT_FOUND');
}

const firstAvailableSlot = `
  WITH windows AS (
    SELECT day::date + $4::time AS opening, day::date + $5::time AS closing
    FROM generate_series($2::date::timestamp, $3::date::timestamp, interval '1 day') day
  ), minutes AS (
    SELECT local_start, closing, local_start AT TIME ZONE $1 AS starts_at
    FROM windows CROSS JOIN LATERAL generate_series(opening, closing - interval '1 minute', interval '1 minute') local_start
  ), candidates AS (
    SELECT local_start, closing, starts_at, starts_at + $6 * interval '1 minute' AS ends_at
    FROM minutes WHERE starts_at AT TIME ZONE $1 = local_start
  ), calendar AS MATERIALIZED (
    SELECT resource_id, day::date AS work_date, status,
      day::date + opens_at AS local_open, day::date + closes_at AS local_close,
      (day::date + opens_at) AT TIME ZONE $1 AS opening, (day::date + closes_at) AT TIME ZONE $1 AS closing
    FROM unnest($10::uuid[]) resource_id
    CROSS JOIN generate_series($2::date::timestamp, $3::date::timestamp, interval '1 day') day
    CROSS JOIN LATERAL erp_production_effective_calendar($7, $8, resource_id, day::date)
  ), blocked AS MATERIALIZED (
    SELECT resource_id, order_id, starts_at, ends_at
    FROM erp_production_slot
    WHERE company_id = $7 AND branch_id = $8 AND status = 'SCHEDULED'
      AND (order_id = $9 OR resource_id = ANY($10::uuid[]))
      AND starts_at < (($3::date + 1)::timestamp AT TIME ZONE $1)
      AND ends_at > ($2::date::timestamp AT TIME ZONE $1)
    UNION ALL
    SELECT resource_id, order_id, starts_at, ends_at
    FROM jsonb_to_recordset($11::jsonb)
      AS tentative(resource_id uuid, order_id uuid, starts_at timestamptz, ends_at timestamptz)
  )
  SELECT resource.id AS "resourceId", resource.code AS "resourceCode", resource.name AS "resourceName",
         to_char(candidate.local_start, 'YYYY-MM-DD') AS "startsOn",
         to_char(candidate.local_start, 'HH24:MI') AS "startsAt",
         candidate.starts_at AS "startsAtUtc", candidate.ends_at AS "endsAtUtc"
  FROM candidates candidate
  CROSS JOIN LATERAL (
    SELECT resource.id, resource.code, resource.name
    FROM erp_production_resource resource
    LEFT JOIN calendar ON calendar.resource_id = resource.id AND calendar.work_date = candidate.local_start::date
    WHERE resource.company_id = $7 AND resource.branch_id = $8 AND resource.id = ANY($10::uuid[])
      AND (calendar.status IS NULL OR (calendar.status = 'OPEN' AND calendar.opening AT TIME ZONE $1 = calendar.local_open
        AND calendar.closing AT TIME ZONE $1 = calendar.local_close
        AND candidate.starts_at >= calendar.opening AND candidate.ends_at <= calendar.closing))
      AND NOT EXISTS (
        SELECT 1 FROM blocked slot
        WHERE (slot.order_id = $9 OR slot.resource_id = resource.id)
          AND slot.starts_at < candidate.ends_at AND slot.ends_at > candidate.starts_at
      )
    ORDER BY resource.code COLLATE "C", resource.id LIMIT 1
  ) resource
  WHERE candidate.ends_at AT TIME ZONE $1 <= candidate.closing
  ORDER BY candidate.starts_at
  LIMIT 1
`;

export async function suggestProductionSlot(db, actor, input = {}) {
  const scope = authorize(actor);
  return findProductionSlot(db, scope, input, []);
}

async function findProductionSlot(db, scope, input, tentative) {
  inputFields(input, ['orderId', 'stepSequence', 'resourceIds', 'from', 'to', 'dayStartsAt', 'dayEndsAt', 'minutes']);
  const { orderId, stepSequence, resourceIds, from, to, dayStartsAt, dayEndsAt, minutes } = input;
  identifier(orderId, 'Ordem não encontrada.', 'PRODUCTION_SCHEDULE_ORDER_NOT_FOUND');
  if (!Number.isInteger(stepSequence) || stepSequence < 1 || stepSequence > 50
      || !isBusinessDate(from) || !isBusinessDate(to) || from > to || Date.parse(to) - Date.parse(from) > 30 * 86400000
      || typeof dayStartsAt !== 'string' || !time.test(dayStartsAt) || typeof dayEndsAt !== 'string' || !time.test(dayEndsAt)
      || dayStartsAt >= dayEndsAt || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440
      || !Array.isArray(resourceIds) || resourceIds.length < 1 || resourceIds.length > 12
      || resourceIds.some(id => typeof id !== 'string' || !uuid.test(id))
      || new Set(resourceIds.map(id => id.toLowerCase())).size !== resourceIds.length) {
    fail(400, 'Informe etapa, duração, recursos distintos e uma janela diária em até 31 dias.', 'INVALID_PRODUCTION_SUGGESTION');
  }
  const { rows: [order] } = await db.query(
    `SELECT status, routing_snapshot, EXISTS (
       SELECT 1 FROM erp_production_slot slot WHERE slot.company_id = orders.company_id AND slot.branch_id = orders.branch_id
         AND slot.order_id = orders.id AND slot.step_sequence = $4 AND slot.status = 'SCHEDULED'
     ) AS scheduled, EXISTS (
       SELECT 1 FROM erp_production_route_step_event event
       WHERE event.order_id = orders.id AND event.step_sequence = $4 AND event.action = 'finish'
     ) AS finished
     FROM erp_production_order orders WHERE orders.company_id = $1 AND orders.branch_id = $2 AND orders.id = $3`,
    [...scope, orderId, stepSequence],
  );
  if (!order) fail(404, 'Ordem não encontrada nesta filial.', 'PRODUCTION_SCHEDULE_ORDER_NOT_FOUND');
  if (!['DRAFT', 'RELEASED'].includes(order.status)) fail(409, 'A ordem precisa estar em rascunho ou liberada.', 'PRODUCTION_SCHEDULE_ORDER_NOT_ACTIVE');
  if (!order.routing_snapshot?.steps.some(step => step.sequence === stepSequence)) {
    fail(409, 'Selecione uma etapa do roteiro congelado da ordem.', 'PRODUCTION_SCHEDULE_STEP_UNAVAILABLE');
  }
  if (order.finished) fail(409, 'A etapa do roteiro já foi encerrada.', 'PRODUCTION_SCHEDULE_STEP_FINISHED');
  if (order.scheduled) fail(409, 'A etapa já está agendada.', 'PRODUCTION_SLOT_CONFLICT');
  const resources = await db.query(
    'SELECT id FROM erp_production_resource WHERE company_id = $1 AND branch_id = $2 AND id = ANY($3::uuid[])', [...scope, resourceIds],
  );
  if (resources.rowCount !== resourceIds.length) fail(404, 'Um dos recursos não foi encontrado nesta filial.', 'PRODUCTION_RESOURCE_NOT_FOUND');
  const zone = await resolvePlanningTimeZone(db, scope);
  const { rows: [slot] } = await db.query(firstAvailableSlot,
    [zone, from, to, dayStartsAt, dayEndsAt, minutes, ...scope, orderId, resourceIds, JSON.stringify(tentative)]);
  return { timeZone: zone, orderId, stepSequence, suggestion: slot ? {
    ...slot, startsAtUtc: slot.startsAtUtc.toISOString(), endsAtUtc: slot.endsAtUtc.toISOString(), minutes,
  } : null };
}

export async function simulateProductionSchedule(db, actor, input = {}) {
  const scope = authorize(actor);
  inputFields(input, ['resourceIds', 'from', 'to', 'dayStartsAt', 'dayEndsAt', 'requests']);
  const { requests, ...window } = input;
  if (!Array.isArray(requests) || requests.length < 1 || requests.length > 12) {
    fail(400, 'Informe de 1 a 12 etapas para simular.', 'INVALID_PRODUCTION_SIMULATION');
  }
  const steps = new Set();
  for (const request of requests) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      fail(400, 'Informe a ordem, etapa e duração de cada item.', 'INVALID_PRODUCTION_SIMULATION');
    }
    inputFields(request, ['orderId', 'stepSequence', 'minutes']);
    const orderId = identifier(request.orderId, 'Ordem não encontrada.', 'PRODUCTION_SCHEDULE_ORDER_NOT_FOUND');
    const key = `${orderId.toLowerCase()}:${request.stepSequence}`;
    if (steps.has(key)) fail(400, 'Informe cada etapa da ordem apenas uma vez.', 'INVALID_PRODUCTION_SIMULATION');
    steps.add(key);
  }
  const tentative = [];
  const results = [];
  let zone;
  for (const request of requests) {
    const preview = await findProductionSlot(db, scope, { ...window, ...request }, tentative);
    zone = preview.timeZone;
    const { orderId, stepSequence, suggestion } = preview;
    results.push({ orderId, stepSequence, minutes: request.minutes, suggestion });
    if (suggestion) tentative.push({
      order_id: orderId, resource_id: suggestion.resourceId, starts_at: suggestion.startsAtUtc, ends_at: suggestion.endsAtUtc,
    });
  }
  return { timeZone: zone, results, scheduledCount: tentative.length, unscheduledCount: requests.length - tentative.length };
}
