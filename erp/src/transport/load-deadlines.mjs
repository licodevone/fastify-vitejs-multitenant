import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const pageSize = 100;
const roles = new Set(['transport_dispatcher', 'transport_receiver']);
const statuses = new Set(['ALL', 'OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_DEADLINE']);
const shipmentDeadlineStatuses = new Set([...statuses, 'ON_TIME_DELIVERED', 'LATE_DELIVERED']);
const pendingStages = new Set(['READY', 'DISPATCHED']);
const shipmentStatuses = new Set([...pendingStages, 'DELIVERED']);
const promiseCoverages = new Set(['COMPLETE', 'PARTIAL', 'MISSING']);
const shipmentPageSize = 30;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const validId = value => typeof value === 'string' && value.length === 36 && uuid.test(value);
const position = '(("dueOn" IS NULL), coalesce("dueOn", \'\'), id)';
const localClock = `WITH branch_zone AS (
      SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
        ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
          THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
      FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
      WHERE branch.company_id = $1 AND branch.id = $2
    ), local_clock AS (
      SELECT zone, (statement_timestamp() AT TIME ZONE zone)::date AS as_of FROM branch_zone
    )`;
const pendingDeadlineStatus = (dueDate, asOf) => `CASE
    WHEN ${dueDate} IS NULL THEN 'NO_DEADLINE' WHEN ${dueDate} < ${asOf} THEN 'OVERDUE'
    WHEN ${dueDate} = ${asOf} THEN 'DUE_TODAY' ELSE 'UPCOMING' END`;

