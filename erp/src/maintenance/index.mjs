import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { releaseRemainingMaintenanceParts } from './parts.mjs';

const assetCodeFormat = /^[A-Z0-9][A-Z0-9._/-]{0,59}$/;
const idFormat = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const utcFormat = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const planner = 'maintenance_planner';
const technician = 'maintenance_technician';
const orderTransitions = new Map([
  ['start', { role: technician, statuses: ['REQUESTED'] }],
  ['finish', { role: technician, statuses: ['IN_PROGRESS'] }],
  ['cancel', { role: planner, statuses: ['REQUESTED', 'IN_PROGRESS'] }],
]);
const pageSize = 100;
const workOrderStatuses = ['REQUESTED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'];
const downtimeStatuses = new Set(['IN_PROGRESS', 'COMPLETED', 'CANCELLED']);
const workOrderPriorities = ['ACTIVE_DOWNTIME', 'IN_PROGRESS', 'REQUESTED'];
const workOrderDeadlineStatuses = new Set(['OVERDUE', 'SCHEDULED', 'NO_DEADLINE']);
const assets = 'code, name, description, created_by AS "createdBy", created_at AS "createdAt"';
const orders = `id, asset_code AS "assetCode", type, summary, status, downtime, requested_at AS "requestedAt",
  due_at AS "dueAt", started_at AS "startedAt", finished_at AS "finishedAt", requested_by AS "requestedBy",
  started_by AS "startedBy", finished_by AS "finishedBy"`;

function requireRole(actor, ...roles) {
  if (!roles.includes(actor.role)) fail(403, 'Perfil sem permissão para esta operação de manutenção.', 'MAINTENANCE_ACCESS_DENIED');
}

function text(value, name, max) {
  const normalized = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (!normalized || normalized.length > max) fail(400, `Informe ${name} com até ${max} caracteres.`, 'INVALID_MAINTENANCE_INPUT');
  return normalized;
}

function code(value) {
  const normalized = text(value, 'o código do ativo', 60);
  if (!assetCodeFormat.test(normalized)) fail(400, 'Formato do código do ativo inválido.', 'INVALID_ASSET_CODE');
  return normalized;
}

function orderId(id, statusCode = 404) {
  if (typeof id !== 'string' || !idFormat.test(id)) {
    fail(statusCode, statusCode === 400 ? 'Cursor inválido.' : 'Ordem de manutenção não encontrada.',
      statusCode === 400 ? 'INVALID_CURSOR' : 'MAINTENANCE_ORDER_NOT_FOUND');
  }
  return id;
}

function scheduledDate(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !utcFormat.test(value) || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== (value.includes('.') ? value : value.replace(/Z$/, '.000Z'))) {
    fail(400, 'Informe a data prevista no formato ISO em UTC.', 'INVALID_MAINTENANCE_DATE');
  }
  return value;
}

async function appendHistory(client, actor, previous, next, action, reason) {
  await client.query(
    `INSERT INTO erp_maintenance_order_history
       (company_id, branch_id, order_id, action, actor_id, before_status, after_status, reason, occurred_at)
     SELECT company_id, branch_id, id, $4, $5, $6, status, $7,
       CASE $4 WHEN 'request' THEN requested_at WHEN 'start' THEN started_at ELSE finished_at END
     FROM erp_maintenance_order WHERE company_id = $1 AND branch_id = $2 AND id = $3`,
    [actor.companyId, actor.branchId, next.id, action, actor.id, previous?.status ?? null, reason],
  );
}

async function readAssetPage(db, actor, { cursor = null, q = '' }) {
  requireRole(actor, planner, technician);
  const normalizedCursor = cursor === null ? null : code(cursor);
  if (typeof q !== 'string' || q.includes('\0') || q.trim().length > 160) {
    fail(400, 'Informe até 160 caracteres do nome ou código do ativo.', 'INVALID_MAINTENANCE_ASSET_SEARCH');
  }
  const term = q.trim().normalize('NFC');
  const { rows } = await db.query(
    `SELECT ${assets} FROM erp_maintenance_asset WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR code > $3)
       AND ($4 = '' OR strpos(lower(code), lower($4)) > 0 OR strpos(lower(name), lower($4)) > 0)
     ORDER BY code LIMIT $5`, [actor.companyId, actor.branchId, normalizedCursor, term, pageSize + 1],
  );
  const page = { assets: rows.slice(0, pageSize), nextCursor: rows.length > pageSize ? rows[pageSize - 1].code : null };
  const filters = { cursor: normalizedCursor };
  if (term) filters.q = term;
  return { filters, page };
}

