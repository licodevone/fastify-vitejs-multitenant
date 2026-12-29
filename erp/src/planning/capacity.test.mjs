import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { simulateManufacturingCapacity } from './capacity.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const planner = { companyId: 'co', branchId: 'main', id: 'planner', role: 'manufacturing_planner' };
const scenario = { orderIds: [randomUUID()], shifts: [{ date: '2026-12-21', minutes: 20 }] };

test('simulação de capacidade valida autorização, ordens e datas antes de consultar o banco', async () => {
  const db = { query: () => assert.fail('consulta inesperada') };
  await assert.rejects(simulateManufacturingCapacity(db, { ...planner, role: 'warehouse' }, scenario), { statusCode: 403 });
  for (const priority of ['deadline', null]) {
    await assert.rejects(simulateManufacturingCapacity(db, planner, { ...scenario, priority }), { code: 'INVALID_CAPACITY_PRIORITY' });
  }
  await assert.rejects(simulateManufacturingCapacity(db, planner, { ...scenario, orderIds: [
    scenario.orderIds[0], scenario.orderIds[0].toUpperCase(),
  ] }), { code: 'DUPLICATE_CAPACITY_ORDER' });
  await assert.rejects(simulateManufacturingCapacity(db, planner, { ...scenario, shifts: [...scenario.shifts, ...scenario.shifts] }),
    { code: 'INVALID_CAPACITY_SHIFT' });
  await assert.rejects(simulateManufacturingCapacity(db, planner, { ...scenario, shifts: [{ date: '2026-02-30', minutes: 100 }] }),
    { code: 'INVALID_CAPACITY_SHIFT' });
  for (const reservedMinutes of [21, -1, 0.5, null, '2']) {
    await assert.rejects(simulateManufacturingCapacity(db, planner, { ...scenario,
      shifts: [{ ...scenario.shifts[0], reservedMinutes }] }), { code: 'INVALID_CAPACITY_RESERVED_MINUTES' });
  }
  const restriction = { orderId: scenario.orderIds[0], earliestDate: '2026-12-22' };
  for (const availability of [null, [restriction, restriction], [{ ...restriction, earliestDate: '2026-02-30' }],
    [{ ...restriction, orderId: randomUUID() }], [null], [{ orderId: scenario.orderIds[0], latestDate: '2026-02-30' }],
    [{ ...restriction, latestDate: '2026-12-21' }], [{ ...restriction, latestDate: null }]]) {
    await assert.rejects(simulateManufacturingCapacity(db, planner, { ...scenario, availability }),
      { code: 'INVALID_CAPACITY_AVAILABILITY' });
  }
});

