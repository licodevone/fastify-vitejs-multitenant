import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { isTransportOccurrenceType } from './index.mjs';

const readers = new Set(['transport_dispatcher', 'transport_receiver']);
const pageSize = 100;
const maximumDaysFromPromise = 3652058;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const statuses = new Set(['NO_PROMISE', 'ON_TIME_DELIVERED', 'LATE_DELIVERED', 'PENDING_WITHIN_PROMISE', 'PENDING_LATE']);

function performanceScope(actor, from, to) {
  if (!readers.has(actor?.role) || !actor.companyId || !actor.branchId) {
    fail(403, 'O perfil não tem acesso ao desempenho de transportadoras.', 'TRANSPORT_ACCESS_DENIED');
  }
  if ((from !== undefined && !isBusinessDate(from)) || (to !== undefined && !isBusinessDate(to))) {
    fail(400, 'Informe datas válidas no formato AAAA-MM-DD.', 'INVALID_TRANSPORT_PERFORMANCE_PERIOD');
  }
  return [actor.companyId, actor.branchId, from ?? null, to ?? null];
}

const performanceCohort = `WITH scope AS (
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
      SELECT transport.id, transport.sale_id, transport.shipment_id, transport.carrier_id, transport.carrier_name,
        transport.dispatched_at, transport.promised_delivery_on,
        CASE WHEN transport.delivered_at < ((bounds.last_day + 1)::timestamp AT TIME ZONE bounds.zone)
             THEN transport.delivered_at END AS delivered_at,
        (transport.delivered_at AT TIME ZONE bounds.zone)::date AS delivered_on, bounds.last_day
      FROM erp_transport_record transport CROSS JOIN bounds
      WHERE transport.company_id = $1 AND transport.branch_id = $2
        AND bounds.last_day <= bounds.today AND bounds.last_day - bounds.first_day BETWEEN 0 AND 365
        AND transport.dispatched_at >= (bounds.first_day::timestamp AT TIME ZONE bounds.zone)
        AND transport.dispatched_at < ((bounds.last_day + 1)::timestamp AT TIME ZONE bounds.zone)
    ), classified AS (
      SELECT *, CASE WHEN promised_delivery_on IS NULL THEN 'NO_PROMISE'
        WHEN delivered_at IS NOT NULL AND delivered_on <= promised_delivery_on THEN 'ON_TIME_DELIVERED'
        WHEN delivered_at IS NOT NULL THEN 'LATE_DELIVERED'
        WHEN last_day <= promised_delivery_on THEN 'PENDING_WITHIN_PROMISE'
        ELSE 'PENDING_LATE' END AS status
      FROM cohort
    )`;

const reportBounds = `SELECT to_char(first_day, 'YYYY-MM-DD') AS "from", to_char(last_day, 'YYYY-MM-DD') AS "to", zone AS "timeZone",
  last_day <= today AND last_day - first_day BETWEEN 0 AND 365 AS valid`;

function validatePerformanceReport(report) {
  if (!report) fail(404, 'Filial não encontrada no escopo do perfil.', 'TRANSPORT_BRANCH_NOT_FOUND');
  if (!report.valid) {
    fail(400, 'Informe um período de até 366 dias, em ordem e encerrado até a data local atual.', 'INVALID_TRANSPORT_PERFORMANCE_PERIOD');
  }
}