export async function listAssets(db, actor, selection = {}) {
  const { page } = await readAssetPage(db, actor, selection);
  return page;
}

export async function exportMaintenanceAssets(db, actor, selection = {}) {
  const { filters, page } = await readAssetPage(db, actor, selection);
  return { schemaVersion: 1, filters, ...page };
}

export async function createAsset(client, actor, input) {
  requireRole(actor, planner);
  const { rows: [asset] } = await client.query(
    `INSERT INTO erp_maintenance_asset (company_id, branch_id, code, name, description, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING ${assets}`,
    [actor.companyId, actor.branchId, code(input.code), text(input.name, 'o nome', 160),
      input.description == null ? null : text(input.description, 'a descrição', 400), actor.id],
  );
  if (!asset) fail(409, 'Já existe um ativo com esse código na filial.', 'DUPLICATE_ASSET_CODE');
  return asset;
}

async function readWorkOrderPage(db, actor, { assetCode = null, cursor = null, status, completionStatus } = {}) {
  requireRole(actor, planner, technician);
  if (status !== undefined && !workOrderStatuses.includes(status)) {
    fail(400, 'Situação de ordem de manutenção inválida.', 'INVALID_MAINTENANCE_ORDER_STATUS');
  }
  if (completionStatus !== undefined && !['ALL', 'ON_TIME', 'LATE', 'NO_DEADLINE'].includes(completionStatus)) {
    fail(400, 'Informe uma classificação de prazo de conclusão válida.', 'INVALID_MAINTENANCE_COMPLETION_STATUS');
  }
  const filters = {
    assetCode: assetCode === null ? null : code(assetCode),
    cursor: cursor === null ? null : orderId(cursor, 400).toLowerCase(),
    status: status ?? null,
    ...(completionStatus === undefined ? {} : { completionStatus }),
  };
  const { rows } = await db.query(
    `WITH filtered AS (
      SELECT work.*, timing."completionStatus"
      FROM erp_maintenance_order work CROSS JOIN LATERAL (
        SELECT CASE WHEN work.status = 'COMPLETED' AND work.finished_at IS NOT NULL THEN
          CASE WHEN work.due_at IS NULL THEN 'NO_DEADLINE' WHEN work.finished_at <= work.due_at THEN 'ON_TIME' ELSE 'LATE' END
        END AS "completionStatus"
      ) timing
      WHERE company_id = $1 AND branch_id = $2 AND ($3::text IS NULL OR asset_code = $3)
        AND ($5::text IS NULL OR status = $5)
        AND ($7::text IS NULL OR ($7 = 'ALL' AND timing."completionStatus" IS NOT NULL) OR timing."completionStatus" = $7)
    ), page AS (
      SELECT ${orders}, "completionStatus" FROM filtered WHERE ($4::uuid IS NULL OR id > $4) ORDER BY id LIMIT $6
    ), summary AS (
      SELECT CASE WHEN $7::text IS NOT NULL THEN (SELECT count(*)::text FROM filtered) END AS total
    ) SELECT page.*, summary.total FROM summary LEFT JOIN page ON true ORDER BY page.id`,
    [actor.companyId, actor.branchId, filters.assetCode, filters.cursor, filters.status, pageSize + 1, completionStatus ?? null],
  );
  const workOrders = rows[0].id ? rows.slice(0, pageSize).map(({ total, completionStatus: timing, ...order }) =>
    ({ ...order, ...(completionStatus === undefined ? {} : { completionStatus: timing }) })) : [];
  const page = { workOrders, nextCursor: rows.length > pageSize ? workOrders.at(-1).id : null,
    ...(completionStatus === undefined ? {} : { total: rows[0].total }) };
  return { filters, page };
}

export async function listWorkOrders(db, actor, filters) {
  const { page } = await readWorkOrderPage(db, actor, filters);
  return page;
}

