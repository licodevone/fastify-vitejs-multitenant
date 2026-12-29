import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';

const orderIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const priorities = new Set(['REQUEST_ORDER', 'EARLIEST_DEADLINE', 'SHORTEST_REMAINING']);

function parseAvailability(availability, identifiers) {
  if (!Array.isArray(availability) || availability.length > identifiers.size) {
    fail(400, 'Informe até uma janela de datas por ordem selecionada.', 'INVALID_CAPACITY_AVAILABILITY');
  }
  const byOrder = new Map();
  for (const item of availability) {
    const { orderId, earliestDate, latestDate } = item ?? {};
    const id = typeof orderId === 'string' ? orderId.toLowerCase() : null;
    if (!identifiers.has(id) || byOrder.has(id) || (earliestDate === undefined && latestDate === undefined)
        || (earliestDate !== undefined && !isBusinessDate(earliestDate))
        || (latestDate !== undefined && !isBusinessDate(latestDate))
        || (earliestDate && latestDate && earliestDate > latestDate)) {
      fail(400, 'Indique datas de início ou limite válidas e em ordem para cada ordem selecionada.', 'INVALID_CAPACITY_AVAILABILITY');
    }
    byOrder.set(id, { ...(earliestDate && { earliestDate }), ...(latestDate && { latestDate }) });
  }
  return byOrder;
}

function parseScenario({ orderIds, shifts, availability = [] }) {
  if (!Array.isArray(orderIds) || orderIds.length < 1 || orderIds.length > 100
      || orderIds.some(id => typeof id !== 'string' || !orderIdPattern.test(id))) {
    fail(400, 'Informe de 1 a 100 ordens de produção identificadas.', 'INVALID_CAPACITY_ORDERS');
  }
  const identifiers = orderIds.map(id => id.toLowerCase());
  const selected = new Set(identifiers);
  if (selected.size !== identifiers.length) {
    fail(400, 'A mesma ordem não pode ser informada mais de uma vez.', 'DUPLICATE_CAPACITY_ORDER');
  }
  if (!Array.isArray(shifts) || shifts.length < 1 || shifts.length > 366) {
    fail(400, 'Informe a capacidade diária para 1 a 366 datas.', 'INVALID_CAPACITY_SHIFTS');
  }
  const includeReservations = shifts.some(shift => shift?.reservedMinutes !== undefined);
  const dates = new Set();
  const days = shifts.map(shift => {
    const { date, minutes, reservedMinutes = 0 } = shift ?? {};
    if (!isBusinessDate(date) || dates.has(date) || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
      fail(400, 'Informe datas únicas e uma capacidade inteira de 0 a 1440 minutos por dia.', 'INVALID_CAPACITY_SHIFT');
    }
    if (!Number.isInteger(reservedMinutes) || reservedMinutes < 0 || reservedMinutes > minutes) {
      fail(400, 'Informe minutos já comprometidos entre zero e a capacidade total do dia.', 'INVALID_CAPACITY_RESERVED_MINUTES');
    }
    dates.add(date);
    return { date, capacityMinutes: minutes, plannedMinutes: 0, availableMinutes: minutes - reservedMinutes,
      ...(includeReservations ? { reservedMinutes } : {}) };
  }).sort((first, second) => first.date.localeCompare(second.date));
  return { identifiers, days, includeReservations, windows: parseAvailability(availability, selected) };
}

const ordersWithExecution = `
WITH scoped_orders AS (
  SELECT production.id, production.sku, production.status, production.routing_snapshot, requested.sequence
  FROM unnest($3::uuid[]) WITH ORDINALITY AS requested(id, sequence)
  JOIN erp_production_order production ON production.id = requested.id
    AND production.company_id = $1 AND production.branch_id = $2
), actual_by_step AS (
  SELECT event.order_id, event.step_sequence, sum(event.actual_minutes)::text AS minutes
  FROM erp_production_route_execution event JOIN scoped_orders ON scoped_orders.id = event.order_id
  GROUP BY event.order_id, event.step_sequence
), actual_by_order AS (
  SELECT order_id, jsonb_object_agg(step_sequence, minutes) AS actual
  FROM actual_by_step GROUP BY order_id
)
SELECT scoped_orders.id, scoped_orders.sku, scoped_orders.status, scoped_orders.routing_snapshot AS routing,
       coalesce(actual_by_order.actual, '{}') AS actual,
       ARRAY(SELECT event.step_sequence FROM erp_production_route_step_event event
         WHERE event.order_id = scoped_orders.id AND event.action = 'finish') AS finished
FROM scoped_orders LEFT JOIN actual_by_order ON actual_by_order.order_id = scoped_orders.id
ORDER BY scoped_orders.sequence
`;