export async function getCarrierPerformance(db, actor, { from, to, deliveryTiming } = {}) {
  const scope = performanceScope(actor, from, to);
  if (deliveryTiming !== undefined && deliveryTiming !== '1') {
    fail(400, 'Use deliveryTiming=1 para detalhar o cumprimento do prazo de entrega.', 'INVALID_CARRIER_PERFORMANCE_TIMING');
  }
  const { rows: [report] } = await db.query(`${performanceCohort}, names AS (
      SELECT DISTINCT ON (carrier_id) carrier_id, carrier_name FROM cohort
      ORDER BY carrier_id, dispatched_at DESC, carrier_name
    ), carriers AS (
      SELECT classified.carrier_id AS "carrierId", names.carrier_name AS "carrierName", count(*)::text AS dispatched,
        count(delivered_at)::text AS delivered, count(*) FILTER (WHERE delivered_at IS NULL)::text AS "inProgress",
        count(promised_delivery_on)::text AS "withPromise",
        count(*) FILTER (WHERE status = 'NO_PROMISE')::text AS "withoutPromise",
        count(*) FILTER (WHERE status = 'ON_TIME_DELIVERED')::text AS "onTimeDelivered",
        count(*) FILTER (WHERE status = 'LATE_DELIVERED')::text AS "lateDelivered",
        count(*) FILTER (WHERE status = 'PENDING_LATE')::text AS "pendingLate",
        count(*) FILTER (WHERE status = 'PENDING_WITHIN_PROMISE')::text AS "pendingWithinPromise",
        coalesce(sum((extract(epoch FROM delivered_at - dispatched_at) * 1000000)::numeric(30,0)), 0)::text AS "totalTransitMicroseconds"${deliveryTiming ? `,
        jsonb_build_object(
          'earlyDelivered', count(*) FILTER (WHERE delivered_at IS NOT NULL AND delivered_on < promised_delivery_on)::text,
          'onPromiseDayDelivered', count(*) FILTER (WHERE delivered_at IS NOT NULL AND delivered_on = promised_delivery_on)::text,
          'maximumLateDays', max(delivered_on - promised_delivery_on) FILTER (WHERE status = 'LATE_DELIVERED'),
          'totalLateDays', coalesce(sum(delivered_on - promised_delivery_on) FILTER (WHERE status = 'LATE_DELIVERED'), 0)::text
        ) AS "promiseTiming"` : ''}
      FROM classified JOIN names USING (carrier_id)
      GROUP BY classified.carrier_id, names.carrier_name ORDER BY names.carrier_name, classified.carrier_id LIMIT $5
    )
    ${reportBounds},
      coalesce((SELECT jsonb_agg(to_jsonb(carriers) ORDER BY "carrierName", "carrierId") FROM carriers), '[]') AS carriers
    FROM bounds`, [...scope, pageSize + 1]);
  validatePerformanceReport(report);
  const { from: firstDay, to: lastDay, timeZone, carriers } = report;
  return { from: firstDay, to: lastDay, timeZone, carriers: carriers.slice(0, pageSize), truncated: carriers.length > pageSize,
    ...(deliveryTiming === undefined ? {} : { deliveryTiming }) };
}

export async function exportCarrierPerformance(db, actor, filters) {
  const report = await getCarrierPerformance(db, actor, filters);
  return { schemaVersion: 1, ...report };
}

function daysFromPromiseBound(value) {
  if (value === undefined) return undefined;
  const days = typeof value === 'string' && /^(?:0|-?[1-9]\d{0,6})$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(days) || Math.abs(days) > maximumDaysFromPromise) {
    fail(400, 'Informe limites inteiros em dias para a diferença em relação ao prazo.', 'INVALID_CARRIER_PERFORMANCE_DAYS_RANGE');
  }
  return days;
}