export async function exportMaintenanceOrders(db, actor, selection) {
  const { filters, page } = await readWorkOrderPage(db, actor, selection);
  return { schemaVersion: 1, filters, ...page };
}

export async function listMaintenanceDowntime(db, actor, {
  from, to, assetCode, observedAt, status, minDurationMinutes, summarizeByAsset, cursor, limit = pageSize,
} = {}) {
  requireRole(actor, planner, technician);
  if (!isBusinessDate(from) || !isBusinessDate(to) || from > to) {
    fail(400, 'Informe as datas UTC de início e fim do recorte de indisponibilidade.', 'INVALID_MAINTENANCE_DOWNTIME_RANGE');
  }
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe um limite de 1 a 100 intervalos.', 'INVALID_MAINTENANCE_DOWNTIME_LIMIT');
  }
  if (status !== undefined && !downtimeStatuses.has(status)) {
    fail(400, 'Selecione uma situação válida para a indisponibilidade.', 'INVALID_MAINTENANCE_DOWNTIME_STATUS');
  }
  if (summarizeByAsset !== undefined && summarizeByAsset !== '1') {
    fail(400, 'Use summarizeByAsset=1 para totalizar a indisponibilidade por ativo.', 'INVALID_MAINTENANCE_DOWNTIME_ASSET_SUMMARY');
  }
  const minimum = typeof minDurationMinutes === 'string' && /^(?:0|[1-9][0-9]{0,6})$/.test(minDurationMinutes)
    && minDurationMinutes === minDurationMinutes.trim() ? Number(minDurationMinutes) : minDurationMinutes;
  if (minimum !== undefined && (!Number.isInteger(minimum) || minimum < 0 || minimum > 5256000)) {
    fail(400, 'Informe de 0 a 5256000 minutos completos de indisponibilidade.', 'INVALID_MAINTENANCE_DOWNTIME_DURATION');
  }
  const filters = { from, to, assetCode: assetCode === undefined ? null : code(assetCode),
    cursor: cursor === undefined ? null : orderId(cursor, 400).toLowerCase(), limit: size,
    ...(status === undefined ? {} : { status }), ...(minimum === undefined ? {} : { minDurationMinutes: minimum }),
    ...(summarizeByAsset === undefined ? {} : { summarizeByAsset }) };
  const { rows } = await db.query(`WITH bounds AS (
      SELECT $3::date::timestamp AT TIME ZONE 'UTC' AS starts_at,
        ($4::date + 1)::timestamp AT TIME ZONE 'UTC' AS ends_at,
        least(date_trunc('milliseconds', statement_timestamp()), $5::timestamptz) AS observed_at
    ), clipped_intervals AS (
      SELECT id, asset_code AS "assetCode", type, started_at AS "startedAt",
        CASE WHEN finished_at <= observed_at THEN finished_at END AS "finishedAt",
        CASE WHEN finished_at <= observed_at THEN status ELSE 'IN_PROGRESS' END AS status,
        greatest(started_at, starts_at) AS "coveredFrom",
        least(finished_at, ends_at, observed_at) AS "coveredTo"
      FROM erp_maintenance_order CROSS JOIN bounds
      WHERE company_id = $1 AND branch_id = $2 AND downtime
        AND ($6::text IS NULL OR asset_code = $6)
        AND started_at < least(ends_at, observed_at) AND (finished_at IS NULL OR finished_at > starts_at)
    ), durations AS (
      SELECT *, extract(epoch FROM "coveredTo" - "coveredFrom") AS seconds
      FROM clipped_intervals WHERE "coveredTo" > "coveredFrom"
    ), filtered AS (
      SELECT * FROM durations WHERE ($9::text IS NULL OR status = $9)
        AND ($10::int IS NULL OR seconds >= $10 * 60)
    ), page AS (
      SELECT * FROM filtered WHERE $7::uuid IS NULL OR id > $7 ORDER BY id LIMIT $8
    ), summary AS (
      SELECT count(*)::text AS total, trim_scale(coalesce(sum(seconds), 0))::text AS "totalSeconds" FROM filtered
    ), assets AS (
      SELECT "assetCode", count(*)::text AS "intervalCount", sum(seconds) AS seconds
      FROM filtered WHERE $11::boolean GROUP BY "assetCode"
    ) SELECT page.*, trim_scale(page.seconds)::text AS "durationSeconds", summary.*, bounds.observed_at AS "observedAt",
      CASE WHEN $11::boolean THEN coalesce((SELECT jsonb_agg(jsonb_build_object(
        'assetCode', "assetCode", 'intervalCount', "intervalCount", 'totalSeconds', trim_scale(seconds)::text)
        ORDER BY seconds DESC, "assetCode") FROM assets), '[]') END AS "assetSummary"
      FROM summary CROSS JOIN bounds LEFT JOIN page ON true ORDER BY page.id`,
  [actor.companyId, actor.branchId, from, to, scheduledDate(observedAt), filters.assetCode, filters.cursor, size + 1,
    status ?? null, minimum ?? null, summarizeByAsset === '1']);
  const first = rows[0];
  const { total, totalSeconds, assetSummary } = first;
  const intervals = rows.filter(row => row.id).slice(0, size)
    .map(({ seconds, total, totalSeconds, observedAt, assetSummary, ...interval }) => interval);
  return { filters: { ...filters, observedAt: first.observedAt.toISOString() }, intervals, total, totalSeconds,
    ...(summarizeByAsset === undefined ? {} : { assetSummary }), nextCursor: rows.length > size ? intervals.at(-1).id : null };
}

