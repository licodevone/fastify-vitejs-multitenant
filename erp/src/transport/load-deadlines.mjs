import { fail } from '../platform/errors.mjs';

const pageSize = 100;
const roles = new Set(['transport_dispatcher', 'transport_receiver']);
const statuses = new Set(['ALL', 'OVERDUE', 'DUE_TODAY', 'UPCOMING', 'NO_DEADLINE']);

export async function listTransportLoadDeadlines(db, actor, { days = 30, status = 'ALL' } = {}) {
  if (!roles.has(actor?.role) || !actor.id || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem acesso aos prazos das cargas.', 'TRANSPORT_LOAD_ACCESS_DENIED');
  }
  const horizon = typeof days === 'string' && /^[1-9][0-9]{0,2}$/.test(days) ? Number(days) : days;
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 180 || !statuses.has(status)) {
    fail(400, 'Escolha um filtro de prazo válido e uma janela de 1 a 180 dias.', 'INVALID_TRANSPORT_LOAD_DEADLINE_FILTER');
  }
  const { rows: [result] } = await db.query(`WITH branch_zone AS (
      SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
        ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
          THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
      FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
      WHERE branch.company_id = $1 AND branch.id = $2
    ), local_clock AS (
      SELECT zone, (statement_timestamp() AT TIME ZONE zone)::date AS as_of FROM branch_zone
    ), pending_loads AS (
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
        CASE WHEN load.due_on IS NULL THEN 'NO_DEADLINE' WHEN load.due_on < clock.as_of THEN 'OVERDUE'
          WHEN load.due_on = clock.as_of THEN 'DUE_TODAY' ELSE 'UPCOMING' END AS "deadlineStatus"
      FROM pending_loads load CROSS JOIN local_clock clock
      WHERE load.due_on IS NULL OR load.due_on <= clock.as_of + $3::integer
    ), page AS (
      SELECT * FROM candidates WHERE $4 = 'ALL' OR "deadlineStatus" = $4
      ORDER BY "dueOn" NULLS LAST, id LIMIT $5
    )
    SELECT zone AS "timeZone", to_char(as_of, 'YYYY-MM-DD') AS "asOf",
      to_char(as_of + $3::integer, 'YYYY-MM-DD') AS through,
      coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY "dueOn" NULLS LAST, id) FROM page), '[]') AS loads
    FROM local_clock`, [actor.companyId, actor.branchId, horizon, status, pageSize + 1]);
  if (!result) fail(404, 'Filial não encontrada no escopo do perfil.', 'TRANSPORT_BRANCH_NOT_FOUND');
  const { loads, ...window } = result;
  return { ...window, days: horizon, status, loads: loads.slice(0, pageSize), truncated: loads.length > pageSize };
}

export async function exportTransportLoadDeadlines(db, actor, filters) {
  const report = await listTransportLoadDeadlines(db, actor, filters);
  return { schemaVersion: 1, ...report };
}