test('capacidade da filial distribui saldo de tempo por prioridade sem mover estoque ou reprogramar', { skip: !url }, async t => {
  const schema = `erp_capacity_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../manufacturing/010-bills-of-materials.sql', '../production/011-production-orders.sql',
    '../manufacturing/050-manufacturing-routings.sql', '../production/052-route-execution.sql', '../production/134-route-step-lifecycle.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }

  const billId = randomUUID();
  await db.query(`INSERT INTO erp_company VALUES ('co', 'Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'),('co','other','Outra filial','BR-MG');
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('co','AA','Peça','UN')`);
  await db.query(`INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by)
    VALUES ($1,'co','AA',1,'DRAFT','planner')`, [billId]);

  async function order(branch, status, routing) {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by,
      released_by, released_at, release_reason, cancelled_by, cancelled_at, cancellation_reason, routing_snapshot)
      VALUES ($1,'co',$2,'AA',$3,1,8,$4,'planner',
        CASE WHEN $4='RELEASED' THEN 'manager' END, CASE WHEN $4='RELEASED' THEN now() END, CASE WHEN $4='RELEASED' THEN 'Teste' END,
        CASE WHEN $4='CANCELLED' THEN 'manager' END, CASE WHEN $4='CANCELLED' THEN now() END, CASE WHEN $4='CANCELLED' THEN 'Teste' END,$5)`,
      [id, branch, billId, status, routing]);
    return id;
  }
  const routing = { id: randomUUID(), revision: 7, steps: [
    { sequence: 1, description: 'Montagem', durationMinutes: 30 },
    { sequence: 2, description: 'Controle', durationMinutes: 20 },
  ] };
  const released = await order('main', 'RELEASED', routing);
  const draft = await order('main', 'DRAFT', routing);
  const legacy = await order('main', 'DRAFT', null);
  const external = await order('other', 'DRAFT', routing);
  const cancelled = await order('main', 'CANCELLED', routing);
  await db.query(`INSERT INTO erp_production_route_execution (order_id, step_sequence, actual_minutes, reference, reason, recorded_by)
    VALUES ($1,1,35,'PILOTO-1','Conferência','operator'),($1,2,10,'PILOTO-2','Conferência','operator')`, [released]);
  const request = { orderIds: [released, legacy, draft], shifts: [
    { date: '2026-12-22', minutes: 15 }, { date: '2026-12-21', minutes: 20 },
  ] };
  const report = await simulateManufacturingCapacity(db, planner, request);
  assert.deepEqual(report.orders.map(row => [row.id, row.plannedMinutes, row.actualMinutes, row.remainingMinutes, row.unscheduledMinutes]), [
    [released, 50, '45', 10, 0], [legacy, null, '0', null, null], [draft, 50, '0', 50, 25],
  ]);
  assert.equal(report.orders[1].issue, 'NO_FROZEN_ROUTING');
  assert.deepEqual(report.orders[2].allocations, [{ date: '2026-12-21', minutes: 10 }, { date: '2026-12-22', minutes: 15 }]);
  assert.deepEqual(report.shifts, [
    { date: '2026-12-21', capacityMinutes: 20, plannedMinutes: 20, availableMinutes: 0 },
    { date: '2026-12-22', capacityMinutes: 15, plannedMinutes: 15, availableMinutes: 0 },
  ]);
  assert.deepEqual(report.total, { demandMinutes: 60, capacityMinutes: 35, allocatedMinutes: 35, unscheduledMinutes: 25, ordersWithoutRouting: 1 });
  assert.deepEqual(await simulateManufacturingCapacity(db, planner, request), report);
  const equalDemand = await order('main', 'DRAFT', routing);
  const shortestDemand = await simulateManufacturingCapacity(db, planner, {
    ...request, orderIds: [legacy, equalDemand, draft, released], priority: 'SHORTEST_REMAINING',
  });
  assert.equal(shortestDemand.priority, 'SHORTEST_REMAINING');
  assert.deepEqual(shortestDemand.orders.map(row => [row.id, row.remainingMinutes, row.scheduledMinutes]), [
    [released, 10, 10], [equalDemand, 50, 25], [draft, 50, 0], [legacy, null, 0],
  ]);
  assert.deepEqual(shortestDemand.shifts, report.shifts);
  const withReservation = await simulateManufacturingCapacity(db, planner, { ...request,
    shifts: [request.shifts[0], { ...request.shifts[1], reservedMinutes: 20 }] });
  assert.deepEqual(withReservation.shifts, [
    { date: '2026-12-21', capacityMinutes: 20, reservedMinutes: 20, plannedMinutes: 0, availableMinutes: 0 },
    { date: '2026-12-22', capacityMinutes: 15, reservedMinutes: 0, plannedMinutes: 15, availableMinutes: 0 },
  ]);
  assert.deepEqual(withReservation.orders[0].allocations, [{ date: '2026-12-22', minutes: 10 }]);
  assert.deepEqual(withReservation.orders[2].allocations, [{ date: '2026-12-22', minutes: 5 }]);
  assert.deepEqual(withReservation.total, { ...report.total, reservedMinutes: 20, allocatedMinutes: 15, unscheduledMinutes: 45 });
  const delayed = await simulateManufacturingCapacity(db, planner, { ...request,
    availability: [{ orderId: released.toUpperCase(), earliestDate: '2026-12-22' }] });
  assert.equal(delayed.orders[0].earliestDate, '2026-12-22');
  assert.deepEqual(delayed.orders[0].allocations, [{ date: '2026-12-22', minutes: 10 }]);
  assert.deepEqual(delayed.orders[2].allocations, [{ date: '2026-12-21', minutes: 20 }, { date: '2026-12-22', minutes: 5 }]);
  const beyond = await simulateManufacturingCapacity(db, planner, { ...request,
    availability: [{ orderId: released, earliestDate: '2026-12-23' }] });
  assert.equal(beyond.orders[0].unscheduledMinutes, 10);
  assert.deepEqual(beyond.orders[0].allocations, []);
  assert.equal(beyond.orders[2].scheduledMinutes, 35);
  const bounded = await simulateManufacturingCapacity(db, planner, { ...request, orderIds: [draft, released, legacy],
    availability: [{ orderId: draft, earliestDate: '2026-12-21', latestDate: '2026-12-21' },
      { orderId: legacy, latestDate: '2026-12-21' }] });
  assert.equal(bounded.orders[0].latestDate, '2026-12-21');
  assert.deepEqual(bounded.orders[0].allocations, [{ date: '2026-12-21', minutes: 20 }]);
  assert.equal(bounded.orders[0].unscheduledMinutes, 30);
  assert.deepEqual(bounded.orders[1].allocations, [{ date: '2026-12-22', minutes: 10 }]);
  assert.equal(bounded.total.ordersMissingDeadline, 1);
  const withDeadlines = { ...request, availability: [
    { orderId: draft, latestDate: '2026-12-21' }, { orderId: released, latestDate: '2026-12-22' },
  ] };
  const requestPriority = await simulateManufacturingCapacity(db, planner, { ...withDeadlines, priority: 'REQUEST_ORDER' });
  assert.deepEqual(requestPriority, { ...await simulateManufacturingCapacity(db, planner, withDeadlines), priority: 'REQUEST_ORDER' });
  assert.deepEqual(requestPriority.orders.map(row => row.id), [released, legacy, draft]);
  assert.equal(requestPriority.orders[2].scheduledMinutes, 10);
  const deadlinePriority = await simulateManufacturingCapacity(db, planner, { ...withDeadlines, priority: 'EARLIEST_DEADLINE' });
  assert.equal(deadlinePriority.priority, 'EARLIEST_DEADLINE');
  assert.deepEqual(deadlinePriority.orders.map(row => [row.id, row.allocations]), [
    [draft, [{ date: '2026-12-21', minutes: 20 }]],
    [released, [{ date: '2026-12-22', minutes: 10 }]],
    [legacy, []],
  ]);
  const tied = await simulateManufacturingCapacity(db, planner, { ...withDeadlines, priority: 'EARLIEST_DEADLINE',
    availability: [...withDeadlines.availability, { orderId: legacy, latestDate: '2026-12-21' }] });
  assert.deepEqual(tied.orders.map(row => row.id), [legacy, draft, released]);
  const deadlineBeforeHorizon = await simulateManufacturingCapacity(db, planner, { ...request,
    availability: [{ orderId: released, latestDate: '2026-12-20' }] });
  assert.deepEqual(deadlineBeforeHorizon.orders[0].allocations, []);
  assert.equal(deadlineBeforeHorizon.orders[2].scheduledMinutes, 35);
  await db.query(`INSERT INTO erp_production_route_step_event (order_id, step_sequence, action, actor_id, reason)
    VALUES ($1, 1, 'start', 'operator', 'Início'), ($1, 1, 'finish', 'operator', 'Conclusão'),
           ($1, 2, 'start', 'operator', 'Início'), ($1, 2, 'finish', 'operator', 'Conclusão antecipada')`, [released]);
  const afterCompletion = await simulateManufacturingCapacity(db, planner, request);
  assert.deepEqual(afterCompletion.orders[0], { ...report.orders[0], remainingMinutes: 0, scheduledMinutes: 0, allocations: [] });
  assert.equal(afterCompletion.orders[2].scheduledMinutes, 35);
  assert.equal(afterCompletion.total.demandMinutes, 50);
  assert.equal(afterCompletion.total.unscheduledMinutes, 15);
  const shortestAfterCompletion = await simulateManufacturingCapacity(db, planner, {
    ...request, orderIds: [draft, legacy, released], priority: 'SHORTEST_REMAINING',
  });
  assert.deepEqual(shortestAfterCompletion.orders.map(row => [row.id, row.remainingMinutes, row.scheduledMinutes]), [
    [released, 0, 0], [draft, 50, 35], [legacy, null, 0],
  ]);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM erp_stock_movement')).rows[0].count, 0);
  await assert.rejects(simulateManufacturingCapacity(db, planner, { ...request, orderIds: [draft, external] }), { statusCode: 404 });
  await assert.rejects(simulateManufacturingCapacity(db, planner, { ...request, orderIds: [cancelled] }), { statusCode: 409 });
});