function worklistCursor(cursor) {
  if (cursor === undefined) return [null, null, null];
  const [priority, requestedAt, id, extra] = typeof cursor === 'string' && cursor.length <= 72 ? cursor.split('~') : [];
  const milliseconds = requestedAt ? `${requestedAt.slice(0, 23)}Z` : '';
  const timestamp = new Date(milliseconds);
  if (!/^[0-2]$/.test(priority ?? '') || !requestedAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(requestedAt)
    || !Number.isFinite(+timestamp) || timestamp.toISOString() !== milliseconds || requestedAt.startsWith('0000-')
    || !idFormat.test(id ?? '') || extra !== undefined) {
    fail(400, 'Cursor inválido.', 'INVALID_CURSOR');
  }
  return [Number(priority), requestedAt, id];
}

export async function listMaintenanceWorkOrderWorklist(db, actor, {
  type, priority, cursor, limit = pageSize, assetCode, deadlineStatus, requestedFrom, requestedTo, minOverdueHours,
} = {}) {
  requireRole(actor, planner, technician);
  const size = typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if ((type !== undefined && !['corrective', 'preventive'].includes(type))
    || (priority !== undefined && !workOrderPriorities.includes(priority))
    || (deadlineStatus !== undefined && !workOrderDeadlineStatuses.has(deadlineStatus))
    || !Number.isInteger(size) || size < 1 || size > pageSize) {
    fail(400, 'Informe filtros válidos e um limite de até 100 ordens.', 'INVALID_MAINTENANCE_WORKLIST_FILTER');
  }
  if ((requestedFrom !== undefined && !isBusinessDate(requestedFrom)) || (requestedTo !== undefined && !isBusinessDate(requestedTo))
    || (requestedFrom && requestedTo && requestedFrom > requestedTo)) {
    fail(400, 'Informe um intervalo válido de datas de solicitação em UTC.', 'INVALID_MAINTENANCE_WORKLIST_DATE_RANGE');
  }
  const overdueHours = typeof minOverdueHours === 'string' && /^(0|[1-9]\d{0,9})$/.test(minOverdueHours)
    ? Number(minOverdueHours) : minOverdueHours;
  if (overdueHours !== undefined && (!Number.isInteger(overdueHours) || overdueHours < 0 || overdueHours > 2147483647)) {
    fail(400, 'Informe um número inteiro não negativo de horas de atraso.', 'INVALID_MAINTENANCE_WORKLIST_OVERDUE_HOURS');
  }
  const position = worklistCursor(cursor);
  const asset = assetCode === undefined ? null : code(assetCode);
  const { rows } = await db.query(`WITH queue AS (
    SELECT work.*, CASE WHEN status = 'REQUESTED' THEN 2 WHEN downtime THEN 0 ELSE 1 END AS rank,
      CASE WHEN due_at IS NULL THEN 'NO_DEADLINE' WHEN due_at < statement_timestamp() THEN 'OVERDUE'
        ELSE 'SCHEDULED' END AS "deadlineStatus",
      CASE WHEN $13::integer IS NOT NULL AND due_at < statement_timestamp()
        THEN floor(extract(epoch FROM statement_timestamp() - due_at) / 3600)::bigint END AS "overdueHours"
    FROM erp_maintenance_order work
    WHERE company_id = $1 AND branch_id = $2 AND status IN ('REQUESTED', 'IN_PROGRESS')
      AND ($3::text IS NULL OR type = $3) AND ($9::text IS NULL OR asset_code = $9)
      AND ($11::date IS NULL OR requested_at >= ($11::date::timestamp AT TIME ZONE 'UTC'))
      AND ($12::date IS NULL OR requested_at < (($12::date + 1)::timestamp AT TIME ZONE 'UTC'))
  ), selected AS (
    SELECT * FROM queue WHERE ($4::int IS NULL OR rank = $4) AND ($10::text IS NULL OR "deadlineStatus" = $10)
      AND ($13::integer IS NULL OR "overdueHours" >= $13)
  ), backlog AS (
    SELECT rank, count(*)::text AS "orderCount",
      count(*) FILTER (WHERE "deadlineStatus" = 'OVERDUE')::text AS "overdueCount",
      count(*) FILTER (WHERE "deadlineStatus" = 'NO_DEADLINE')::text AS "noDeadlineCount",
      max("overdueHours")::text AS "maxOverdueHours",
      to_char(min(requested_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "oldestRequestedAt"
    FROM selected GROUP BY rank
  ), page AS (
    SELECT * FROM selected WHERE ($5::int IS NULL OR (rank, requested_at, id) > ($5, $6::timestamptz, $7::uuid))
    ORDER BY rank, requested_at, id LIMIT $8
  )
  SELECT ${orders}, page.rank, "deadlineStatus", "overdueHours"::text AS "overdueHours",
    to_char(requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt", totals."worklistSummary"
  FROM (SELECT coalesce(jsonb_agg(to_jsonb(backlog) ORDER BY rank), '[]') AS "worklistSummary" FROM backlog) totals
  LEFT JOIN page ON true ORDER BY page.rank, requested_at, id`, [actor.companyId, actor.branchId, type ?? null,
    priority === undefined ? null : workOrderPriorities.indexOf(priority), ...position, size + 1, asset, deadlineStatus ?? null,
    requestedFrom ?? null, requestedTo ?? null, overdueHours ?? null]);
  const page = rows.slice(0, size);
  const last = page.at(-1);
  return {
    workOrders: rows[0].id ? page.map(({ rank, cursorAt: _cursorAt, worklistSummary, overdueHours: elapsed, ...order }) =>
      ({ ...order, priority: workOrderPriorities[rank], ...(overdueHours === undefined ? {} : { overdueHours: elapsed }) })) : [],
    summary: rows[0].worklistSummary.map(({ rank, maxOverdueHours, ...group }) =>
      ({ priority: workOrderPriorities[rank], ...group, ...(overdueHours === undefined ? {} : { maxOverdueHours }) })),
    nextCursor: rows.length > size ? `${last.rank}~${last.cursorAt}~${last.id}` : null,
  };
}