function calculateDemand({ id, sku, status, routing, actual, finished }) {
  const base = { id, sku, status, routingRevision: routing?.revision ?? null, issue: null };
  if (!routing?.steps?.length) return {
    ...base, issue: 'NO_FROZEN_ROUTING', plannedMinutes: null, actualMinutes: '0', remainingMinutes: null,
  };
  let plannedMinutes = 0;
  let actualMinutes = 0n;
  let remainingMinutes = 0;
  const finishedSteps = new Set(finished);
  for (const step of routing.steps) {
    const planned = BigInt(step.durationMinutes);
    const logged = BigInt(actual[step.sequence] ?? '0');
    plannedMinutes += step.durationMinutes;
    actualMinutes += logged;
    if (!finishedSteps.has(step.sequence) && logged < planned) remainingMinutes += Number(planned - logged);
  }
  return { ...base, plannedMinutes, actualMinutes: actualMinutes.toString(), remainingMinutes };
}

export async function simulateManufacturingCapacity(db, actor, input = {}) {
  if (!['manufacturing_planner', 'manufacturing_manager'].includes(actor?.role)) {
    fail(403, 'Perfil sem acesso à simulação de capacidade.', 'CAPACITY_ACCESS_DENIED');
  }
  const { priority } = input ?? {};
  if (priority !== undefined && !priorities.has(priority)) {
    fail(400, 'Escolha a ordem informada, os prazos mais próximos ou o menor tempo restante.', 'INVALID_CAPACITY_PRIORITY');
  }
  const { identifiers, days, includeReservations, windows } = parseScenario(input ?? {});
  const { rows } = await db.query(ordersWithExecution, [actor.companyId, actor.branchId, identifiers]);
  if (rows.length !== identifiers.length) {
    fail(404, 'Uma ou mais ordens não foram encontradas nesta filial.', 'CAPACITY_ORDER_NOT_FOUND');
  }
  if (rows.some(order => !['DRAFT', 'RELEASED'].includes(order.status))) {
    fail(409, 'A simulação aceita apenas ordens em rascunho ou liberadas.', 'CAPACITY_ORDER_NOT_ACTIVE');
  }

  const demands = rows.map(row => ({ ...calculateDemand(row), ...windows.get(row.id) }));
  if (priority === 'EARLIEST_DEADLINE') {
    demands.sort(({ latestDate: left }, { latestDate: right }) => {
      if (left === right) return 0;
      if (!left) return 1;
      if (!right) return -1;
      return left.localeCompare(right);
    });
  }
  if (priority === 'SHORTEST_REMAINING') {
    demands.sort((first, second) =>
      (first.remainingMinutes ?? Number.MAX_SAFE_INTEGER) - (second.remainingMinutes ?? Number.MAX_SAFE_INTEGER));
  }
  const orders = demands.map(demand => {
    const { earliestDate, latestDate } = demand;
    if (demand.remainingMinutes === null) return { ...demand, scheduledMinutes: 0, unscheduledMinutes: null, allocations: [] };
    let unscheduledMinutes = demand.remainingMinutes;
    let scheduledMinutes = 0;
    const allocations = [];
    for (const day of days) {
      if (unscheduledMinutes === 0 || (latestDate && day.date > latestDate)) break;
      if (day.availableMinutes === 0 || (earliestDate && day.date < earliestDate)) continue;
      const minutes = Math.min(unscheduledMinutes, day.availableMinutes);
      allocations.push({ date: day.date, minutes });
      day.plannedMinutes += minutes;
      day.availableMinutes -= minutes;
      scheduledMinutes += minutes;
      unscheduledMinutes -= minutes;
    }
    return { ...demand, scheduledMinutes, unscheduledMinutes, allocations };
  });
  const total = {
    demandMinutes: orders.reduce((sum, order) => sum + (order.remainingMinutes ?? 0), 0),
    capacityMinutes: days.reduce((sum, day) => sum + day.capacityMinutes, 0),
    allocatedMinutes: orders.reduce((sum, order) => sum + order.scheduledMinutes, 0),
    unscheduledMinutes: orders.reduce((sum, order) => sum + (order.unscheduledMinutes ?? 0), 0),
    ordersWithoutRouting: orders.filter(order => order.issue === 'NO_FROZEN_ROUTING').length,
    ...(includeReservations ? { reservedMinutes: days.reduce((sum, day) => sum + day.reservedMinutes, 0) } : {}),
    ...(orders.some(order => order.latestDate) ? {
      ordersMissingDeadline: orders.filter(order => order.latestDate && order.unscheduledMinutes > 0).length,
    } : {}),
  };
  return { orders, shifts: days, total, ...(priority === undefined ? {} : { priority }) };
}
