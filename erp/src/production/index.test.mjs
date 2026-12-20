import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { actOnBillOfMaterials, createBillOfMaterials } from '../manufacturing/index.mjs';
import { transaction } from '../platform/store.mjs';
import { listStock, moveStock } from '../platform/stock.mjs';
import { actOnProductionOrder, createProductionOrder, listProductionOrders } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('ordens congelam a estrutura e concluem com consumo atômico, saldo disponível e segregação', { skip: !url }, async t => {
  const schema = `erp_production_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../master-data/005-master-data.sql', '../manufacturing/010-bills-of-materials.sql', './011-production-orders.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co', 'Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG');
    INSERT INTO erp_product (company_id, sku, name, unit) SELECT 'co', s, s, 'UN' FROM unnest(ARRAY['AA','BB','CC']) AS s;`);
  const planner = { companyId: 'co', branchId: 'main', id: 'planner', role: 'manufacturing_planner' };
  const manager = { ...planner, id: 'manager', role: 'manufacturing_manager' };
  const operator = { ...planner, id: 'operator', role: 'production_operator' };
  const other = { ...operator, branchId: 'other' };
  const reason = 'Ensaio do piloto';
  const reviseBill = quantity => transaction(db, async client => {
    const draft = await createBillOfMaterials(client, planner, { sku: 'AA', components: [{ sku: 'BB', quantity }, { sku: 'CC', quantity }] });
    return actOnBillOfMaterials(client, manager, draft.id, 'activate', { reason });
  });
  const open = quantity => transaction(db, client => createProductionOrder(client, planner, { sku: 'AA', quantity }));
  const act = (actor, id, action) => transaction(db, client => actOnProductionOrder(client, actor, id, action, { reason }));
  const move = (sku, onHand, reserved = 0) => transaction(db, client =>
    moveStock(client, planner, 'fixture', randomUUID(), new Map([[sku, { onHand, reserved }]])));

  await assert.rejects(open(2), { code: 'PRODUCTION_BOM_UNAVAILABLE' });
  const first = await reviseBill(2);
  const original = await open(2);
  assert.equal(original.billId, first.id);
  assert.deepEqual(original.components, [{ sku: 'BB', quantity: 4 }, { sku: 'CC', quantity: 4 }]);
  await assert.rejects(open(Number.MAX_SAFE_INTEGER), { code: 'INVALID_PRODUCTION_ORDER' });
  assert.deepEqual(await listProductionOrders(db, other), []);
  await assert.rejects(act(other, original.id, 'complete'), { code: 'PRODUCTION_ORDER_NOT_FOUND' });
  await assert.rejects(act({ ...manager, id: planner.id }, original.id, 'release'), { code: 'PRODUCTION_SEGREGATION' });
  await act(manager, original.id, 'release');
  await assert.rejects(act({ ...operator, id: manager.id }, original.id, 'complete'), { code: 'PRODUCTION_SEGREGATION' });
  await move('BB', 7, 2);
  await move('CC', 5, 2);
  await assert.rejects(act(operator, original.id, 'complete'), { code: 'STOCK_CONFLICT' });
  assert.deepEqual(await listStock(db, planner), [{ sku: 'BB', onHand: 7, reserved: 2 }, { sku: 'CC', onHand: 5, reserved: 2 }]);
  await move('CC', 1);
  const results = await Promise.allSettled([1, 2].map(() => act(operator, original.id, 'complete')));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(await listStock(db, planner),
    [{ sku: 'AA', onHand: 2, reserved: 0 }, { sku: 'BB', onHand: 3, reserved: 2 }, { sku: 'CC', onHand: 2, reserved: 2 }]);
  const movements = await db.query('SELECT sku, on_hand_delta FROM erp_stock_movement WHERE source_id = $1 ORDER BY sku', [original.id]);
  assert.deepEqual(movements.rows, [{ sku: 'AA', on_hand_delta: '2' }, { sku: 'BB', on_hand_delta: '-4' }, { sku: 'CC', on_hand_delta: '-4' }]);
  await assert.rejects(act(manager, original.id, 'cancel'), { code: 'PRODUCTION_INVALID_STATE' });

  const stale = await open(1);
  await act(manager, stale.id, 'release');
  await reviseBill(1);
  await assert.rejects(act(operator, stale.id, 'complete'), { code: 'PRODUCTION_BOM_STALE' });
  assert.equal((await act(manager, stale.id, 'cancel')).status, 'CANCELLED');
  const inactive = await open(1);
  await db.query("UPDATE erp_product SET active = false WHERE company_id = 'co' AND sku = 'CC'");
  await assert.rejects(act(manager, inactive.id, 'release'), { code: 'PRODUCTION_PRODUCT_INACTIVE' });
});