export async function exportMaintenanceWorkOrderWorklist(db, actor, filters) {
  const page = await listMaintenanceWorkOrderWorklist(db, actor, filters);
  const { requestedFrom, requestedTo, minOverdueHours } = filters ?? {};
  const window = Object.fromEntries(Object.entries({ requestedFrom, requestedTo,
    minOverdueHours: minOverdueHours === undefined ? undefined : Number(minOverdueHours),
  }).filter(([, value]) => value !== undefined));
  return { schemaVersion: 1, ...page, ...(Object.keys(window).length ? { filters: window } : {}) };
}

function workOrderBlocker(actor, order, action) {
  const transition = orderTransitions.get(action);
  if (actor.role !== transition.role) return 'MAINTENANCE_ACCESS_DENIED';
  if (action !== 'cancel' && order.requestedBy === actor.id) return 'MAINTENANCE_SEGREGATION_REQUIRED';
  return transition.statuses.includes(order.status) ? null : 'MAINTENANCE_INVALID_STATE';
}

const activeDowntime = (company, branch, asset) => `SELECT 1 FROM erp_maintenance_order active_order
  WHERE active_order.company_id = ${company} AND active_order.branch_id = ${branch} AND active_order.asset_code = ${asset}
    AND active_order.downtime AND active_order.status = 'IN_PROGRESS'`;

