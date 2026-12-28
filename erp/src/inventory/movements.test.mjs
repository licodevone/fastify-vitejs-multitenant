import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { exportStockMovements, listStockMovements } from './movements.mjs';

const actor = { companyId: 'erp-test', branchId: 'warehouse', role: 'warehouse' };
const filter = { sku: 'ABC-01', from: '2026-12-20', to: '2026-12-20' };
const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('auditoria de estoque valida papel, datas, SKU e cursor antes da consulta', async () => {
  const db = { query: () => assert.fail('consulta ao banco antes da validação') };
  await assert.rejects(listStockMovements(db, { ...actor, role: 'sales' }, filter), { code: 'STOCK_HISTORY_ACCESS_DENIED' });
  await assert.rejects(exportStockMovements(db, { ...actor, role: 'sales' }, filter), { code: 'STOCK_HISTORY_ACCESS_DENIED' });
  for (const invalid of [{ sku: 'SKU inválido' }, { from: '2026-02-30' }, { to: '2026-12-19' }, { limit: '101' }]) {
    await assert.rejects(listStockMovements(db, actor, { ...filter, ...invalid }), { code: 'INVALID_STOCK_HISTORY_FILTERS' });
  }
  for (const invalid of [{ sourceType: 'purchase\n' }, { sourceId: '123' }]) {
    await assert.rejects(listStockMovements(db, actor, { ...filter, ...invalid }), { code: 'INVALID_STOCK_HISTORY_SOURCE' });
  }
  for (const effect of ['', 'BOTH\n', ['NONE']]) {
    await assert.rejects(listStockMovements(db, actor, { ...filter, effect }), { code: 'INVALID_STOCK_HISTORY_EFFECT' });
  }
  await assert.rejects(listStockMovements(db, actor, { ...filter, cursor: '9223372036854775808' }),
    { code: 'INVALID_STOCK_HISTORY_CURSOR' });
  await assert.rejects(exportStockMovements(db, actor, { ...filter, cursor: '9223372036854775808' }),
    { code: 'INVALID_STOCK_HISTORY_CURSOR' });
  await assert.rejects(listStockMovements(db, actor, { ...filter, checkPosition: 'yes' }),
    { code: 'INVALID_STOCK_HISTORY_POSITION_CHECK' });
  await assert.rejects(listStockMovements(db, actor, { ...filter, checkPeriod: '0' }),
    { code: 'INVALID_STOCK_HISTORY_PERIOD_CHECK' });
});

