import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { cancelProductionSlot, createProductionResource, exportProductionCalendar, exportProductionResources, exportProductionSchedule, listProductionCalendar, listProductionResources, listProductionSchedule,
  exportProductionWeeklyCalendar, listProductionWeeklyCalendar, scheduleProductionStep, setProductionCalendarDay, setProductionCalendarWeekday,
  simulateProductionSchedule, suggestProductionSlot } from './resource-schedule.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const planner = { companyId: 'co', branchId: 'main', id: 'planner', role: 'manufacturing_planner' };
const manager = { ...planner, id: 'manager', role: 'manufacturing_manager' };

test('agenda de produção valida perfis e intervalo antes de consultar o banco', async () => {
  const db = { query: () => assert.fail('consulta inesperada') };
  await assert.rejects(createProductionResource(db, planner, { code: 'LINHA', name: 'Linha' }), { statusCode: 403 });
  await assert.rejects(createProductionResource(db, manager, { code: 'AA/BB', name: 'Linha' }), { statusCode: 400 });
  await assert.rejects(listProductionSchedule(db, manager, { from: '2026-01-01', to: '2027-01-02' }), { statusCode: 400 });
  await assert.rejects(listProductionSchedule(db, manager, { from: '2026-01-01', to: '2026-01-01', summary: '0' }),
    { code: 'INVALID_PRODUCTION_SCHEDULE_SUMMARY' });
  await assert.rejects(listProductionResources(db, { ...planner, role: 'production_operator' }), { statusCode: 403 });
  await assert.rejects(exportProductionResources(db, { ...planner, role: 'production_operator' }), { statusCode: 403 });
  await assert.rejects(listProductionResources(db, planner, { q: ['LINHA'] }), { code: 'INVALID_PRODUCTION_RESOURCE_SEARCH' });
  await assert.rejects(exportProductionResources(db, planner, { q: 'A'.repeat(161) }), { code: 'INVALID_PRODUCTION_RESOURCE_SEARCH' });
  await assert.rejects(suggestProductionSlot(db, { ...planner, role: 'production_operator' }), { statusCode: 403 });
  await assert.rejects(simulateProductionSchedule(db, planner, { requests: [] }), { statusCode: 400 });
  await assert.rejects(setProductionCalendarDay(db, planner), { statusCode: 403 });
  await assert.rejects(setProductionCalendarDay(db, manager, {
    date: '2026-12-20', status: 'OPEN', opensAt: ['08:00'], closesAt: '09:00', reason: 'Janela inválida',
  }), { code: 'INVALID_PRODUCTION_CALENDAR_DAY' });
});