function describeWorkOrderActions(actor, order, hasActiveDowntime, historical) {
  const blockerFor = action => historical ? 'MAINTENANCE_ORDER_HISTORICAL_READ_ONLY' : workOrderBlocker(actor, order, action);
  const availability = blocker => ({ allowed: blocker === null, blocker });
  const start = blockerFor('start');
  return { start: availability(start), startDowntime: availability(start ?? (hasActiveDowntime ? 'ASSET_DOWNTIME_CONFLICT' : null)),
    finish: availability(blockerFor('finish')), cancel: availability(blockerFor('cancel')) };
}

export async function getWorkOrder(db, actor, id, { asOf, orderActions } = {}) {
  requireRole(actor, planner, technician);
  if (asOf !== undefined && !isBusinessDate(asOf)) {
    fail(400, 'Informe uma data de corte válida em UTC.', 'INVALID_MAINTENANCE_ORDER_CUTOFF');
  }
  if (orderActions !== undefined && orderActions !== '1') {
    fail(400, 'Use orderActions=1 para consultar as ações da ordem.', 'INVALID_MAINTENANCE_ORDER_ACTIONS');
  }
  const checkDowntime = orderActions === '1' && asOf === undefined && actor.role === technician;
  const { rows: [row] } = await db.query(
    `WITH bounds AS (SELECT (($4::date + 1)::timestamp AT TIME ZONE 'UTC') AS ends_at)
     SELECT ${orders}, started_at < ends_at AS started_visible, finished_at < ends_at AS finished_visible, (
       SELECT coalesce(jsonb_agg(jsonb_build_object('id', event.id::text, 'action', event.action, 'actorId', event.actor_id,
         'beforeStatus', event.before_status, 'afterStatus', event.after_status, 'reason', event.reason,
         'occurredAt', event.occurred_at) ORDER BY event.id), '[]')
       FROM erp_maintenance_order_history event
       WHERE event.company_id = work.company_id AND event.branch_id = work.branch_id AND event.order_id = work.id
         AND (ends_at IS NULL OR event.occurred_at < ends_at)
     ) AS history ${checkDowntime ? `, EXISTS (${activeDowntime('work.company_id', 'work.branch_id', 'work.asset_code')}) AS active_downtime` : ''}
     FROM erp_maintenance_order work CROSS JOIN bounds
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 AND (ends_at IS NULL OR requested_at < ends_at)`,
    [actor.companyId, actor.branchId, orderId(id), asOf ?? null],
  );
  if (!row) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  const { started_visible: started, finished_visible: finished, active_downtime: hasActiveDowntime, ...order } = row;
  const visible = asOf === undefined ? order : {
    ...order, asOf,
    status: finished ? order.status : started ? 'IN_PROGRESS' : 'REQUESTED',
    downtime: Boolean(started && order.downtime),
    startedAt: started ? order.startedAt : null, startedBy: started ? order.startedBy : null,
    finishedAt: finished ? order.finishedAt : null, finishedBy: finished ? order.finishedBy : null,
  };
  return orderActions === '1'
    ? { ...visible, orderActions: describeWorkOrderActions(actor, visible, hasActiveDowntime, asOf !== undefined) }
    : visible;
}

export async function exportMaintenanceWorkOrder(db, actor, id, selection) {
  return { schemaVersion: 1, order: await getWorkOrder(db, actor, id, selection) };
}