export async function getCarrierPerformanceDispatches(db, actor, carrierId, {
  from, to, status, cursor, minDaysFromPromise, maxDaysFromPromise, occurrenceDetail, occurrenceType, occurrenceFrom, occurrenceTo,
} = {}) {
  const scope = performanceScope(actor, from, to);
  if (typeof carrierId !== 'string' || !uuid.test(carrierId) || (status !== undefined && !statuses.has(status))
    || (cursor !== undefined && (typeof cursor !== 'string' || !uuid.test(cursor)))) {
    fail(400, 'Informe transportadora, situação e cursor válidos.', 'INVALID_CARRIER_PERFORMANCE_DISPATCH_FILTER');
  }
  const minimum = daysFromPromiseBound(minDaysFromPromise);
  const maximum = daysFromPromiseBound(maxDaysFromPromise);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    fail(400, 'Informe o intervalo em dias em ordem crescente.', 'INVALID_CARRIER_PERFORMANCE_DAYS_RANGE');
  }
  if ((occurrenceDetail !== undefined && occurrenceDetail !== '1')
    || (occurrenceType !== undefined && occurrenceType !== 'NONE' && !isTransportOccurrenceType(occurrenceType))) {
    fail(400, 'Selecione um tipo de ocorrência válido ou use occurrenceDetail=1.', 'INVALID_CARRIER_PERFORMANCE_OCCURRENCE_FILTER');
  }
  if ((occurrenceFrom !== undefined && !isBusinessDate(occurrenceFrom)) || (occurrenceTo !== undefined && !isBusinessDate(occurrenceTo))
    || (occurrenceFrom && occurrenceTo && occurrenceFrom > occurrenceTo)) {
    fail(400, 'Informe um intervalo válido de ocorrência em UTC.', 'INVALID_CARRIER_PERFORMANCE_OCCURRENCE_RANGE');
  }
  const includeOccurrences = occurrenceDetail === '1' || [occurrenceType, occurrenceFrom, occurrenceTo].some(value => value !== undefined);
  const visibleOccurrences = (alias) => `FROM erp_transport_event event
    WHERE event.transport_record_id = ${alias}."transportId"
      AND event.action = 'occurrence' AND event.occurred_at < ${alias}.occurrence_cutoff`;
  const matchingOccurrences = `${visibleOccurrences('dispatch')}
      AND ($12::date IS NULL OR event.occurred_at >= ($12::date::timestamp AT TIME ZONE 'UTC'))
      AND ($13::date IS NULL OR event.occurred_at < (($13::date + 1)::timestamp AT TIME ZONE 'UTC'))`;
  const { rows: [report] } = await db.query(`${performanceCohort}, carrier_dispatches AS (
      SELECT id AS "transportId", sale_id AS "saleId", shipment_id AS "shipmentId",
        dispatched_at AS "dispatchedAt", promised_delivery_on AS "promisedDeliveryOn", delivered_at AS "deliveredAt",
        (CASE WHEN delivered_at IS NULL THEN last_day ELSE delivered_on END) - promised_delivery_on AS "daysFromPromise", status
      FROM classified WHERE carrier_id = $5
    )${includeOccurrences ? `, occurrence_dispatches AS (
      SELECT carrier_dispatches.*, (bounds.last_day + 1)::timestamp AT TIME ZONE bounds.zone AS occurrence_cutoff
      FROM carrier_dispatches CROSS JOIN bounds
    )` : ''}, status_totals AS (
      SELECT status, count(*) AS total FROM carrier_dispatches GROUP BY status
    ), filtered AS (
      SELECT * FROM ${includeOccurrences ? 'occurrence_dispatches' : 'carrier_dispatches'} dispatch
      WHERE ($6::text IS NULL OR status = $6)
        AND ($9::integer IS NULL OR "daysFromPromise" >= $9)
        AND ($10::integer IS NULL OR "daysFromPromise" <= $10)
        ${includeOccurrences ? `AND CASE
          WHEN $11::text = 'NONE' THEN NOT EXISTS (SELECT 1 ${matchingOccurrences})
          WHEN $11 IS NULL AND $12 IS NULL AND $13 IS NULL THEN true
          ELSE EXISTS (SELECT 1 ${matchingOccurrences} AND ($11 IS NULL OR event.occurrence_type = $11))
        END` : ''}
    ), selected AS (
      SELECT * FROM filtered WHERE ($7::uuid IS NULL OR "transportId" > $7)
      ORDER BY "transportId" LIMIT $8
    )${includeOccurrences ? `, enriched AS (
      SELECT to_jsonb(selected) - 'occurrence_cutoff' || jsonb_build_object(
        'occurrenceCount', (SELECT count(*)::text ${visibleOccurrences('selected')}),
        'latestOccurrence', (SELECT jsonb_build_object('type', event.occurrence_type, 'occurredAt', event.occurred_at)
          ${visibleOccurrences('selected')} ORDER BY event.occurred_at DESC, event.id DESC LIMIT 1)
      ) AS dispatch, "transportId" FROM selected
    )` : ''}
    ${reportBounds},
      coalesce((SELECT jsonb_agg(${includeOccurrences ? 'dispatch' : 'to_jsonb(selected)'} ORDER BY "transportId")
        FROM ${includeOccurrences ? 'enriched' : 'selected'}), '[]') AS dispatches,
      coalesce((SELECT jsonb_object_agg(status, total::text) FROM status_totals), '{}') AS "statusTotals",
      (SELECT count(*)::text FROM filtered) AS "filteredCount"
    FROM bounds`, [...scope, carrierId, status ?? null, cursor ?? null, pageSize + 1, minimum ?? null, maximum ?? null,
    ...(includeOccurrences ? [occurrenceType ?? null, occurrenceFrom ?? null, occurrenceTo ?? null] : [])]);
  validatePerformanceReport(report);
  const dispatches = report.dispatches.slice(0, pageSize);
  return { from: report.from, to: report.to, timeZone: report.timeZone, carrierId: carrierId.toLowerCase(),
    status: status ?? null, cursor: cursor ?? null,
    ...(minimum === undefined ? {} : { minDaysFromPromise: minimum }),
    ...(maximum === undefined ? {} : { maxDaysFromPromise: maximum }),
    ...(includeOccurrences ? { occurrenceDetail: '1' } : {}),
    ...(occurrenceType === undefined ? {} : { occurrenceType }),
    ...(occurrenceFrom === undefined ? {} : { occurrenceFrom }),
    ...(occurrenceTo === undefined ? {} : { occurrenceTo }),
    statusCounts: Object.fromEntries([...statuses].map(status => [status, report.statusTotals[status] ?? '0'])),
    filteredCount: report.filteredCount, dispatches,
    nextCursor: report.dispatches.length > pageSize ? dispatches.at(-1).transportId : null };
}
