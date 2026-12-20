import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { moveStock, listStock } from '../platform/stock.mjs';
import { applyInventoryCountAction, listInventoryCounts, openInventoryCount } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('contagem cíclica aplica ajuste atômico e protege segregação, posição, filial e movimentos', { skip: !url }, async t => {
  const schema = `erp_inventory_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', './007-inventory-counts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('group-a', 'Empresa teste');
    INSERT INTO erp_branch VALUES ('group-a', 'main', 'Matriz', 'BR-SP'), ('group-a', 'other', 'Filial', 'BR-MG');`);
  const warehouse = { companyId: 'group-a', branchId: 'main', id: 'warehouse', role: 'warehouse' };
  const controller = { ...warehouse, id: 'controller', role: 'controller' };
  const other = { ...controller, branchId: 'other' };
  const sku = 'CX-001';
  const move = (onHand, reserved) => transaction(db, client =>
    moveStock(client, warehouse, 'fixture', randomUUID(), new Map([[sku, { onHand, reserved }]])));
  const open = () => transaction(db, client => openInventoryCount(client, warehouse, { sku }));
  const action = (actor, id, name, payload) => transaction(db, client => applyInventoryCountAction(client, actor, id, name, payload));

  await assert.rejects(open(), { code: 'INVENTORY_POSITION_NOT_FOUND' });
  await move(10, 2);
  const opened = await open();
  assert.equal(opened.expectedOnHand, 10);
  assert.equal(opened.expectedReserved, 2);
  await assert.rejects(open(), { code: 'INVENTORY_COUNT_ACTIVE' });
  await assert.rejects(action(other, opened.id, 'approve', { reason: 'Escopo indevido' }), { code: 'INVENTORY_COUNT_NOT_FOUND' });
  assert.deepEqual(await listInventoryCounts(db, other), []);
  await assert.rejects(action(warehouse, opened.id, 'submit', { quantity: 7.5 }), { code: 'INVALID_INVENTORY_QUANTITY' });
  assert.equal((await action(warehouse, opened.id, 'submit', { quantity: 7 })).status, 'COUNTED');
  await assert.rejects(action({ ...warehouse, role: 'controller' }, opened.id, 'approve', { reason: 'Mesma pessoa' }),
    { code: 'INVENTORY_SEGREGATION' });
  const decisions = await Promise.allSettled([1, 2].map(() => action(controller, opened.id, 'approve', { reason: 'Contagem conferida' })));
  assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'INVENTORY_COUNT_STATE');
  assert.deepEqual(await listStock(db, warehouse), [{ sku, onHand: 7, reserved: 2 }]);
  const movements = await db.query('SELECT on_hand_delta FROM erp_stock_movement WHERE source_type = $1 AND source_id = $2',
    ['inventory_count', opened.id]);
  assert.deepEqual(movements.rows, [{ on_hand_delta: '-3' }]);

  const low = await open();
  await action(warehouse, low.id, 'submit', { quantity: 1 });
  await assert.rejects(action(controller, low.id, 'approve', { reason: 'Reserva superior à contagem' }), { code: 'INVENTORY_BELOW_RESERVED' });
  await action(controller, low.id, 'reject', { reason: 'Recontar após revisar as reservas' });

  const stale = await open();
  await action(warehouse, stale.id, 'submit', { quantity: 9 });
  await move(1, 0);
  await move(-1, 0);
  await assert.rejects(action(controller, stale.id, 'approve', { reason: 'Houve movimento' }), { code: 'INVENTORY_STALE_COUNT' });
  assert.deepEqual(await listStock(db, warehouse), [{ sku, onHand: 7, reserved: 2 }]);
});
