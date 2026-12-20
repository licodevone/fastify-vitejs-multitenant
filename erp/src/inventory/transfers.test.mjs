import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { listStock, moveStock } from '../platform/stock.mjs';
import { transaction } from '../platform/store.mjs';
import { actOnStockTransfer, createStockTransfer, listStockTransfers } from './transfers.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('transferência baixa na origem e recebe no destino uma única vez sob concorrência', { skip: !url }, async t => {
  const schema = `erp_stock_transfer_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../master-data/005-master-data.sql',
    './073-stock-transfers.sql']) await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('outside','Fora');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','target','Filial','BR-MG'),
      ('co','other','Outro','BR-RJ'), ('outside','external','Outra empresa','BR-PR');
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('co','A','A','UN'), ('co','B','B','UN');`);
  const main = { companyId: 'co', branchId: 'main', id: 'origin-user', role: 'warehouse' };
  const target = { ...main, branchId: 'target', id: 'target-user' };
  const outside = { ...main, companyId: 'outside', branchId: 'external' };
  const other = { ...main, branchId: 'other' };
  const controller = { ...main, role: 'controller' };
  const reason = 'Conferência no piloto';
  const create = (input = {}) => transaction(db, client => createStockTransfer(client, main, {
    destinationBranchId: 'target', reference: 'TRANS-01', reason, items: [{ sku: 'A', quantity: 2 }], ...input,
  }));
  const act = (actor, id, action) => transaction(db, client => actOnStockTransfer(client, actor, id, { action, reason }));
  const count = (actor, sku) => listStock(db, actor).then(rows => rows.find(row => row.sku === sku)?.onHand ?? 0);
  await transaction(db, client => moveStock(client, main, 'fixture', randomUUID(), new Map([['A', { onHand: 5, reserved: 1 }]])));

  await assert.rejects(create({ destinationBranchId: 'external' }), { code: 'STOCK_TRANSFER_DESTINATION_NOT_FOUND' });
  await assert.rejects(create({ items: [{ sku: 'A', quantity: 1 }, { sku: 'a', quantity: 1 }] }), { code: 'INVALID_STOCK_TRANSFER_ITEMS' });
  assert.deepEqual((await listStockTransfers(db, controller)).branches.map(row => row.id), ['target', 'other']);
  const order = await create();
  assert.equal(order.status, 'DRAFT');
  assert.equal(await count(main, 'A'), 5);
  assert.deepEqual((await listStockTransfers(db, target)).transfers, []);
  await assert.rejects(create({ reference: 'trans-01' }), { code: 'STOCK_TRANSFER_DUPLICATE_REFERENCE' });
  await assert.rejects(act(target, order.id, 'receive'), { code: 'STOCK_TRANSFER_NOT_FOUND' });
  await assert.rejects(act(outside, order.id, 'dispatch'), { code: 'STOCK_TRANSFER_NOT_FOUND' });
  await assert.rejects(act(controller, order.id, 'dispatch'), { code: 'STOCK_TRANSFER_ACCESS_DENIED' });

  const rollback = await create({ reference: 'SEM-SALDO', items: [{ sku: 'A', quantity: 1 }, { sku: 'B', quantity: 1 }] });
  await assert.rejects(act(main, rollback.id, 'dispatch'), { code: 'STOCK_CONFLICT' });
  assert.equal(await count(main, 'A'), 5);
  assert.equal((await act(main, rollback.id, 'cancel')).status, 'CANCELLED');

  const attempts = await Promise.allSettled([act(main, order.id, 'dispatch'), act(main, order.id, 'dispatch')]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'STOCK_TRANSFER_STATE');
  assert.equal(await count(main, 'A'), 3);
  assert.equal(await count(target, 'A'), 0);
  assert.equal((await listStockTransfers(db, target)).transfers[0].status, 'IN_TRANSIT');
  assert.deepEqual((await listStockTransfers(db, other)).transfers, []);
  await assert.rejects(act(main, order.id, 'receive'), { code: 'STOCK_TRANSFER_WRONG_BRANCH' });
  await assert.rejects(act({ ...target, id: main.id }, order.id, 'receive'), { code: 'STOCK_TRANSFER_SEGREGATION' });
  const receipts = await Promise.allSettled([act(target, order.id, 'receive'), act(target, order.id, 'receive')]);
  assert.equal(receipts.filter(result => result.status === 'fulfilled').length, 1);
  const received = receipts.find(result => result.status === 'fulfilled').value;
  assert.equal(received.status, 'RECEIVED');
  assert.deepEqual(received.history.map(event => [event.action, event.actorId]), [['dispatch', main.id], ['receive', target.id]]);
  assert.equal(await count(target, 'A'), 2);
  const moves = await db.query(`SELECT branch_id, on_hand_delta, reserved_delta FROM erp_stock_movement
    WHERE source_type = 'transfer' AND source_id = $1 ORDER BY id`, [order.id]);
  assert.deepEqual(moves.rows, [{ branch_id: 'main', on_hand_delta: '-2', reserved_delta: '0' },
    { branch_id: 'target', on_hand_delta: '2', reserved_delta: '0' }]);
  await assert.rejects(db.query('DELETE FROM erp_stock_transfer_event WHERE transfer_id = $1', [order.id]), { code: 'P7301' });
});
