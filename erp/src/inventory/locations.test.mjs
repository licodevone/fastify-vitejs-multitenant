import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { assignStockLocation, createStockLocation, listStockLocationHistory, listStockLocations } from './locations.mjs';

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
  for (const file of ['../platform/001-initial.sql', '../master-data/005-master-data.sql', './078-stock-locations.sql']) {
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
  const create = (actor, code) => transaction(db, client => createStockLocation(client, actor, { code, name: 'Gaveta', zone: 'A', reason }));
  const assign = (actor, locationId, sku = 'A') => transaction(db, client => assignStockLocation(client, actor, { sku, locationId, reason }));
  await assert.rejects(create(warehouse, 'A-01'), { code: 'STOCK_LOCATION_ACCESS_DENIED' });
  const first = await create(controller, 'a-01');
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
  assert.deepEqual((await listStockLocationHistory(db, warehouse, { sku: 'A' })).assignments.map(row => [row.locationId, row.revision]),
    [[second.id, 2], [first.id, 1]]);
  assert.deepEqual((await listStockLocationHistory(db, target, { sku: 'A' })).assignments.map(row => row.locationId), [targetLocation.id]);
  assert.deepEqual(await listStockLocations(db, outside), { locations: [], assignments: [], truncated: false });
  await assert.rejects(db.query('UPDATE erp_stock_location SET name = $1 WHERE id = $2', ['Alterado', first.id]), { code: 'P7801' });
  await assert.rejects(db.query('DELETE FROM erp_stock_location_assignment WHERE company_id = $1', ['co']), { code: 'P7801' });
});