export async function createWorkOrder(client, actor, input) {
  requireRole(actor, planner);
  if (!['corrective', 'preventive'].includes(input.type)) fail(400, 'Informe o tipo da manutenção.', 'INVALID_MAINTENANCE_TYPE');
  const assetCode = code(input.assetCode);
  const { rows: [order] } = await client.query(
    `INSERT INTO erp_maintenance_order (id, company_id, branch_id, asset_code, type, summary, requested_by, due_at)
     SELECT $1, company_id, branch_id, code, $5, $6, $7, $8 FROM erp_maintenance_asset
     WHERE company_id = $2 AND branch_id = $3 AND code = $4 RETURNING ${orders}`,
    [randomUUID(), actor.companyId, actor.branchId, assetCode, input.type,
      text(input.summary, 'o resumo do trabalho', 400), actor.id, scheduledDate(input.dueAt)],
  );
  if (!order) fail(404, 'Ativo não encontrado na filial.', 'MAINTENANCE_ASSET_NOT_FOUND');
  await appendHistory(client, actor, null, order, 'request', null);
  return order;
}

async function startOrder(client, actor, previous, input) {
  if (typeof input.downtime !== 'boolean') fail(400, 'Informe se o ativo ficará indisponível.', 'INVALID_MAINTENANCE_DOWNTIME');
  const scope = [actor.companyId, actor.branchId, previous.assetCode];
  if (input.downtime) {
    const existing = await client.query(`${activeDowntime('$1', '$2', '$3')} LIMIT 1`, scope);
    if (existing.rowCount) fail(409, 'Já existe uma indisponibilidade em andamento para este ativo.', 'ASSET_DOWNTIME_CONFLICT');
  }
  const { rows: [order] } = await client.query(
    `UPDATE erp_maintenance_order SET status = 'IN_PROGRESS', started_by = $4, downtime = $5,
       started_at = GREATEST(clock_timestamp(), requested_at, CASE WHEN $5 THEN (
         SELECT max(finished_at) FROM erp_maintenance_order WHERE company_id = $1 AND branch_id = $2 AND asset_code = $6 AND downtime
       ) END)
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${orders}`,
    [actor.companyId, actor.branchId, previous.id, actor.id, input.downtime, previous.assetCode],
  );
  await appendHistory(client, actor, previous, order, 'start', null);
  return order;
}

async function endOrder(client, actor, previous, action, input) {
  const reason = text(input.reason, 'a justificativa', 400);
  const status = action === 'cancel' ? 'CANCELLED' : 'COMPLETED';
  await releaseRemainingMaintenanceParts(client, actor, previous.id, reason);
  const { rows: [order] } = await client.query(
    `UPDATE erp_maintenance_order SET status = $4, finished_by = $5,
       finished_at = GREATEST(clock_timestamp(), started_at, requested_at)
     WHERE company_id = $1 AND branch_id = $2 AND id = $3 RETURNING ${orders}`,
    [actor.companyId, actor.branchId, previous.id, status, actor.id],
  );
  await appendHistory(client, actor, previous, order, action, reason);
  return order;
}

export async function applyWorkOrderAction(client, actor, id, action, input = {}) {
  const transition = orderTransitions.get(action);
  if (!transition) fail(404, 'Ação de manutenção não encontrada.', 'INVALID_MAINTENANCE_ACTION');
  requireRole(actor, transition.role);
  const scope = [actor.companyId, actor.branchId, orderId(id)];
  // Asset locks serialize starts and endings across all orders of the same equipment.
  await client.query(
    `SELECT asset.code FROM erp_maintenance_asset asset JOIN erp_maintenance_order work
       ON asset.company_id = work.company_id AND asset.branch_id = work.branch_id AND asset.code = work.asset_code
     WHERE work.company_id = $1 AND work.branch_id = $2 AND work.id = $3 FOR UPDATE OF asset`, scope,
  );
  const { rows: [previous] } = await client.query(
    `SELECT ${orders} FROM erp_maintenance_order WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`, scope,
  );
  if (!previous) fail(404, 'Ordem de manutenção não encontrada.', 'MAINTENANCE_ORDER_NOT_FOUND');
  const blocker = workOrderBlocker(actor, previous, action);
  if (blocker === 'MAINTENANCE_SEGREGATION_REQUIRED') fail(403, 'O solicitante da ordem não pode executá-la.', blocker);
  if (blocker === 'MAINTENANCE_INVALID_STATE') fail(409,
    action === 'start' ? 'A ordem já foi iniciada ou encerrada.' : 'A ordem não admite essa transição.', blocker);
  return action === 'start' ? startOrder(client, actor, previous, input) : endOrder(client, actor, previous, action, input);
}