function deadlineScope(actor) {
  if (!roles.has(actor?.role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem acesso aos prazos das cargas.', 'TRANSPORT_LOAD_ACCESS_DENIED');
  }
  return [actor.companyId, actor.branchId];
}

export async function listTransportLoadDeadlines(db, actor, {
  days = 30, status = 'ALL', carrierId, pendingStage, promiseCoverage, minimumOverdueShipments, cursor, limit = pageSize,
} = {}) {
  const scope = deadlineScope(actor);
  const horizon = typeof days === 'string' && /^[1-9][0-9]{0,2}$/.test(days) ? Number(days) : days;
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 180 || !statuses.has(status)) {
    fail(400, 'Escolha um filtro de prazo válido e uma janela de 1 a 180 dias.', 'INVALID_TRANSPORT_LOAD_DEADLINE_FILTER');
  }
  if (pendingStage !== undefined && !pendingStages.has(pendingStage)) {
    fail(400, 'Selecione uma fase pendente válida para os embarques.', 'INVALID_TRANSPORT_LOAD_PENDING_STAGE');
  }
  if (promiseCoverage !== undefined && !promiseCoverages.has(promiseCoverage)) {
    fail(400, 'Selecione uma cobertura válida de prazos prometidos.', 'INVALID_TRANSPORT_LOAD_PROMISE_COVERAGE');
  }
  const minimumOverdue = typeof minimumOverdueShipments === 'string' && /^[1-9][0-9]?$/.test(minimumOverdueShipments)
    ? Number(minimumOverdueShipments) : minimumOverdueShipments;
  if (minimumOverdue !== undefined && (!Number.isInteger(minimumOverdue) || minimumOverdue < 1 || minimumOverdue > 30)) {
    fail(400, 'Informe uma quantidade mínima entre 1 e 30 embarques em atraso.', 'INVALID_TRANSPORT_LOAD_OVERDUE_MINIMUM');
  }
  const size = typeof limit === 'string' && limit === String(Number(limit)) ? Number(limit) : limit;
  if (!Number.isInteger(size) || size < 1 || size > pageSize || (carrierId !== undefined && !validId(carrierId))) {
    fail(400, 'Informe uma transportadora válida e um limite entre 1 e 100 cargas.', 'INVALID_TRANSPORT_LOAD_DEADLINE_FILTER');
  }
  const [afterDue, afterId] = typeof cursor === 'string' && cursor.length <= 47 ? cursor.split('/') : [];
  if (cursor !== undefined && (!validId(afterId) || (afterDue !== 'none' && !isBusinessDate(afterDue))
      || cursor !== `${afterDue}/${afterId}`)) {
    fail(400, 'Informe um cursor válido da fila de prazos.', 'INVALID_TRANSPORT_LOAD_DEADLINE_CURSOR');
  }
  const { rows: [result] } = await db.query(`${localClock}, pending_loads AS (
      SELECT load.id, load.reference, load.status AS "loadStatus", load.carrier_name AS "carrierName",
        min(record.promised_delivery_on) AS due_on, count(*)::integer AS "pendingShipments",
        count(*) FILTER (WHERE record.status = 'READY')::integer AS "pendingReady",
        count(*) FILTER (WHERE record.status = 'DISPATCHED')::integer AS "pendingDispatched",
        count(*) FILTER (WHERE record.promised_delivery_on < clock.as_of)::integer AS "pendingOverdue",
        count(*) FILTER (WHERE record.promised_delivery_on IS NULL)::integer AS "pendingWithoutPromise"
      FROM erp_transport_load load
      JOIN erp_transport_load_shipment shipment ON shipment.load_id = load.id AND shipment.cancelled_at IS NULL
      JOIN erp_transport_record record ON record.id = shipment.transport_record_id AND record.status <> 'DELIVERED'
      CROSS JOIN local_clock clock
      WHERE load.company_id = $1 AND load.branch_id = $2 AND load.status <> 'CANCELLED'
        AND ($6::uuid IS NULL OR load.carrier_id = $6)
      GROUP BY load.id
    ), candidates AS (
      SELECT load.id, load.reference, load."loadStatus", load."carrierName", load."pendingShipments",
        load."pendingReady", load."pendingDispatched", load."pendingOverdue",
        load."pendingWithoutPromise", to_char(load.due_on, 'YYYY-MM-DD') AS "dueOn", load.due_on - clock.as_of AS "daysUntilDue",
        ${pendingDeadlineStatus('load.due_on', 'clock.as_of')} AS "deadlineStatus"
      FROM pending_loads load CROSS JOIN local_clock clock
      WHERE load.due_on IS NULL OR load.due_on <= clock.as_of + $3::integer
    ), filtered AS (
      SELECT * FROM candidates WHERE ($4 = 'ALL' OR "deadlineStatus" = $4)
        AND ($9::text IS NULL OR ($9 = 'READY' AND "pendingReady" > 0) OR ($9 = 'DISPATCHED' AND "pendingDispatched" > 0))
        AND ($10::text IS NULL OR $10 = CASE WHEN "pendingWithoutPromise" = 0 THEN 'COMPLETE'
          WHEN "pendingWithoutPromise" = "pendingShipments" THEN 'MISSING' ELSE 'PARTIAL' END)
        AND ($11::integer IS NULL OR "pendingOverdue" >= $11)
    ), groups AS (
      SELECT "deadlineStatus", count(*)::text AS "loadCount", sum("pendingShipments")::text AS "pendingShipments",
        sum("pendingReady")::text AS "pendingReady", sum("pendingDispatched")::text AS "pendingDispatched",
        sum("pendingOverdue")::text AS "pendingOverdue",
        sum("pendingWithoutPromise")::text AS "pendingWithoutPromise" FROM filtered GROUP BY "deadlineStatus"
    ), page AS (
      SELECT * FROM filtered
      WHERE $8::uuid IS NULL OR ${position} > (($7::text IS NULL), coalesce($7, ''), $8)
      ORDER BY "dueOn" NULLS LAST, id LIMIT $5
    )
    SELECT zone AS "timeZone", to_char(as_of, 'YYYY-MM-DD') AS "asOf",
      to_char(as_of + $3::integer, 'YYYY-MM-DD') AS through,
      ARRAY(SELECT to_jsonb(groups) FROM groups ORDER BY "deadlineStatus") AS summary,
      coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY "dueOn" NULLS LAST, id) FROM page), '[]') AS loads
    FROM local_clock`, [...scope, horizon, status, size + 1, carrierId ?? null, afterDue === 'none' ? null : afterDue ?? null,
    afterId ?? null, pendingStage ?? null, promiseCoverage ?? null, minimumOverdue ?? null]);
  if (!result) fail(404, 'Filial não encontrada no escopo do perfil.', 'TRANSPORT_BRANCH_NOT_FOUND');
  const { loads, ...window } = result;
  const page = loads.slice(0, size);
  const truncated = loads.length > size;
  const last = page.at(-1);
  return { ...window, days: horizon, status, ...(carrierId === undefined ? {} : { carrierId: carrierId.toLowerCase() }),
    ...(pendingStage === undefined ? {} : { pendingStage }),
    ...(promiseCoverage === undefined ? {} : { promiseCoverage }),
    ...(minimumOverdue === undefined ? {} : { minimumOverdueShipments: minimumOverdue }),
    ...(size === pageSize ? {} : { limit: size }), ...(cursor === undefined ? {} : { cursor: cursor.toLowerCase() }),
    loads: page, truncated, nextCursor: truncated ? `${last.dueOn ?? 'none'}/${last.id}` : null };
}

export async function exportTransportLoadDeadlines(db, actor, filters) {
  const report = await listTransportLoadDeadlines(db, actor, filters);
  return { schemaVersion: 1, ...report };
}

