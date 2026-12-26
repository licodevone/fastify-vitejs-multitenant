import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { assignStockLocation, createStockLocation, exportStockLocationCoverage, exportStockLocationHistory, exportStockLocationRegistry,
  listStockCountLocationReview, listStockLocationCoverage, listStockLocationHistory, listStockLocations } from './locations.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('endereços preservam o histórico por filial e registram atribuições concorrentes com revisão única', { skip: !url }, async t => {
  const schema = `erp_stock_locations_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../master-data/005-master-data.sql',
    './007-inventory-counts.sql', './078-stock-locations.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('outside','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','target','Filial','BR-MG'),
      ('outside','main','Outra matriz','BR-RJ');
    INSERT INTO erp_product (company_id, sku, name, unit, active) VALUES
      ('co','A','Produto A','UN',true), ('co','B','Produto B','UN',false), ('outside','A','Produto A','UN',true);`);

  const controller = { companyId: 'co', branchId: 'main', id: 'controller', role: 'controller' };
  const warehouse = { ...controller, id: 'warehouse', role: 'warehouse' };
  const target = { ...warehouse, branchId: 'target' };
  const outside = { ...warehouse, companyId: 'outside' };
  const reason = 'Endereçamento conferido no piloto';
  const create = (actor, code, zone = 'A') => transaction(db, client => createStockLocation(client, actor, { code, name: 'Gaveta', zone, reason }));
  const assign = (actor, locationId, sku = 'A') => transaction(db, client => assignStockLocation(client, actor, { sku, locationId, reason }));
  await assert.rejects(create(warehouse, 'A-01'), { code: 'STOCK_LOCATION_ACCESS_DENIED' });
  const first = await create(controller, 'a-01', 'Área inicial');
  await assert.rejects(create(controller, ' A-01 '), { code: 'STOCK_LOCATION_DUPLICATE_CODE' });
  const second = await create(controller, 'A-02');
  const targetLocation = await create({ ...controller, branchId: 'target' }, 'A-01');
  await assert.rejects(assign(controller, first.id), { code: 'STOCK_LOCATION_ACCESS_DENIED' });
  await assert.rejects(assign(target, first.id), { code: 'STOCK_LOCATION_NOT_FOUND' });
  await assert.rejects(assign(outside, first.id), { code: 'STOCK_LOCATION_NOT_FOUND' });
  await assert.rejects(assign(warehouse, targetLocation.id), { code: 'STOCK_LOCATION_NOT_FOUND' });
  await assert.rejects(assign(warehouse, first.id, 'B'), { code: 'STOCK_LOCATION_PRODUCT_NOT_FOUND' });

  const attempts = await Promise.allSettled([assign(warehouse, first.id), assign(warehouse, first.id)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'STOCK_LOCATION_ALREADY_ASSIGNED');
  const updated = await assign(warehouse, second.id);
  assert.equal(updated.revision, 2);
  assert.equal(updated.locationCode, 'A-02');
  assert.equal(updated.assignedBy, warehouse.id);
  assert.equal((await assign(target, targetLocation.id)).revision, 1);
  const list = await listStockLocations(db, controller, { sku: 'a' });
  assert.deepEqual(list.locations.map(row => row.code), ['A-01', 'A-02']);
  assert.deepEqual(list.assignments.map(row => [row.sku, row.locationId, row.revision]), [['A', second.id, 2]]);
  const previous = await listStockLocations(db, warehouse, { code: ' a-01 ', zone: ' Área inicial ' });
  assert.deepEqual(previous.locations.map(row => row.id), [first.id]);
  assert.deepEqual(previous.assignments, []);
  const current = await listStockLocations(db, warehouse, { code: 'A-02', sku: 'a', zone: 'A' });
  assert.deepEqual(current.locations.map(row => row.id), [second.id]);
  assert.deepEqual(current.assignments, list.assignments);
  assert.deepEqual(await exportStockLocationRegistry(db, warehouse, { code: 'a-02', sku: 'a', zone: ' A ' }),
    { schemaVersion: 1, filters: { code: 'A-02', sku: 'A', zone: 'A' }, ...current });
  for (const actor of [target, outside]) {
    assert.deepEqual(await listStockLocations(db, actor, { code: 'A-02' }), { locations: [], assignments: [], truncated: false });
  }
  assert.deepEqual(await listStockLocations(db, warehouse, { zone: 'a' }), { locations: [], assignments: [], truncated: false });
  await assert.rejects(listStockLocations(null, warehouse, { code: 'A*' }), { code: 'INVALID_STOCK_LOCATION_CODE' });
  await assert.rejects(exportStockLocationRegistry(null, { ...warehouse, role: 'requester' }), { code: 'STOCK_LOCATION_ACCESS_DENIED' });
  const history = await listStockLocationHistory(db, warehouse, { sku: 'A' });
  assert.deepEqual(history.assignments.map(row => [row.locationId, row.revision]),
    [[second.id, 2], [first.id, 1]]);
  assert.deepEqual(await exportStockLocationHistory(db, controller, { sku: ' a ' }),
    { schemaVersion: 1, filters: { sku: 'A' }, ...history });
  assert.deepEqual((await exportStockLocationHistory(db, target, { sku: 'A' })).assignments.map(row => row.locationId), [targetLocation.id]);
  assert.deepEqual((await exportStockLocationHistory(db, outside, { sku: 'A' })).assignments, []);
  await assert.rejects(exportStockLocationHistory(db, { ...warehouse, role: 'requester' }, { sku: 'A' }),
    { code: 'STOCK_LOCATION_ACCESS_DENIED' });
  assert.deepEqual((await listStockLocationHistory(db, target, { sku: 'A' })).assignments.map(row => row.locationId), [targetLocation.id]);
  assert.deepEqual(await listStockLocations(db, outside), { locations: [], assignments: [], truncated: false });
  await db.query(`INSERT INTO erp_stock_location (company_id, branch_id, id, code, name, zone, reason, created_by)
    SELECT 'co', 'main', gen_random_uuid(), 'B-' || value, 'Gaveta', 'B', $1, $2 FROM generate_series(1, 100) value`,
  [reason, controller.id]);
  const lastAddress = await create(controller, 'Z-01', 'Última zona');
  const capped = await listStockLocations(db, warehouse);
  assert.equal(capped.truncated, true);
  assert.equal(capped.locations.length, 100);
  assert.ok(capped.locations.every(row => row.id !== lastAddress.id));
  const found = await listStockLocations(db, warehouse, { zone: 'Última zona', code: 'Z-01' });
  assert.deepEqual(found.locations.map(row => row.id), [lastAddress.id]);
  assert.equal(found.truncated, false);
  await db.query(`INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand, reserved) VALUES
    ('co','main','A',9007199254740991,9007199254740990),
    ('co','main','B',0,0), ('co','target','A',7,2), ('outside','main','A',5,1)`);
  const coverage = await listStockLocationCoverage(db, warehouse, { limit: '1' });
  assert.deepEqual(coverage, {
    positions: [{ sku: 'A', onHand: '9007199254740991', reserved: '9007199254740990', addressStatus: 'ASSIGNED',
      locationCode: 'A-02', locationName: 'Gaveta', zone: 'A', revision: 2 }],
    summary: { assigned: '1', unassigned: '1', total: '2' }, truncated: true, nextCursor: 'A',
  });
  assert.deepEqual(await exportStockLocationCoverage(db, warehouse, { limit: '1' }), { schemaVersion: 1, ...coverage });
  const zoneCoverage = await listStockLocationCoverage(db, warehouse, { zone: ' A ', limit: 1 });
  assert.deepEqual(zoneCoverage, {
    positions: coverage.positions, summary: { assigned: '1', unassigned: '0', total: '1' }, truncated: false,
  });
  assert.deepEqual(await exportStockLocationCoverage(db, warehouse, { zone: 'A', sku: 'a', status: 'ASSIGNED', limit: 1 }),
    { schemaVersion: 1, ...zoneCoverage });
  assert.deepEqual(await listStockLocationCoverage(db, warehouse, { zone: 'A', status: 'UNASSIGNED', limit: 1 }),
    { ...zoneCoverage, positions: [] });
  for (const zone of ['Área inicial', 'a']) {
    assert.deepEqual(await listStockLocationCoverage(db, warehouse, { zone }), {
      positions: [], summary: { assigned: '0', unassigned: '0', total: '0' }, truncated: false,
    });
  }
  const missing = await listStockLocationCoverage(db, controller, { status: 'UNASSIGNED', limit: 1 });
  assert.deepEqual(missing, {
    positions: [{ sku: 'B', onHand: '0', reserved: '0', addressStatus: 'UNASSIGNED',
      locationCode: null, locationName: null, zone: null, revision: null }],
    summary: coverage.summary, truncated: false,
  });
  assert.deepEqual(await exportStockLocationCoverage(db, controller, { status: 'UNASSIGNED', limit: 1 }),
    { schemaVersion: 1, ...missing });
  const next = { limit: '1', afterSku: coverage.nextCursor };
  assert.deepEqual(await listStockLocationCoverage(db, warehouse, next), missing);
  assert.deepEqual(await exportStockLocationCoverage(db, warehouse, next), { schemaVersion: 1, ...missing });
  assert.deepEqual(await listStockLocationCoverage(db, warehouse, { ...next, status: 'ASSIGNED' }), { ...missing, positions: [] });
  assert.deepEqual((await listStockLocationCoverage(db, target, next)).positions, []);
  await assert.rejects(listStockLocationCoverage(db, warehouse, { afterSku: ['A', 'B'] }), {
    code: 'INVALID_STOCK_LOCATION_COVERAGE_CURSOR',
  });
  const branchCoverage = await listStockLocationCoverage(db, target, { sku: 'a', status: 'ASSIGNED' });
  assert.equal(branchCoverage.positions[0].locationCode, 'A-01');
  assert.equal(branchCoverage.positions[0].onHand, '7');
  assert.deepEqual(branchCoverage.summary, { assigned: '1', unassigned: '0', total: '1' });
  assert.deepEqual(await exportStockLocationCoverage(db, target, { sku: 'a', status: 'ASSIGNED' }),
    { schemaVersion: 1, ...branchCoverage });
  const companyCoverage = await listStockLocationCoverage(db, outside);
  assert.equal(companyCoverage.positions[0].onHand, '5');
  assert.equal(companyCoverage.positions[0].addressStatus, 'UNASSIGNED');
  assert.deepEqual(await exportStockLocationCoverage(db, outside), { schemaVersion: 1, ...companyCoverage });
  assert.deepEqual((await listStockLocationCoverage(db, outside, { zone: 'A' })).positions, []);
  await assert.rejects(listStockLocationCoverage(db, warehouse, { zone: ' ' }), { code: 'INVALID_STOCK_LOCATION_TEXT' });
  await assert.rejects(exportStockLocationCoverage(db, warehouse, { zone: 'a'.repeat(81) }), { code: 'INVALID_STOCK_LOCATION_TEXT' });
  await assert.rejects(listStockLocationCoverage(db, { ...warehouse, role: 'requester' }), { code: 'STOCK_LOCATION_ACCESS_DENIED' });
  await assert.rejects(exportStockLocationCoverage(db, { ...warehouse, role: 'requester' }), { code: 'STOCK_LOCATION_ACCESS_DENIED' });
  await assert.rejects(listStockLocationCoverage(db, warehouse, { status: 'INVALID' }), { code: 'INVALID_STOCK_LOCATION_COVERAGE_FILTER' });
  await assert.rejects(listStockLocationCoverage(db, warehouse, { limit: '101' }), { code: 'INVALID_STOCK_LOCATION_COVERAGE_FILTER' });
  await assert.rejects(exportStockLocationCoverage(db, warehouse, { limit: '101' }), { code: 'INVALID_STOCK_LOCATION_COVERAGE_FILTER' });
  await assert.rejects(db.query('UPDATE erp_stock_location SET name = $1 WHERE id = $2', ['Alterado', first.id]), { code: 'P7801' });
  await assert.rejects(db.query('DELETE FROM erp_stock_location_assignment WHERE company_id = $1', ['co']), { code: 'P7801' });
  await db.query(`INSERT INTO erp_product (company_id,sku,name,unit,active) VALUES
    ('co','C','Produto C','UN',true), ('co','D','Produto D','UN',true);
    INSERT INTO erp_stock_position (company_id,branch_id,sku,on_hand,reserved) VALUES
      ('co','main','C',1,0), ('co','main','D',1,0), ('co','main','legado+1',1,0), ('co','main','legado+2',1,0)`);
  await assign(warehouse, first.id, 'D');
  await db.query(`INSERT INTO erp_inventory_count (id,company_id,branch_id,sku,expected_on_hand,expected_reserved,status,opened_by,opened_at)
    SELECT gen_random_uuid(), company_id, branch_id, sku, on_hand, reserved, 'OPEN', 'warehouse', clock_timestamp()
    FROM erp_stock_position WHERE company_id = 'co' AND branch_id = 'main'`);
  await assign(warehouse, first.id);
  await assign(warehouse, second.id);
  await assign(warehouse, first.id, 'C');
  await db.query(`UPDATE erp_inventory_count SET status = 'COUNTED',
      counted_quantity = CASE sku WHEN 'A' THEN 0 ELSE expected_on_hand END,
      counted_by = 'warehouse', counted_at = clock_timestamp()
    WHERE company_id = 'co' AND branch_id = 'main' AND sku IN ('A', 'D')`);
  const review = await listStockCountLocationReview(db, warehouse, { limit: '2' });
  assert.deepEqual(review.summary, [
    { status: 'ASSIGNED_AFTER_OPENING', count: '1' }, { status: 'CHANGED', count: '1' },
    { status: 'UNASSIGNED', count: '3' }, { status: 'UNCHANGED', count: '1' },
  ]);
  assert.deepEqual(review.counts.map(row => [row.sku, row.status, row.openingAddress?.revision, row.currentAddress?.revision]),
    [['A', 'CHANGED', 2, 4], ['B', 'UNASSIGNED', undefined, undefined]]);
  assert.equal(review.counts[0].openingAddress.locationCode, review.counts[0].currentAddress.locationCode);
  assert.deepEqual(review.counts.map(row => [row.countResult, row.countedQuantity, row.varianceQuantity]), [
    ['SHORTAGE', '0', String(-BigInt(review.counts[0].expectedOnHand))], ['UNCOUNTED', null, null],
  ]);
  const nextReview = await listStockCountLocationReview(db, controller, { afterSku: review.nextCursor });
  assert.deepEqual(nextReview.counts.map(row => [row.sku, row.status]),
    [['C', 'ASSIGNED_AFTER_OPENING'], ['D', 'UNCHANGED'], ['legado+1', 'UNASSIGNED'], ['legado+2', 'UNASSIGNED']]);
  const legacyReview = await listStockCountLocationReview(db, warehouse, { afterSku: 'D', limit: 1 });
  assert.equal(legacyReview.nextCursor, 'legado+1');
  assert.deepEqual((await listStockCountLocationReview(db, warehouse, { afterSku: legacyReview.nextCursor })).counts.map(row => row.sku), ['legado+2']);
  assert.equal((await listStockCountLocationReview(db, warehouse, { sku: 'legado+1' })).counts[0].sku, 'legado+1');
  assert.deepEqual(nextReview.summary, review.summary);
  assert.deepEqual((await listStockCountLocationReview(db, warehouse, { status: 'UNCHANGED' })).counts.map(row => row.sku), ['D']);
  const sameAddressShortage = { openingLocationCode: ' a-02 ', currentLocationCode: 'a-02', countResult: 'SHORTAGE', limit: '1' };
  const shortage = await listStockCountLocationReview(db, controller, sameAddressShortage);
  assert.deepEqual(shortage.filters, { sku: null, status: null, afterSku: null, limit: 1,
    openingLocationCode: 'A-02', currentLocationCode: 'A-02', countResult: 'SHORTAGE' });
  assert.deepEqual(shortage.summary, [{ status: 'CHANGED', count: '1' }]);
  assert.deepEqual(shortage.counts, [review.counts[0]]);
  assert.equal(shortage.nextCursor, null);
  assert.deepEqual((await listStockCountLocationReview(db, warehouse, { ...sameAddressShortage, currentLocationCode: 'A-01' })).counts, []);
  assert.deepEqual((await listStockCountLocationReview(db, warehouse, { currentLocationCode: 'A-01', countResult: 'MATCH' }))
    .counts.map(row => [row.sku, row.varianceQuantity]), [['D', '0']]);
  assert.deepEqual((await listStockCountLocationReview(db, target, sameAddressShortage)).counts, []);
  await assert.rejects(listStockCountLocationReview(db, warehouse, { countResult: 'INVALID' }), {
    code: 'INVALID_STOCK_COUNT_LOCATION_RESULT',
  });
  assert.deepEqual((await listStockCountLocationReview(db, target)).counts, []);
  assert.deepEqual((await listStockCountLocationReview(db, outside)).counts, []);
});
