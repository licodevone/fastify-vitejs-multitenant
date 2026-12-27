import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { moveStock, listStock } from '../platform/stock.mjs';
import { applyInventoryCountAction, exportInventoryCounts, listInventoryCountPage, listInventoryCounts, openInventoryCount } from './index.mjs';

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
  assert.deepEqual((await listInventoryCounts(db, warehouse, { status: 'OPEN' })).map(row => row.id), [opened.id]);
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
  await db.query(`INSERT INTO erp_inventory_count
      (id, company_id, branch_id, sku, expected_on_hand, expected_reserved, status, opened_by, opened_at, decided_by, decided_at, reason)
    SELECT id, 'group-a', 'main', $1, 7, 2, 'REJECTED', 'warehouse', clock_timestamp(),
      'controller', clock_timestamp(), 'Recontar após revisão'
    FROM unnest($2::uuid[]) AS batch(id)`, [sku, Array.from({ length: 100 }, () => randomUUID())]);
  const latest = await listInventoryCounts(db, warehouse);
  assert.equal(latest.length, 100);
  assert.ok(latest.every(row => row.status === 'REJECTED'));
  assert.deepEqual((await listInventoryCounts(db, controller, { status: 'APPROVED' })).map(row => row.id), [opened.id]);
  assert.deepEqual((await listInventoryCounts(db, controller, { status: 'COUNTED' })).map(row => row.id), [stale.id]);
  assert.deepEqual(await listInventoryCounts(db, other, { status: 'APPROVED' }), []);
  await assert.rejects(listInventoryCounts(db, controller, { status: '' }), { code: 'INVALID_INVENTORY_COUNT_STATUS' });
  await assert.rejects(listInventoryCounts(db, { ...warehouse, role: 'buyer' }, { status: 'APPROVED' }), { code: 'INVENTORY_ACCESS_DENIED' });
  const approved = await listInventoryCounts(db, controller, { status: 'APPROVED' });
  assert.deepEqual(await exportInventoryCounts(db, controller, { status: 'APPROVED' }),
    { schemaVersion: 1, filters: { status: 'APPROVED' }, counts: approved, truncated: false });
  assert.deepEqual(await exportInventoryCounts(db, warehouse),
    { schemaVersion: 1, filters: { status: null }, counts: latest, truncated: true });
  assert.deepEqual(await exportInventoryCounts(db, other, { status: 'APPROVED' }),
    { schemaVersion: 1, filters: { status: 'APPROVED' }, counts: [], truncated: false });
  const exactSelection = { status: 'APPROVED', sku: ` ${sku} `, countId: opened.id.toUpperCase(), result: 'SHORTAGE' };
  assert.deepEqual(await listInventoryCounts(db, controller, exactSelection), approved);
  assert.deepEqual(await exportInventoryCounts(db, controller, exactSelection), {
    schemaVersion: 1, filters: { ...exactSelection, sku, countId: opened.id }, counts: approved, truncated: false,
  });
  assert.deepEqual(await listInventoryCounts(db, other, exactSelection), []);
  assert.deepEqual(await listInventoryCounts(db, controller, { ...exactSelection, sku: 'CX' }), []);
  assert.deepEqual((await listInventoryCounts(db, controller, { sku, result: 'SURPLUS' })).map(row => row.id), [stale.id]);
  assert.deepEqual((await listInventoryCounts(db, controller, { sku, result: 'UNCOUNTED' })).map(row => row.id), latest.map(row => row.id));
  await action(controller, stale.id, 'reject', { reason: 'Nova contagem após o movimento' });
  const matching = await open();
  await action(warehouse, matching.id, 'submit', { quantity: 7 });
  assert.deepEqual((await listInventoryCounts(db, controller, { sku, result: 'MATCH' })).map(row => row.id), [matching.id]);
  await assert.rejects(listInventoryCounts(db, controller, { countId: `${opened.id}\n` }), { code: 'INVALID_INVENTORY_COUNT_FILTER_ID' });
  await assert.rejects(listInventoryCounts(db, controller, { result: 'WRONG' }), { code: 'INVALID_INVENTORY_COUNT_RESULT' });
  await assert.rejects(exportInventoryCounts(db, controller, { status: 'UNKNOWN' }), { code: 'INVALID_INVENTORY_COUNT_STATUS' });
  await assert.rejects(exportInventoryCounts(db, { ...warehouse, role: 'buyer' }), { code: 'INVENTORY_ACCESS_DENIED' });
  await db.query(`UPDATE erp_inventory_count count SET opened_at = fixture.date::timestamptz FROM
    (VALUES ($1::uuid, '2007-12-20T00:00:00Z'), ($2::uuid, '2007-12-20T23:59:59.999999Z'),
      ($3::uuid, '2007-12-21T00:00:00Z')) fixture(id, date) WHERE count.id = fixture.id`, [opened.id, low.id, stale.id]);
  const pageSelection = { sku, openedFrom: '2007-12-20', openedTo: '2007-12-20', limit: '1' };
  const firstPage = await listInventoryCountPage(db, controller, pageSelection);
  assert.equal(firstPage.total, '2');
  assert.equal(firstPage.nextCursor, low.id);
  assert.deepEqual(firstPage.counts.map(row => row.id), [low.id]);
  const nextPage = await listInventoryCountPage(db, controller, { ...pageSelection, cursor: firstPage.nextCursor });
  assert.deepEqual(nextPage.counts.map(row => row.id), [opened.id]);
  assert.deepEqual([nextPage.total, nextPage.nextCursor, nextPage.truncated], ['2', null, false]);
  assert.deepEqual(await exportInventoryCounts(db, controller, { ...pageSelection, cursor: low.id.toUpperCase() }), {
    schemaVersion: 1, filters: { status: null, ...pageSelection, limit: 1, cursor: low.id }, ...nextPage,
  });
  assert.deepEqual(await listInventoryCountPage(db, other, pageSelection), { counts: [], truncated: false, total: '0', nextCursor: null });
  await assert.rejects(listInventoryCountPage(db, other, { ...pageSelection, cursor: low.id }), { code: 'INVALID_INVENTORY_COUNT_CURSOR' });
  await assert.rejects(listInventoryCountPage(null, controller, { openedFrom: '2007-02-29' }), { code: 'INVALID_INVENTORY_COUNT_DATES' });
  await assert.rejects(listInventoryCountPage(null, controller, { limit: '101' }), { code: 'INVALID_INVENTORY_COUNT_LIMIT' });
});