export async function getTransportLoadDeadlineEvidence(db, actor, loadId,
  { deadlineStatus = 'ALL', afterPosition, limit = shipmentPageSize, timing, shipmentStatus, shipmentId } = {}) {
  const scope = deadlineScope(actor);
  if (!validId(loadId)) {
    fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  }
  const size = typeof limit === 'string' && /^[1-9][0-9]?$/.test(limit) ? Number(limit) : limit;
  const after = typeof afterPosition === 'string' && /^[1-9][0-9]?$/.test(afterPosition) ? Number(afterPosition) : afterPosition;
  if (!shipmentDeadlineStatuses.has(deadlineStatus) || !Number.isInteger(size) || size < 1 || size > shipmentPageSize
      || (after !== undefined && (!Number.isInteger(after) || after < 1 || after > shipmentPageSize))) {
    fail(400, 'Informe uma faixa de prazo e um limite ou posição entre 1 e 30.', 'INVALID_TRANSPORT_SHIPMENT_DEADLINE_FILTER');
  }
  if (timing !== undefined && timing !== '1') {
    fail(400, 'Use timing=1 para consultar a diferença de prazo e o tempo em trânsito.', 'INVALID_TRANSPORT_SHIPMENT_DEADLINE_TIMING');
  }
  if (shipmentStatus !== undefined && !shipmentStatuses.has(shipmentStatus)) {
    fail(400, 'Selecione uma situação válida do embarque.', 'INVALID_TRANSPORT_SHIPMENT_STATUS');
  }
  const shipmentReference = typeof shipmentId === 'string' ? shipmentId.trim() : undefined;
  if (shipmentId !== undefined && (!shipmentReference || shipmentReference.length > 120 || shipmentReference.includes('\0'))) {
    fail(400, 'Informe o identificador da expedição com até 120 caracteres.', 'INVALID_TRANSPORT_SHIPMENT_REFERENCE');
  }
  const { rows: [report] } = await db.query(`${localClock}, selected_load AS (
      SELECT load.id AS "loadId", load.reference, load.status AS "loadStatus", load.carrier_name AS "carrierName",
        clock.zone AS "timeZone", clock.as_of
      FROM erp_transport_load load CROSS JOIN local_clock clock
      WHERE load.company_id = $1 AND load.branch_id = $2 AND load.id = $3
    ), members AS (
        SELECT shipment.position, record.id AS "transportId", record.shipment_id AS "shipmentId",
          record.sale_id AS "saleId", record.status, record.dispatched_at AS "dispatchedAt", record.delivered_at AS "deliveredAt",
          to_char(record.promised_delivery_on, 'YYYY-MM-DD') AS "promisedDeliveryOn",
          to_char(record.dispatched_at AT TIME ZONE load."timeZone", 'YYYY-MM-DD') AS "dispatchedOn",
          to_char(record.delivered_at AT TIME ZONE load."timeZone", 'YYYY-MM-DD') AS "deliveredOn",
          coalesce((record.delivered_at AT TIME ZONE load."timeZone")::date, load.as_of)
            - record.promised_delivery_on AS "promiseVarianceDays",
          floor(extract(epoch FROM coalesce(record.delivered_at, statement_timestamp()) - record.dispatched_at) / 60)::bigint AS "transitMinutes",
          CASE WHEN record.status = 'DELIVERED' AND record.promised_delivery_on IS NOT NULL
            THEN CASE WHEN (record.delivered_at AT TIME ZONE load."timeZone")::date <= record.promised_delivery_on
              THEN 'ON_TIME_DELIVERED' ELSE 'LATE_DELIVERED' END
            ELSE ${pendingDeadlineStatus('record.promised_delivery_on', 'load.as_of')} END AS "deadlineStatus"
        FROM selected_load load JOIN erp_transport_load_shipment shipment ON shipment.load_id = load."loadId"
        JOIN erp_transport_record record ON record.id = shipment.transport_record_id
        WHERE shipment.cancelled_at IS NULL
    ), groups AS (
      SELECT "deadlineStatus", count(*)::integer AS "shipmentCount" FROM members GROUP BY "deadlineStatus"
    ), matched AS (
      SELECT * FROM members WHERE ($4 = 'ALL' OR "deadlineStatus" = $4)
        AND ($8::text IS NULL OR status = $8)
        AND ($9::text IS NULL OR "shipmentId" = $9)
    ), page AS (
      SELECT * FROM matched WHERE ($5::integer IS NULL OR position > $5) ORDER BY position LIMIT $6
    )
    SELECT "loadId", reference, "loadStatus", "carrierName", "timeZone", to_char(as_of, 'YYYY-MM-DD') AS "asOf",
      ARRAY(SELECT to_jsonb(groups) FROM groups ORDER BY "deadlineStatus") AS summary,
      (SELECT count(*)::integer FROM matched) AS "filteredCount",
      ARRAY(SELECT CASE WHEN $7::boolean THEN to_jsonb(page) ELSE to_jsonb(page) - ARRAY['promiseVarianceDays', 'transitMinutes'] END
        FROM page ORDER BY position) AS shipments
    FROM selected_load`, [...scope, loadId, deadlineStatus, after ?? null, size + 1, timing === '1',
    shipmentStatus ?? null, shipmentReference ?? null]);
  if (!report) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  const shipments = report.shipments.slice(0, size);
  return { schemaVersion: 1, ...report, filters: { deadlineStatus, afterPosition: after ?? null, limit: size,
    ...(timing === '1' ? { timing } : {}), ...(shipmentStatus === undefined ? {} : { shipmentStatus }),
    ...(shipmentReference === undefined ? {} : { shipmentId: shipmentReference }) }, shipments,
    nextAfterPosition: report.shipments.length > size ? shipments.at(-1).position : null };
}
