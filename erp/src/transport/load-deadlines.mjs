import { fail } from '../platform/errors.mjs';

const pageSize = 100;
const roles = new Set(['transport_dispatcher', 'transport_receiver']);
const statuses = new Set(['ALL', 'OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_DEADLINE']);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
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

export async function listTransportLoadDeadlines(db, actor, { days = 30, status = 'ALL' } = {}) {
  const scope = deadlineScope(actor);
  const horizon = typeof days === 'string' && /^[1-9][0-9]{0,2}$/.test(days) ? Number(days) : days;
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 180 || !statuses.has(status)) {
    fail(400, 'Escolha um filtro de prazo válido e uma janela de 1 a 180 dias.', 'INVALID_TRANSPORT_LOAD_DEADLINE_FILTER');
  }
  const { rows: [result] } = await db.query(`${localClock}, pending_loads AS (
      SELECT load.id, load.reference, load.status AS "loadStatus", load.carrier_name AS "carrierName",
        min(record.promised_delivery_on) AS due_on, count(*)::integer AS "pendingShipments",
        count(*) FILTER (WHERE record.promised_delivery_on IS NULL)::integer AS "pendingWithoutPromise"
      FROM erp_transport_load load
      JOIN erp_transport_load_shipment shipment ON shipment.load_id = load.id AND shipment.cancelled_at IS NULL
      JOIN erp_transport_record record ON record.id = shipment.transport_record_id AND record.status <> 'DELIVERED'
      WHERE load.company_id = $1 AND load.branch_id = $2 AND load.status <> 'CANCELLED'
      GROUP BY load.id
    ), candidates AS (
      SELECT load.id, load.reference, load."loadStatus", load."carrierName", load."pendingShipments",
        load."pendingWithoutPromise", to_char(load.due_on, 'YYYY-MM-DD') AS "dueOn", load.due_on - clock.as_of AS "daysUntilDue",
        ${pendingDeadlineStatus('load.due_on', 'clock.as_of')} AS "deadlineStatus"
      FROM pending_loads load CROSS JOIN local_clock clock
      WHERE load.due_on IS NULL OR load.due_on <= clock.as_of + $3::integer
    ), page AS (
      SELECT * FROM candidates WHERE $4 = 'ALL' OR "deadlineStatus" = $4
      ORDER BY "dueOn" NULLS LAST, id LIMIT $5
    )
    SELECT zone AS "timeZone", to_char(as_of, 'YYYY-MM-DD') AS "asOf",
      to_char(as_of + $3::integer, 'YYYY-MM-DD') AS through,
      coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY "dueOn" NULLS LAST, id) FROM page), '[]') AS loads
    FROM local_clock`, [...scope, horizon, status, pageSize + 1]);
  if (!result) fail(404, 'Filial não encontrada no escopo do perfil.', 'TRANSPORT_BRANCH_NOT_FOUND');
  const { loads, ...window } = result;
  return { ...window, days: horizon, status, loads: loads.slice(0, pageSize), truncated: loads.length > pageSize };
}

export async function exportTransportLoadDeadlines(db, actor, filters) {
  const report = await listTransportLoadDeadlines(db, actor, filters);
  return { schemaVersion: 1, ...report };
}

export async function getTransportLoadDeadlineEvidence(db, actor, loadId) {
  const scope = deadlineScope(actor);
  if (typeof loadId !== 'string' || loadId.length !== 36 || !uuid.test(loadId)) {
    fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  }
  const { rows: [report] } = await db.query(`${localClock}
    SELECT load.id AS "loadId", load.reference, load.status AS "loadStatus", load.carrier_name AS "carrierName",
      clock.zone AS "timeZone", to_char(clock.as_of, 'YYYY-MM-DD') AS "asOf",
      coalesce((SELECT jsonb_agg(to_jsonb(member) ORDER BY member.position)
        FROM (SELECT shipment.position, record.id AS "transportId", record.shipment_id AS "shipmentId",
          record.sale_id AS "saleId", record.status, record.dispatched_at AS "dispatchedAt", record.delivered_at AS "deliveredAt",
          to_char(record.promised_delivery_on, 'YYYY-MM-DD') AS "promisedDeliveryOn",
          to_char(record.dispatched_at AT TIME ZONE clock.zone, 'YYYY-MM-DD') AS "dispatchedOn",
          to_char(record.delivered_at AT TIME ZONE clock.zone, 'YYYY-MM-DD') AS "deliveredOn",
          CASE WHEN record.status = 'DELIVERED' AND record.promised_delivery_on IS NOT NULL
            THEN CASE WHEN (record.delivered_at AT TIME ZONE clock.zone)::date <= record.promised_delivery_on
              THEN 'ON_TIME_DELIVERED' ELSE 'LATE_DELIVERED' END
            ELSE ${pendingDeadlineStatus('record.promised_delivery_on', 'clock.as_of')} END AS "deadlineStatus"
        FROM erp_transport_load_shipment shipment JOIN erp_transport_record record ON record.id = shipment.transport_record_id
        WHERE shipment.load_id = load.id AND shipment.cancelled_at IS NULL) member), '[]') AS shipments
    FROM erp_transport_load load CROSS JOIN local_clock clock
    WHERE load.company_id = $1 AND load.branch_id = $2 AND load.id = $3`, [...scope, loadId]);
  if (!report) fail(404, 'Carga não encontrada nesta filial.', 'TRANSPORT_LOAD_NOT_FOUND');
  return { schemaVersion: 1, ...report };
}
