import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const readers = new Set(['transport_dispatcher', 'transport_receiver']);
const pageSize = 100;

export async function getCarrierPerformance(db, actor, { from, to } = {}) {
  if (!readers.has(actor?.role) || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem acesso ao desempenho de transportadoras.', 'TRANSPORT_ACCESS_DENIED');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to))) {
    fail(400, 'Informe datas válidas no formato AAAA-MM-DD.', 'INVALID_TRANSPORT_PERFORMANCE_PERIOD');
  }
  const { rows: [report] } = await db.query(`WITH scope AS (
      SELECT CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
               ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
                                                  THEN 'America/Sao_Paulo' ELSE 'UTC' END) END AS zone
      FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
      WHERE branch.company_id = $1 AND branch.id = $2
    ), latest AS (
      SELECT zone, (statement_timestamp() AT TIME ZONE zone)::date AS today,
        coalesce($4::date, (statement_timestamp() AT TIME ZONE zone)::date) AS last_day FROM scope
    ), bounds AS (
      SELECT *, coalesce($3::date, greatest(date '0001-01-01', last_day - 29)) AS first_day FROM latest
    ), cohort AS (
      SELECT transport.carrier_id, transport.carrier_name, transport.dispatched_at, transport.promised_delivery_on,
        CASE WHEN transport.delivered_at < ((bounds.last_day + 1)::timestamp AT TIME ZONE bounds.zone)
             THEN transport.delivered_at END AS delivered_at,
        (transport.delivered_at AT TIME ZONE bounds.zone)::date AS delivered_on, bounds.last_day
      FROM erp_transport_record transport CROSS JOIN bounds
      WHERE transport.company_id = $1 AND transport.branch_id = $2
        AND bounds.last_day <= bounds.today AND bounds.last_day - bounds.first_day BETWEEN 0 AND 365
        AND transport.dispatched_at >= (bounds.first_day::timestamp AT TIME ZONE bounds.zone)
        AND transport.dispatched_at < ((bounds.last_day + 1)::timestamp AT TIME ZONE bounds.zone)
    ), names AS (
      SELECT DISTINCT ON (carrier_id) carrier_id, carrier_name FROM cohort
      ORDER BY carrier_id, dispatched_at DESC, carrier_name
    ), carriers AS (
      SELECT cohort.carrier_id AS "carrierId", names.carrier_name AS "carrierName", count(*)::text AS dispatched,
        count(delivered_at)::text AS delivered, count(*) FILTER (WHERE delivered_at IS NULL)::text AS "inProgress",
        count(promised_delivery_on)::text AS "withPromise",
        count(*) FILTER (WHERE promised_delivery_on IS NULL)::text AS "withoutPromise",
        count(*) FILTER (WHERE delivered_at IS NOT NULL AND delivered_on <= promised_delivery_on)::text AS "onTimeDelivered",
        count(*) FILTER (WHERE delivered_at IS NOT NULL AND delivered_on > promised_delivery_on)::text AS "lateDelivered",
        count(*) FILTER (WHERE delivered_at IS NULL AND last_day > promised_delivery_on)::text AS "pendingLate",
        count(*) FILTER (WHERE delivered_at IS NULL AND last_day <= promised_delivery_on)::text AS "pendingWithinPromise",
        coalesce(sum((extract(epoch FROM delivered_at - dispatched_at) * 1000000)::numeric(30,0)), 0)::text AS "totalTransitMicroseconds"
      FROM cohort JOIN names USING (carrier_id)
      GROUP BY cohort.carrier_id, names.carrier_name ORDER BY names.carrier_name, cohort.carrier_id LIMIT $5
    )
    SELECT to_char(first_day, 'YYYY-MM-DD') AS "from", to_char(last_day, 'YYYY-MM-DD') AS "to", zone AS "timeZone",
      last_day <= today AND last_day - first_day BETWEEN 0 AND 365 AS valid,
      coalesce((SELECT jsonb_agg(to_jsonb(carriers) ORDER BY "carrierName", "carrierId") FROM carriers), '[]') AS carriers
    FROM bounds`, [actor.companyId, actor.branchId, from ?? null, to ?? null, pageSize + 1]);
  if (!report) fail(404, 'Filial não encontrada no escopo do perfil.', 'TRANSPORT_BRANCH_NOT_FOUND');
  if (!report.valid) {
    fail(400, 'Informe um período de até 366 dias, em ordem e encerrado até a data local atual.', 'INVALID_TRANSPORT_PERFORMANCE_PERIOD');
  }
  const { from: firstDay, to: lastDay, timeZone, carriers } = report;
  return { from: firstDay, to: lastDay, timeZone, carriers: carriers.slice(0, pageSize), truncated: carriers.length > pageSize };
}

export async function exportCarrierPerformance(db, actor, filters) {
  const report = await getCarrierPerformance(db, actor, filters);
  return { schemaVersion: 1, ...report };
}