test('agenda preserva exclusividade, escopo, roteiro congelado e histórico', { skip: !url }, async t => {
  const schema = 'erp_resource_schedule_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: '-c search_path=' + schema });
  t.after(async () => {
    await db.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  });
  await admin.query('CREATE SCHEMA ' + schema);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../manufacturing/010-bills-of-materials.sql', '../production/011-production-orders.sql',
    '../manufacturing/050-manufacturing-routings.sql', './058-production-resource-schedule.sql', './070-production-resource-calendar.sql',
    './095-production-weekly-calendar.sql', '../production/134-route-step-lifecycle.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  const bill = randomUUID();
  await db.query(`INSERT INTO erp_company VALUES ('co', 'Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'),('co','other','Outra filial','BR-MG'),('co','lisbon','Filial Lisboa','PT-11');
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('co','AA','Peça','UN')`);
  await db.query(`INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by)
    VALUES ($1,'co','AA',1,'DRAFT','planner')`, [bill]);
  const route = { id: randomUUID(), revision: 1, steps: [
    { sequence: 1, description: 'Preparar', durationMinutes: 30 }, { sequence: 2, description: 'Montar', durationMinutes: 60 },
  ] };
  async function order(branch, routing = route) {
    const id = randomUUID();
    await db.query(`INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by, routing_snapshot)
      VALUES ($1,'co',$2,'AA',$3,1,8,'DRAFT','planner',$4)`, [id, branch, bill, routing]);
    return id;
  }
  const first = await order('main');
  const second = await order('main');
  const legacy = await order('main', null);
  const remote = await order('other');
  const lisbon = await order('lisbon');
  const resource = (actor, code) => transaction(db, client => createProductionResource(client, actor, { code, name: code }));
  const machine = await resource(manager, 'LINHA-01');
  const otherMachine = await resource(manager, 'LINHA-02');
  const lisbonMachine = await resource({ ...manager, branchId: 'lisbon' }, 'LINHA-01');
  const resourceRegistry = await listProductionResources(db, planner);
  assert.deepEqual(resourceRegistry.resources.map(row => row.id), [machine.id, otherMachine.id]);
  assert.deepEqual(await exportProductionResources(db, planner), { schemaVersion: 1, ...resourceRegistry });
  assert.deepEqual((await exportProductionResources(db, { ...planner, branchId: 'lisbon' })).resources.map(row => row.id), [lisbonMachine.id]);
  await db.query(`INSERT INTO erp_production_resource (id, company_id, branch_id, code, name, created_by)
    SELECT item.id, 'co', 'main', 'A-' || lpad(item.position::text, 3, '0'), 'Bancada % ' || item.position, 'manager'
    FROM unnest($1::uuid[]) WITH ORDINALITY AS item(id, position)`, [Array.from({ length: 101 }, () => randomUUID())]);
  const unfilteredResources = await listProductionResources(db, planner);
  assert.equal(unfilteredResources.truncated, true);
  assert.ok(!unfilteredResources.resources.some(row => row.id === machine.id));
  const resourcesByCode = await listProductionResources(db, planner, { q: ' linha-01 ' });
  assert.deepEqual(resourcesByCode.resources.map(row => row.id), [machine.id]);
  assert.equal(resourcesByCode.truncated, false);
  const resourcesByName = await listProductionResources(db, planner, { q: 'bancada %' });
  assert.equal(resourcesByName.resources.length, 100);
  assert.equal(resourcesByName.truncated, true);
  assert.deepEqual(await exportProductionResources(db, planner, { q: ' bancada % ' }),
    { schemaVersion: 1, filters: { q: 'bancada %' }, ...resourcesByName });
  assert.deepEqual(await listProductionResources(db, planner, { q: '_' }), { resources: [], truncated: false });
  assert.deepEqual((await listProductionResources(db, { ...planner, branchId: 'lisbon' }, { q: 'linha-01' })).resources.map(row => row.id), [lisbonMachine.id]);
  await assert.rejects(resource(manager, 'linha-01'), { code: 'PRODUCTION_RESOURCE_CODE_CONFLICT' });
  const defaults = { stepSequence: 1, resourceId: machine.id, startsOn: '2026-12-20', startsAt: '09:00', minutes: 30, reason: 'Sequência da ordem' };
  const book = (input, actor = planner) => transaction(db, client => scheduleProductionStep(client, actor, { ...defaults, ...input }));
  await assert.rejects(book({ orderId: remote }), { statusCode: 404 });
  await assert.rejects(book({ orderId: legacy }), { code: 'PRODUCTION_SCHEDULE_STEP_UNAVAILABLE' });
  await assert.rejects(book({ orderId: first, resourceId: lisbonMachine.id }), { statusCode: 404 });
  const concurrent = await Promise.allSettled([book({ orderId: first }), book({ orderId: second })]);
  const succeeded = concurrent.filter(result => result.status === 'fulfilled');
  assert.equal(succeeded.length, 1);
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'PRODUCTION_SLOT_CONFLICT');
  const stored = succeeded[0].value;
  const rejectedOrder = stored.orderId === first ? second : first;
  assert.equal(stored.startsAt, '2026-12-20T12:00:00.000Z');
  assert.equal(stored.endsAt, '2026-12-20T12:30:00.000Z');
  await assert.rejects(book({ orderId: stored.orderId, stepSequence: 2, resourceId: otherMachine.id }), { code: 'PRODUCTION_SLOT_CONFLICT' });
  await assert.rejects(book({ orderId: stored.orderId, startsAt: '09:30' }), { code: 'PRODUCTION_SLOT_CONFLICT' });
  const adjacent = await book({ orderId: rejectedOrder, startsAt: '09:30' });
  assert.equal(adjacent.startsAt, stored.endsAt);
  await assert.rejects(book({ orderId: lisbon, resourceId: lisbonMachine.id, startsOn: '2026-03-29', startsAt: '01:30' },
    { ...planner, branchId: 'lisbon' }), { code: 'PRODUCTION_SLOT_LOCAL_TIME_INVALID' });
  const cancel = (actor, id) => transaction(db, client => cancelProductionSlot(client, actor, id, { reason: 'Mudança de sequência' }));
  await assert.rejects(cancel({ ...planner, branchId: 'other' }, stored.id), { statusCode: 404 });
  const cancelled = await cancel(planner, stored.id);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.cancellationReason, 'Mudança de sequência');
  await assert.rejects(cancel(planner, stored.id), { statusCode: 409 });
  assert.notEqual((await book({ orderId: stored.orderId })).id, stored.id);
  await assert.rejects(db.query("UPDATE erp_production_slot SET reason = 'Alteração' WHERE id = $1", [stored.id]), { code: 'P0001' });
  const listing = await listProductionSchedule(db, manager, { from: '2026-12-20', to: '2026-12-20', resourceId: machine.id });
  assert.equal(listing.timeZone, 'America/Sao_Paulo');
  assert.equal(listing.slots.filter(slot => slot.status === 'CANCELLED').length, 1);
  assert.equal(listing.slots.filter(slot => slot.status === 'SCHEDULED').length, 2);
  const range = { from: '2026-12-20', to: '2026-12-20' };
  const exported = await exportProductionSchedule(db, manager, { ...range, resourceId: machine.id.toUpperCase() });
  assert.deepEqual(exported, { schemaVersion: 1, filters: { ...range, resourceId: machine.id }, ...listing });
  assert.equal(exported.slots.find(slot => slot.id === stored.id).cancellationReason, 'Mudança de sequência');
  const slotSelection = { ...range, resourceId: machine.id, orderId: stored.orderId.toUpperCase(), sku: ` ${stored.sku.toLowerCase()} `, status: 'CANCELLED' };
  const cancelledSlots = await listProductionSchedule(db, manager, slotSelection);
  assert.deepEqual(cancelledSlots.slots.map(slot => slot.id), [stored.id]);
  assert.deepEqual(await exportProductionSchedule(db, manager, slotSelection), {
    schemaVersion: 1, filters: { ...slotSelection, orderId: stored.orderId, sku: stored.sku }, ...cancelledSlots,
  });
  assert.deepEqual((await listProductionSchedule(db, manager, { ...slotSelection, sku: 'INEXISTENTE' })).slots, []);
  assert.deepEqual((await listProductionSchedule(db, { ...manager, branchId: 'other' }, slotSelection)).slots, []);
  await assert.rejects(listProductionSchedule(db, manager, { ...range, status: 'PENDING' }), { code: 'INVALID_PRODUCTION_SCHEDULE_FILTERS' });
  assert.deepEqual(await exportProductionSchedule(db, { ...manager, branchId: 'other' }, range), {
    schemaVersion: 1, filters: { ...range, resourceId: null }, slots: [], timeZone: 'America/Sao_Paulo', truncated: false,
  });
  const pagedSelection = { ...range, resourceId: machine.id, sku: stored.sku, limit: '1' };
  const firstPage = await listProductionSchedule(db, manager, pagedSelection);
  assert.equal(firstPage.nextCursor, firstPage.slots[0].id);
  const secondSelection = { ...pagedSelection, cursor: firstPage.nextCursor.toUpperCase() };
  const secondPage = await listProductionSchedule(db, manager, secondSelection);
  assert.equal(secondPage.slots[0].startsAt, firstPage.slots[0].startsAt);
  assert.deepEqual(await exportProductionSchedule(db, manager, secondSelection), {
    schemaVersion: 1, filters: { ...secondSelection, limit: 1, cursor: firstPage.nextCursor }, ...secondPage,
  });
  const aggregatedPage = await listProductionSchedule(db, manager, { ...pagedSelection, summary: '1' });
  const aggregatedNextSelection = { ...secondSelection, summary: '1' };
  const aggregatedNext = await listProductionSchedule(db, manager, aggregatedNextSelection);
  assert.deepEqual(aggregatedPage.summary, { scheduledCount: '2', cancelledCount: '1', reservedMinutes: '60',
    resources: [{ resourceId: machine.id, resourceCode: machine.code, resourceName: machine.name,
      scheduledCount: '2', cancelledCount: '1', reservedMinutes: '60' }] });
  assert.deepEqual(aggregatedNext.summary, aggregatedPage.summary);
  assert.deepEqual(await exportProductionSchedule(db, manager, aggregatedNextSelection), {
    schemaVersion: 1, filters: { ...aggregatedNextSelection, limit: 1, cursor: firstPage.nextCursor }, ...aggregatedNext,
  });
  assert.deepEqual((await listProductionSchedule(db, manager, { ...slotSelection, summary: '1' })).summary, {
    scheduledCount: '0', cancelledCount: '1', reservedMinutes: '0', resources: [{
      resourceId: machine.id, resourceCode: machine.code, resourceName: machine.name,
      scheduledCount: '0', cancelledCount: '1', reservedMinutes: '0',
    }],
  });
  const lastPage = await listProductionSchedule(db, manager, { ...pagedSelection, cursor: secondPage.nextCursor });
  assert.deepEqual([...firstPage.slots, ...secondPage.slots, ...lastPage.slots], listing.slots);
  assert.equal(lastPage.truncated, false);
  assert.equal(lastPage.nextCursor, undefined);
  await assert.rejects(listProductionSchedule(db, manager, { ...range, cursor: 'invalido' }),
    { code: 'INVALID_PRODUCTION_SCHEDULE_CURSOR' });
  await assert.rejects(listProductionSchedule(db, { ...manager, branchId: 'other' }, secondSelection),
    { code: 'INVALID_PRODUCTION_SCHEDULE_CURSOR' });
  await assert.rejects(listProductionSchedule(db, manager, { ...range, limit: 201 }),
    { code: 'INVALID_PRODUCTION_SCHEDULE_LIMIT' });
  await t.test('sugere primeiro intervalo local válido sem reservar e respeita conflitos', async () => {
    const request = { orderId: stored.orderId, stepSequence: 2, resourceIds: [otherMachine.id, machine.id],
      from: '2026-12-20', to: '2026-12-20', dayStartsAt: '09:00', dayEndsAt: '10:30', minutes: 30 };
    const preview = await suggestProductionSlot(db, manager, request);
    assert.deepEqual(preview, { timeZone: 'America/Sao_Paulo', orderId: stored.orderId, stepSequence: 2,
      suggestion: { resourceId: otherMachine.id, resourceCode: 'LINHA-02', resourceName: 'LINHA-02', startsOn: '2026-12-20',
        startsAt: '09:30', startsAtUtc: '2026-12-20T12:30:00.000Z', endsAtUtc: '2026-12-20T13:00:00.000Z', minutes: 30 } });
    assert.deepEqual(await suggestProductionSlot(db, planner, request), preview);
    const occupied = await suggestProductionSlot(db, planner, { ...request, resourceIds: [machine.id], dayEndsAt: '10:00' });
    assert.equal(occupied.suggestion, null);
    const dayTwo = await suggestProductionSlot(db, planner, { ...request, to: '2026-12-21', dayEndsAt: '09:30' });
    assert.equal(dayTwo.suggestion.startsOn, '2026-12-21');
    assert.equal(dayTwo.suggestion.resourceId, machine.id);
    await assert.rejects(suggestProductionSlot(db, planner, { ...request, stepSequence: 1 }), { code: 'PRODUCTION_SLOT_CONFLICT' });
    await assert.rejects(suggestProductionSlot(db, planner, { ...request, resourceIds: [lisbonMachine.id] }), { statusCode: 404 });
    const skippedHour = await suggestProductionSlot(db, { ...planner, branchId: 'lisbon' }, {
      ...request, orderId: lisbon, resourceIds: [lisbonMachine.id], from: '2026-03-29', to: '2026-03-29', dayStartsAt: '01:00', dayEndsAt: '03:00',
    });
    assert.equal(skippedHour.suggestion.startsAt, '02:00');
    assert.equal(skippedHour.suggestion.startsAtUtc, '2026-03-29T01:00:00.000Z');
    assert.equal((await listProductionSchedule(db, planner, { from: '2026-12-20', to: '2026-12-20' })).slots.length, 3);
    const { resourceId, startsOn, startsAt, minutes } = preview.suggestion;
    const accepted = await book({ orderId: stored.orderId, stepSequence: 2, resourceId, startsOn, startsAt, minutes });
    assert.equal(accepted.startsAt, preview.suggestion.startsAtUtc);
  });
  await t.test('aplica o calendário persistente à simulação e à agenda, preservando revisões e alocações', async () => {
    const date = '2026-12-22';
    const edit = (input, actor = manager) => transaction(db, client => setProductionCalendarDay(client, actor, {
      resourceId: machine.id, date, status: 'CLOSED', reason: 'Calendário operacional', ...input,
    }));
    await assert.rejects(edit({ resourceId: lisbonMachine.id }), { statusCode: 404 });
    const closed = await edit({});
    assert.equal(closed.revision, 1);
    const window = { resourceId: machine.id, from: date, to: date };
    assert.deepEqual((await listProductionCalendar(db, planner, window)).days, [closed]);
    await assert.rejects(listProductionCalendar(db, { ...planner, branchId: 'other' }, window), { statusCode: 404 });
    const candidate = await order('main');
    const booking = { orderId: candidate, startsOn: date, startsAt: '09:00' };
    const suggestion = { orderId: candidate, stepSequence: 1, resourceIds: [machine.id], from: date, to: date,
      dayStartsAt: '09:00', dayEndsAt: '12:00', minutes: 30 };
    assert.equal((await suggestProductionSlot(db, planner, suggestion)).suggestion, null);
    await assert.rejects(book(booking), { code: 'PRODUCTION_SLOT_OUTSIDE_CALENDAR' });
    const opened = await edit({ status: 'OPEN', opensAt: '10:00', closesAt: '24:00' });
    assert.equal(opened.revision, 2);
    assert.equal(opened.closesAt, '24:00');
    const batch = await simulateProductionSchedule(db, planner, {
      resourceIds: suggestion.resourceIds, from: date, to: date, dayStartsAt: '09:00', dayEndsAt: '12:00',
      requests: [{ orderId: candidate, stepSequence: 1, minutes: 30 }, { orderId: candidate, stepSequence: 2, minutes: 30 }],
    });
    assert.deepEqual(batch.results.map(item => item.suggestion.startsAt), ['10:00', '10:30']);
    await assert.rejects(book({ ...booking, startsAt: '09:59' }), { code: 'PRODUCTION_SLOT_OUTSIDE_CALENDAR' });
    await book({ ...booking, startsAt: '10:00' });
    await assert.rejects(edit({}), { code: 'PRODUCTION_CALENDAR_SLOT_CONFLICT' });
    const crossing = await order('main');
    await assert.rejects(book({ orderId: crossing, startsOn: '2026-12-21', startsAt: '23:45' }), { code: 'PRODUCTION_SLOT_OUTSIDE_CALENDAR' });
    await assert.rejects(edit({ resourceId: lisbonMachine.id, date: '2026-03-29', status: 'OPEN', opensAt: '01:30', closesAt: '04:00' },
      { ...manager, branchId: 'lisbon' }), { code: 'PRODUCTION_SLOT_LOCAL_TIME_INVALID' });
    const raceDate = '2026-12-23';
    const outcomes = await Promise.allSettled([edit({ date: raceDate }), book({ orderId: crossing, startsOn: raceDate })]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    await assert.rejects(db.query('DELETE FROM erp_production_resource_calendar WHERE resource_id = $1', [machine.id]), { code: 'P0001' });
    const calendar = await listProductionCalendar(db, planner, window);
    assert.deepEqual(calendar.days, [opened]);
    assert.deepEqual(await exportProductionCalendar(db, planner, { ...window, resourceId: machine.id.toUpperCase() }), {
      schemaVersion: 1, filters: window, ...calendar,
    });
    await assert.rejects(exportProductionCalendar(db, { ...planner, branchId: 'other' }, window), { statusCode: 404 });
    await assert.rejects(exportProductionCalendar(db, { ...planner, role: 'requester' }, window), { statusCode: 403 });
    await assert.rejects(exportProductionCalendar(db, planner, { ...window, to: '2026-12-21' }), { statusCode: 400 });
  });
  await t.test('simula etapas em sequência de prioridade com bloqueios virtuais de recurso e ordem', async () => {
    const batchFirst = await order('main');
    const batchSecond = await order('main');
    const input = { resourceIds: [otherMachine.id, machine.id], from: '2026-12-21', to: '2026-12-21',
      dayStartsAt: '09:00', dayEndsAt: '09:30', requests: [
        { orderId: batchFirst, stepSequence: 1, minutes: 30 }, { orderId: batchSecond, stepSequence: 1, minutes: 30 },
        { orderId: batchFirst, stepSequence: 2, minutes: 30 },
      ] };
    const batch = await transaction(db, client => simulateProductionSchedule(client, planner, input), { consistentSnapshot: true });
    assert.equal(batch.timeZone, 'America/Sao_Paulo');
    assert.equal(batch.scheduledCount, 2);
    assert.equal(batch.unscheduledCount, 1);
    assert.deepEqual(batch.results.map(item => [item.orderId, item.suggestion?.resourceId, item.suggestion?.startsAt]), [
      [batchFirst, machine.id, '09:00'], [batchSecond, otherMachine.id, '09:00'], [batchFirst, undefined, undefined],
    ]);
    const sameOrder = await simulateProductionSchedule(db, planner, { ...input, dayEndsAt: '10:00', requests: [input.requests[0], input.requests[2]] });
    assert.deepEqual(sameOrder.results.map(item => item.suggestion.startsAt), ['09:00', '09:30']);
    await assert.rejects(simulateProductionSchedule(db, planner, { ...input, requests: [input.requests[0], input.requests[0]] }), {
      code: 'INVALID_PRODUCTION_SIMULATION',
    });
    await assert.rejects(simulateProductionSchedule(db, planner, { ...input, requests: [{ ...input.requests[0], orderId: remote }] }), {
      statusCode: 404,
    });
    await assert.rejects(simulateProductionSchedule(db, planner, { ...input, requests: [{ ...input.requests[0], orderId: stored.orderId }] }), {
      code: 'PRODUCTION_SLOT_CONFLICT',
    });
    assert.equal((await listProductionSchedule(db, planner, { from: input.from, to: input.to })).slots.length, 0);
  });
  await t.test('seleciona o padrão semanal vigente e permite sobreposição explícita por data', async () => {
    const edit = (input, actor = manager) => transaction(db, client => setProductionCalendarWeekday(client, actor, {
      resourceId: machine.id, effectiveFrom: '2026-12-28', weekday: 1, status: 'OPEN',
      opensAt: '10:00', closesAt: '12:00', reason: 'Turno de segunda-feira', ...input,
    }));
    await assert.rejects(edit({}, planner), { statusCode: 403 });
    await assert.rejects(edit({ weekday: 0 }), { code: 'INVALID_PRODUCTION_WEEKLY_CALENDAR' });
    await assert.rejects(edit({ resourceId: lisbonMachine.id }), { statusCode: 404 });
    assert.equal((await edit({})).revision, 1);
    const candidate = await order('main');
    const suggestion = (from, to = from) => suggestProductionSlot(db, planner, {
      orderId: candidate, stepSequence: 1, resourceIds: [machine.id], from, to, dayStartsAt: '09:00', dayEndsAt: '13:00', minutes: 30,
    });
    assert.equal((await suggestion('2026-12-21')).suggestion.startsAt, '09:00');
    assert.equal((await suggestion('2026-12-28')).suggestion.startsAt, '10:00');
    assert.equal((await edit({ opensAt: '11:00' })).revision, 2);
    assert.equal((await suggestion('2026-12-28')).suggestion.startsAt, '11:00');
    await assert.rejects(book({ orderId: candidate, startsOn: '2026-12-28', startsAt: '10:59' }), { code: 'PRODUCTION_SLOT_OUTSIDE_CALENDAR' });
    await assert.rejects(book({ orderId: candidate, startsOn: '2026-12-27', startsAt: '23:45' }), { code: 'PRODUCTION_SLOT_OUTSIDE_CALENDAR' });
    await book({ orderId: candidate, stepSequence: 2, startsOn: '2026-12-28', startsAt: '11:00' });
    await assert.rejects(edit({ status: 'CLOSED', opensAt: undefined, closesAt: undefined }), { code: 'PRODUCTION_CALENDAR_SLOT_CONFLICT' });
    await edit({ effectiveFrom: '2027-01-04', status: 'CLOSED', opensAt: undefined, closesAt: undefined });
    assert.equal((await suggestion('2027-01-04')).suggestion, null);
    await transaction(db, client => setProductionCalendarDay(client, manager, {
      resourceId: machine.id, date: '2027-01-04', status: 'OPEN', opensAt: '09:00', closesAt: '10:00', reason: 'Exceção de calendário',
    }));
    assert.equal((await suggestion('2027-01-04')).suggestion.startsAt, '09:00');
    assert.equal((await suggestion('2027-01-11')).suggestion, null);
    const weeklyBatch = await simulateProductionSchedule(db, planner, {
      resourceIds: [machine.id], from: '2027-01-11', to: '2027-01-12', dayStartsAt: '09:00', dayEndsAt: '10:00',
      requests: [{ orderId: candidate, stepSequence: 1, minutes: 30 }],
    });
    assert.equal(weeklyBatch.results[0].suggestion.startsOn, '2027-01-12');
    await book({ orderId: candidate, startsOn: '2027-01-04' });
    await edit({ effectiveFrom: '2027-01-04', status: 'CLOSED', opensAt: undefined, closesAt: undefined });
    const weekly = await listProductionWeeklyCalendar(db, planner, { resourceId: machine.id });
    assert.deepEqual(weekly.rules.map(row => [row.effectiveFrom, row.revision]), [
      ['2027-01-04', 2], ['2027-01-04', 1], ['2026-12-28', 2], ['2026-12-28', 1],
    ]);
    assert.deepEqual(await exportProductionWeeklyCalendar(db, planner, { resourceId: machine.id.toUpperCase() }),
      { schemaVersion: 1, filters: { resourceId: machine.id }, ...weekly });
    const weeklySelection = { resourceId: machine.id, weekday: '1', limit: '1' };
    const firstWeekly = await listProductionWeeklyCalendar(db, planner, weeklySelection);
    assert.equal(firstWeekly.total, '4');
    assert.deepEqual(firstWeekly.rules, weekly.rules.slice(0, 1));
    const nextSelection = { ...weeklySelection, cursor: firstWeekly.nextCursor };
    const nextWeekly = await listProductionWeeklyCalendar(db, planner, nextSelection);
    assert.equal(nextWeekly.total, firstWeekly.total);
    assert.deepEqual(nextWeekly.rules, weekly.rules.slice(1, 2));
    assert.deepEqual(await exportProductionWeeklyCalendar(db, planner, nextSelection), {
      schemaVersion: 1, filters: { ...nextSelection, weekday: 1, limit: 1 }, ...nextWeekly,
    });
    assert.deepEqual((await listProductionWeeklyCalendar(db, planner, { ...weeklySelection, weekday: '2' })).rules, []);
    await assert.rejects(listProductionWeeklyCalendar(db, planner, { ...nextSelection, weekday: '2' }),
      { code: 'INVALID_PRODUCTION_WEEKLY_CALENDAR_CURSOR' });
    await assert.rejects(listProductionWeeklyCalendar(db, planner, { ...weeklySelection, cursor: '2027-02-30/1/1' }),
      { code: 'INVALID_PRODUCTION_WEEKLY_CALENDAR_CURSOR' });
    await assert.rejects(exportProductionWeeklyCalendar(db, { ...planner, branchId: 'other' }, { resourceId: machine.id }), { statusCode: 404 });
    await assert.rejects(exportProductionWeeklyCalendar(db, { ...planner, role: 'warehouse' }, { resourceId: machine.id }), { statusCode: 403 });
    await assert.rejects(listProductionWeeklyCalendar(db, { ...planner, branchId: 'other' }, { resourceId: machine.id }), { statusCode: 404 });
    await assert.rejects(db.query('DELETE FROM erp_production_resource_weekly_calendar WHERE resource_id = $1', [machine.id]), { code: 'P0001' });
    await edit({ resourceId: lisbonMachine.id, effectiveFrom: '2026-03-01', weekday: 7, opensAt: '01:30', closesAt: '04:00' },
      { ...manager, branchId: 'lisbon' });
    const lisbonPlanner = { ...planner, branchId: 'lisbon' };
    await assert.rejects(book({ resourceId: lisbonMachine.id, orderId: lisbon, startsOn: '2026-03-29', startsAt: '03:00' },
      lisbonPlanner), { code: 'PRODUCTION_SLOT_OUTSIDE_CALENDAR' });
    assert.equal((await suggestProductionSlot(db, lisbonPlanner, {
      orderId: lisbon, stepSequence: 1, resourceIds: [lisbonMachine.id], from: '2026-03-29', to: '2026-03-29',
      dayStartsAt: '02:00', dayEndsAt: '04:00', minutes: 30,
    })).suggestion, null);
  });
  const overnight = await book({ orderId: await order('main'), resourceId: otherMachine.id, startsOn: '2027-01-15', startsAt: '23:50' });
  const nextDay = await listProductionSchedule(db, planner, { from: '2027-01-16', to: '2027-01-16', summary: '1' });
  assert.deepEqual(nextDay.slots.map(slot => slot.id), [overnight.id]);
  assert.equal(nextDay.summary.reservedMinutes, '20');
  const remoteSummary = await listProductionSchedule(db, { ...planner, branchId: 'other' }, { ...range, summary: '1' });
  assert.deepEqual(remoteSummary.summary, { scheduledCount: '0', cancelledCount: '0', reservedMinutes: '0', resources: [] });
  await t.test('reconstitui reservas e cancelamentos no limite do dia UTC', async () => {
    const [prior, later] = [randomUUID(), randomUUID()];
    await db.query(`INSERT INTO erp_production_slot (id, company_id, branch_id, resource_id, order_id, step_sequence, step_description,
      sku, starts_at, ends_at, minutes, time_zone, status, reason, created_by, created_at, cancelled_by, cancelled_at, cancellation_reason)
      SELECT dated.id, 'co', 'main', $3, $4, CASE WHEN dated.id = $1 THEN 1 ELSE 2 END,
        CASE WHEN dated.id = $1 THEN 'Montagem' ELSE 'Inspeção 100%' END, 'AA', '2000-01-03T12:00:00Z', '2000-01-03T12:30:00Z', 30,
        'America/Sao_Paulo', 'CANCELLED', 'Reserva de teste', 'planner', dated.created_at, 'planner', dated.cancelled_at, 'Replanejar'
      FROM (VALUES ($1::uuid, '2000-01-01T23:59:59.999999Z'::timestamptz, '2000-01-02T00:00:00Z'::timestamptz),
        ($2::uuid, '2000-01-02T00:00:00Z'::timestamptz, '2000-01-03T00:00:00Z'::timestamptz)) dated(id, created_at, cancelled_at)`,
    [prior, later, otherMachine.id, first]);
    const historicalSelection = { from: '2000-01-03', to: '2000-01-03', asOf: '2000-01-01', summary: '1', status: 'SCHEDULED' };
    const historical = await listProductionSchedule(db, manager, historicalSelection);
    assert.deepEqual(historical.slots.map(row => [row.id, row.status, row.cancelledAt, row.cancelledBy, row.cancellationReason]),
      [[prior, 'SCHEDULED', null, null, null]]);
    assert.equal(historical.summary.reservedMinutes, '30');
    assert.deepEqual(await exportProductionSchedule(db, manager, historicalSelection), {
      schemaVersion: 1, filters: { ...historicalSelection, resourceId: null }, ...historical,
    });
    const nextDay = await listProductionSchedule(db, manager, { ...historicalSelection, asOf: '2000-01-02', status: 'CANCELLED' });
    assert.deepEqual(nextDay.slots.map(row => [row.id, row.status, row.cancellationReason]), [[prior, 'CANCELLED', 'Replanejar']]);
    assert.equal(nextDay.summary.reservedMinutes, '0');
    const localCancellation = { from: '2000-01-03', to: '2000-01-03', cancelledFrom: '2000-01-01', cancelledTo: '2000-01-01',
      summary: '1', limit: '1' };
    const cancellations = await listProductionSchedule(db, manager, localCancellation);
    assert.deepEqual(cancellations.slots.map(row => row.id), [prior]);
    assert.equal(cancellations.summary.cancelledCount, '1');
    assert.equal(cancellations.summary.reservedMinutes, '0');
    assert.deepEqual(await exportProductionSchedule(db, manager, localCancellation), {
      schemaVersion: 1, filters: { ...localCancellation, resourceId: null, limit: 1 }, ...cancellations,
    });
    assert.deepEqual((await listProductionSchedule(db, manager, { ...localCancellation, asOf: '2000-01-01' })).slots, []);
    assert.deepEqual((await listProductionSchedule(db, manager, { ...localCancellation, cancelledTo: undefined,
      cancelledFrom: '2000-01-02' })).slots.map(row => row.id), [later]);
    await assert.rejects(listProductionSchedule(db, manager, { ...localCancellation, cursor: later }),
      { code: 'INVALID_PRODUCTION_SCHEDULE_CURSOR' });
    await assert.rejects(listProductionSchedule(null, manager, { ...localCancellation, cancelledFrom: '2000-01-02' }),
      { code: 'INVALID_PRODUCTION_SCHEDULE_CANCELLATION_RANGE' });
    await assert.rejects(listProductionSchedule(db, manager, { ...historicalSelection, cursor: later }),
      { code: 'INVALID_PRODUCTION_SCHEDULE_CURSOR' });
    await assert.rejects(listProductionSchedule(null, manager, { ...historicalSelection, asOf: '2000-02-30' }),
      { code: 'INVALID_PRODUCTION_SCHEDULE_CUTOFF' });
    const stepSelection = { from: '2000-01-03', to: '2000-01-03', asOf: '2000-01-02', summary: '1', limit: '1',
      stepSequence: '2', stepDescription: ' INSPEÇÃO 100% ' };
    const stepPage = await listProductionSchedule(db, manager, stepSelection);
    assert.deepEqual(stepPage.slots.map(row => [row.id, row.stepSequence, row.stepDescription, row.status]),
      [[later, 2, 'Inspeção 100%', 'SCHEDULED']]);
    assert.equal(stepPage.summary.scheduledCount, '1');
    assert.equal(stepPage.summary.reservedMinutes, '30');
    assert.equal(stepPage.truncated, false);
    assert.deepEqual(await exportProductionSchedule(db, manager, stepSelection), {
      schemaVersion: 1, filters: { ...stepSelection, resourceId: null, limit: 1, stepSequence: 2, stepDescription: 'INSPEÇÃO 100%' }, ...stepPage,
    });
    assert.deepEqual((await listProductionSchedule(db, manager, { ...stepSelection, stepSequence: 1 })).slots, []);
    assert.deepEqual((await listProductionSchedule(db, manager, { ...stepSelection, stepSequence: undefined, stepDescription: '%' }))
      .slots.map(row => row.id), [later]);
    assert.deepEqual((await listProductionSchedule(db, { ...manager, branchId: 'other' }, stepSelection)).slots, []);
    await assert.rejects(listProductionSchedule(db, manager, { ...stepSelection, cursor: prior }),
      { code: 'INVALID_PRODUCTION_SCHEDULE_CURSOR' });
    await assert.rejects(listProductionSchedule(null, manager, { ...stepSelection, stepSequence: '2\n' }),
      { code: 'INVALID_PRODUCTION_SCHEDULE_STEP' });
    await assert.rejects(listProductionSchedule(null, manager, { ...stepSelection, stepDescription: '\0' }),
      { code: 'INVALID_PRODUCTION_SCHEDULE_TEXT' });
  });
  await t.test('recusa novas reservas e simulações para etapa concluída em ordem ainda liberada', async () => {
    const orderId = await order('main');
    await db.query(`UPDATE erp_production_order SET status = 'RELEASED', released_by = 'manager', released_at = now(),
      release_reason = 'Liberação para teste' WHERE id = $1`, [orderId]);
    await db.query(`INSERT INTO erp_production_route_step_event (order_id, step_sequence, action, actor_id, reason)
      VALUES ($1,1,'start','operator','Início'),($1,1,'finish','operator','Conclusão')`, [orderId]);
    const slot = { orderId, stepSequence: 1, minutes: 30 };
    const window = { resourceIds: [otherMachine.id], from: '2027-01-20', to: '2027-01-20', dayStartsAt: '09:00', dayEndsAt: '10:00' };
    const finished = { statusCode: 409, code: 'PRODUCTION_SCHEDULE_STEP_FINISHED' };
    await assert.rejects(book({ ...slot, resourceId: otherMachine.id, startsOn: window.from, startsAt: window.dayStartsAt }), finished);
    await assert.rejects(suggestProductionSlot(db, planner, { ...window, ...slot }), finished);
    await assert.rejects(simulateProductionSchedule(db, planner, { ...window, requests: [slot] }), finished);
    assert.ok((await suggestProductionSlot(db, planner, { ...window, ...slot, stepSequence: 2 })).suggestion);
  });
  assert.equal((await db.query('SELECT count(*)::int AS count FROM erp_stock_movement')).rows[0].count, 0);
});