test('histórico por SKU preserva escopo, virada local, saldos históricos e paginação com IDs exatos', { skip: !testUrl }, async t => {
  const schema = `erp_movement_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql', './049-stock-movement-index.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('erp-test', 'Empresa'), ('external', 'Outra empresa');
    INSERT INTO erp_branch VALUES ('erp-test', 'warehouse', 'Filial', 'BR-SP'), ('erp-test', 'other', 'Outra filial', 'BR-SP'),
      ('external', 'warehouse', 'Outra empresa', 'PT');
    INSERT INTO erp_stock_position (company_id, branch_id, sku) VALUES
      ('erp-test', 'warehouse', 'ABC-01'), ('erp-test', 'warehouse', 'ABC-02'), ('erp-test', 'other', 'ABC-01'), ('external', 'warehouse', 'ABC-01');`);
  async function movement(id, sourceType, occurredAt, onHandDelta, reservedDelta, scope = actor, sku = filter.sku) {
    await db.query(
      `INSERT INTO erp_stock_movement (id, company_id, branch_id, sku, source_type, source_id, occurred_at, on_hand_delta, reserved_delta)
       OVERRIDING SYSTEM VALUE VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, scope.companyId, scope.branchId, sku, sourceType, randomUUID(), occurredAt, onHandDelta, reservedDelta],
    );
  }
  await movement('9007199254740994', 'opening_stock', '2026-12-20T02:59:59Z', 10, 0);
  await movement('9007199254740995', 'purchase', '2026-12-20T03:00:00Z', 2, 0);
  await movement('9007199254740996', 'maintenance_part_reserve', '2026-12-20T03:00:00Z', 0, 4);
  await movement('9007199254740997', 'maintenance_part_consume', '2026-12-21T02:59:59Z', -1, -1);
  await movement('9007199254740998', 'production', '2026-12-21T03:00:00Z', 7, 0);
  await movement('9007199254740999', 'purchase', '2026-12-20T16:00:00Z', 99, 0, { ...actor, branchId: 'other' });
  await movement('9007199254741000', 'sales', '2026-12-20T16:00:00Z', 88, 0, { ...actor, companyId: 'external' });
  await movement('9007199254741001', 'production', '2026-12-20T16:00:00Z', 11, 0, actor, 'ABC-02');
  await movement('9007199254741002', 'production', '2026-12-20T17:00:00Z', '9007199254740993', 7, actor, 'ABC-02');

  const page = await listStockMovements(db, actor, { ...filter, limit: '2' });
  assert.equal(page.timeZone, 'America/Sao_Paulo');
  assert.deepEqual(page.summary, { count: '3', onHandDelta: '1', reservedDelta: '3', availableDelta: '-2', bySource: [
    { sourceType: 'maintenance_part_consume', count: '1', onHandDelta: '-1', reservedDelta: '-1', availableDelta: '0' },
    { sourceType: 'maintenance_part_reserve', count: '1', onHandDelta: '0', reservedDelta: '4', availableDelta: '-4' },
    { sourceType: 'purchase', count: '1', onHandDelta: '2', reservedDelta: '0', availableDelta: '2' },
  ] });
  assert.equal(page.nextCursor, '9007199254740996');
  assert.deepEqual(page.movements.map(({ id, sourceType, onHandDelta, reservedDelta, onHandAfter, reservedAfter, availableAfter }) =>
    [id, sourceType, onHandDelta, reservedDelta, onHandAfter, reservedAfter, availableAfter]), [
    ['9007199254740997', 'maintenance_part_consume', '-1', '-1', '11', '3', '8'],
    ['9007199254740996', 'maintenance_part_reserve', '0', '4', '12', '4', '8'],
  ]);
  const nextPage = await listStockMovements(db, { ...actor, role: 'controller' }, { ...filter, limit: 2, cursor: page.nextCursor });
  assert.equal(nextPage.nextCursor, null);
  assert.equal(nextPage.movements.length, 1);
  assert.equal(nextPage.movements[0].sourceType, 'purchase');
  assert.equal(nextPage.movements[0].availableAfter, '12');
  assert.deepEqual(nextPage.summary, page.summary);
  assert.equal(page.grossFlows, undefined);
  const grossSelection = { ...filter, grossFlows: '1', limit: 2 };
  const grossPage = await listStockMovements(db, actor, grossSelection);
  const grossTotals = {
    onHand: { increase: '2', decrease: '1' },
    reserved: { increase: '4', decrease: '1' },
    available: { increase: '2', decrease: '4' },
  };
  assert.deepEqual(grossPage, { ...page, grossFlows: grossTotals });
  assert.deepEqual(await exportStockMovements(db, actor, { ...grossSelection, cursor: grossPage.nextCursor }),
    { schemaVersion: 1, ...nextPage, grossFlows: grossTotals });
  const grossFiltered = await listStockMovements(db, actor, { ...grossSelection, effect: 'RESERVED_ONLY' });
  assert.deepEqual(grossFiltered.grossFlows, {
    onHand: { increase: '0', decrease: '0' },
    reserved: { increase: '4', decrease: '0' },
    available: { increase: '0', decrease: '4' },
  });
  const grossExact = await listStockMovements(db, actor, { ...grossSelection, sku: 'ABC-02' });
  assert.deepEqual(grossExact.grossFlows.onHand, { increase: '9007199254741004', decrease: '0' });
  for (const [availableDirection, id, total] of [
    ['INCREASE', '9007199254740995', '2'],
    ['DECREASE', '9007199254740996', '-4'],
    ['UNCHANGED', '9007199254740997', '0'],
  ]) {
    const selection = { ...grossSelection, availableDirection, limit: 1, checkPeriod: '1' };
    const result = await listStockMovements(db, actor, selection);
    assert.deepEqual(result.movements.map(row => row.id), [id]);
    assert.equal(result.summary.count, '1');
    assert.equal(result.summary.availableDelta, total);
    assert.equal(result.periodBalances.movement.available, '-2');
    assert.equal(result.nextCursor, null);
    assert.deepEqual(await exportStockMovements(db, actor, selection), { schemaVersion: 1, ...result });
  }
  const unavailable = await listStockMovements(db, actor, { ...filter, availableDirection: 'DECREASE', effect: 'ON_HAND_ONLY' });
  assert.equal(unavailable.summary.count, '0');
  await assert.rejects(listStockMovements(db, actor, { ...filter, availableDirection: 'unknown' }),
    { code: 'INVALID_STOCK_HISTORY_AVAILABLE_DIRECTION' });
  await assert.rejects(listStockMovements(db, actor, { ...filter, grossFlows: '0' }), { code: 'INVALID_STOCK_HISTORY_GROSS_FLOWS' });
  assert.deepEqual(await exportStockMovements(db, actor, { ...filter, limit: '2' }), { schemaVersion: 1, ...page });
  assert.deepEqual(await exportStockMovements(db, actor, { ...filter, limit: 2, cursor: page.nextCursor }),
    { schemaVersion: 1, ...nextPage });
  const purchases = await listStockMovements(db, actor, { ...filter, sourceType: 'purchase', limit: 1 });
  assert.deepEqual(purchases.movements, nextPage.movements);
  assert.deepEqual(purchases.summary, { count: '1', onHandDelta: '2', reservedDelta: '0', availableDelta: '2',
    bySource: [page.summary.bySource[2]] });
  assert.equal(purchases.nextCursor, null);
  const selected = page.movements[0];
  const selection = { ...filter, sourceType: selected.sourceType, sourceId: selected.sourceId.toUpperCase() };
  const byReference = await listStockMovements(db, actor, selection);
  assert.deepEqual(byReference.movements, [selected]);
  assert.equal(byReference.sourceId, selected.sourceId);
  assert.deepEqual(await exportStockMovements(db, actor, selection), { schemaVersion: 1, ...byReference });
  const otherBranch = await listStockMovements(db, { ...actor, branchId: 'other' }, selection);
  assert.equal(otherBranch.summary.count, '0');
  assert.deepEqual(otherBranch.movements, []);
  assert.deepEqual((await listStockMovements(db, actor, { ...selection, sourceType: 'purchase' })).movements, []);
  const exact = await listStockMovements(db, actor, { ...filter, sku: 'ABC-02', limit: 1 });
  assert.equal(exact.movements.length, 1);
  assert.deepEqual(exact.summary, { count: '2', onHandDelta: '9007199254741004', reservedDelta: '7', availableDelta: '9007199254740997', bySource: [
    { sourceType: 'production', count: '2', onHandDelta: '9007199254741004', reservedDelta: '7', availableDelta: '9007199254740997' },
  ] });
  assert.deepEqual(await exportStockMovements(db, actor, { ...filter, sku: 'ABC-02', limit: 1 }), { schemaVersion: 1, ...exact });
  const empty = await listStockMovements(db, actor, { ...filter, from: '2026-12-22', to: '2026-12-22' });
  assert.deepEqual(empty.summary, { count: '0', onHandDelta: '0', reservedDelta: '0', availableDelta: '0', bySource: [] });
  const external = await listStockMovements(db, { ...actor, companyId: 'external' }, filter);
  assert.equal(external.timeZone, 'Europe/Lisbon');
  assert.equal(external.summary.onHandDelta, '88');
  assert.deepEqual(external.movements.map(row => row.onHandAfter), ['88']);

  await db.query(`UPDATE erp_stock_position SET on_hand = 18, reserved = 3 WHERE company_id = 'erp-test'
    AND branch_id = 'warehouse' AND sku = 'ABC-01'`);
  const probe = { ...filter, checkPosition: '1', sourceType: 'purchase', limit: 1 };
  const matched = await listStockMovements(db, actor, probe);
  assert.equal(matched.summary.count, '1');
  assert.deepEqual(matched.positionCheck, { status: 'MATCHED',
    recorded: { onHand: '18', reserved: '3', available: '15' },
    ledger: { onHand: '18', reserved: '3', available: '15' },
    difference: { onHand: '0', reserved: '0', available: '0' } });
  assert.deepEqual(await exportStockMovements(db, actor, probe), { schemaVersion: 1, ...matched });
  const mismatch = await listStockMovements(db, actor, { ...probe, sku: 'ABC-02' });
  assert.deepEqual(mismatch.positionCheck, { status: 'DIVERGENT',
    recorded: { onHand: '0', reserved: '0', available: '0' },
    ledger: { onHand: '9007199254741004', reserved: '7', available: '9007199254740997' },
    difference: { onHand: '-9007199254741004', reserved: '-7', available: '-9007199254740997' } });
  const absent = await listStockMovements(db, actor, { ...probe, sku: 'ABSENT' });
  assert.deepEqual(absent.positionCheck, { status: 'NO_POSITION' });
  const separated = await listStockMovements(db, { ...actor, branchId: 'other' }, probe);
  assert.equal(separated.positionCheck.ledger.onHand, '99');
  await movement('9007199254741003', 'inventory_count', '2026-12-19T05:00:00Z', 5, 0);
  const periodSelection = { ...probe, checkPeriod: '1', cursor: page.nextCursor };
  const periodReport = await listStockMovements(db, actor, periodSelection);
  assert.deepEqual(periodReport.periodBalances, {
    opening: { onHand: '15', reserved: '0', available: '15' },
    closing: { onHand: '16', reserved: '3', available: '13' },
    movement: { onHand: '1', reserved: '3', available: '-2' },
  });
  assert.equal(periodReport.summary.onHandDelta, '2');
  assert.deepEqual(await exportStockMovements(db, actor, periodSelection), { schemaVersion: 1, ...periodReport });
  const otherPeriod = await listStockMovements(db, { ...actor, branchId: 'other' }, periodSelection);
  assert.equal(otherPeriod.periodBalances.closing.onHand, '99');
  const exactPeriod = await listStockMovements(db, actor, { ...filter, sku: 'ABC-02', checkPeriod: '1' });
  assert.equal(exactPeriod.periodBalances.closing.available, '9007199254740997');

  await movement('9007199254741004', 'inventory_count', '2026-12-20T13:00:00Z', 0, 0);
  await movement('9007199254741005', 'transfer', '2026-12-20T13:00:00Z', -1, 0);
  const effects = { ...filter, checkPeriod: '1', checkPosition: '1', limit: 1 };
  const full = await listStockMovements(db, actor, effects);
  const physical = await listStockMovements(db, actor, { ...effects, effect: 'ON_HAND_ONLY' });
  assert.equal(physical.summary.count, '2');
  assert.equal(physical.summary.onHandDelta, '1');
  assert.equal(physical.summary.reservedDelta, '0');
  assert.equal(physical.nextCursor, '9007199254741005');
  const physicalNext = { ...effects, effect: 'ON_HAND_ONLY', cursor: physical.nextCursor };
  const secondPhysical = await listStockMovements(db, actor, physicalNext);
  assert.deepEqual(secondPhysical.movements, nextPage.movements);
  assert.deepEqual(secondPhysical.summary, physical.summary);
  assert.deepEqual(secondPhysical.positionCheck, full.positionCheck);
  assert.deepEqual(secondPhysical.periodBalances, full.periodBalances);
  assert.deepEqual(await exportStockMovements(db, actor, physicalNext), { schemaVersion: 1, ...secondPhysical });
  const reserved = await listStockMovements(db, actor, { ...effects, effect: 'RESERVED_ONLY' });
  assert.deepEqual(reserved.movements, [page.movements[1]]);
  const combined = await listStockMovements(db, actor, { ...effects, ...selection, effect: 'BOTH' });
  assert.deepEqual(combined.movements, [selected]);
  const neutral = await listStockMovements(db, actor, { ...effects, effect: 'NONE' });
  assert.deepEqual(neutral.movements.map(row => row.id), ['9007199254741004']);
  assert.equal(neutral.summary.count, '1');
  const excluded = await listStockMovements(db, actor, { ...effects, ...selection, effect: 'NONE' });
  assert.deepEqual(excluded.movements, []);
});
