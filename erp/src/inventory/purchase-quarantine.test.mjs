import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createPurchaseStore, migrate, transaction } from '../platform/store.mjs';
import { listStock, moveStock } from '../platform/stock.mjs';
import { createPurchaseQuarantine, listPurchaseQuarantineCandidates, listPurchaseQuarantineSuppliers, listPurchaseQuarantines, releasePurchaseQuarantine } from './purchase-quarantine.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('retém somente saldo livre de recebimento, protege estorno e libera com revisão independente', { skip: !url }, async t => {
  const schema = `erp_quarantine_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  const actor = role => ({ companyId: 'horizonte', branchId: 'horizonte-sp', id: `${role}-inspection-test`, role });
  const inspector = actor('quality_inspector');
  const manager = actor('quality_manager');
  const warehouse = actor('warehouse');
  const outsider = { ...inspector, branchId: 'horizonte-mg' };
  const purchases = createPurchaseStore(pool);
  const run = (role, action, payload, id) => purchases.mutate({ actor: actor(role), id, action, payload, key: randomUUID() });
  const { id } = await run('requester', 'create', { supplier: 'Fornecedor sintético', items: [{ sku: 'CAIXA', quantity: 10, unitPriceMinor: 500 }] });
  await run('requester', 'submit', {}, id);
  await run('approver', 'approve', {}, id);
  await run('warehouse', 'receive', { receiptId: 'REC-01', items: [{ sku: 'CAIXA', quantity: 10 }] }, id);
  await transaction(pool, db => moveStock(db, warehouse, 'test', randomUUID(), new Map([['CAIXA', { onHand: 10, reserved: 0 }]])));

  const { receipts } = await listPurchaseQuarantineCandidates(pool, inspector);
  assert.deepEqual(receipts.map(({ purchaseId, receiptId, items }) => ({ purchaseId, receiptId, items })), [
    { purchaseId: id, receiptId: 'REC-01', items: [{ sku: 'CAIXA', quantity: 10 }] },
  ]);
  assert.deepEqual(await listPurchaseQuarantineCandidates(pool, outsider), { receipts: [], truncated: false });
  const input = { receiptId: 'REC-01', sku: 'CAIXA', quantity: 7, evidenceReference: 'INSPECAO-01', reason: 'Inspeção física' };
  const create = (actor, payload = input) => transaction(pool, db => createPurchaseQuarantine(db, actor, id, payload));
  await assert.rejects(create(warehouse), { code: 'PURCHASE_QUARANTINE_ACCESS_DENIED' });
  await assert.rejects(create(outsider), { code: 'PURCHASE_NOT_FOUND' });
  await assert.rejects(create(inspector, { ...input, receiptId: 'NAO-EXISTE' }), { code: 'PURCHASE_QUARANTINE_RECEIPT_REQUIRED' });
  const concurrent = await Promise.allSettled([create(inspector), create(inspector)]);
  const hold = concurrent.find(result => result.status === 'fulfilled').value;
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'PURCHASE_QUARANTINE_RECEIPT_LIMIT');
  assert.deepEqual(await listPurchaseQuarantineSuppliers(pool, inspector), {
    branchId: inspector.branchId, suppliers: [{ supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA',
      heldQuantity: '7', releasedQuantity: '0', oldestOpenAt: hold.createdAt, oldestOpenDays: 0 }], truncated: false,
  });
  assert.deepEqual(await listPurchaseQuarantineSuppliers(pool, outsider), {
    branchId: outsider.branchId, suppliers: [], truncated: false,
  });
  await assert.rejects(listPurchaseQuarantineSuppliers(pool, actor('requester')), { code: 'PURCHASE_QUARANTINE_ACCESS_DENIED' });
  assert.deepEqual(await listStock(pool, warehouse, { includeLotStock: true }), [{ sku: 'CAIXA', onHand: 20, reserved: 0, lotTracked: 7 }]);
  await assert.rejects(transaction(pool, db => moveStock(db, warehouse, 'test', randomUUID(), new Map([['CAIXA', { onHand: 0, reserved: 14 }]]))),
    { code: 'TRACKED_LOT_STOCK_CONFLICT' });
  const reverse = () => run('controller', 'reverse', { type: 'receipt', id: 'REC-01', reason: 'Tentativa de estorno' }, id);
  await assert.rejects(reverse(), { code: 'PURCHASE_RECEIPT_QUARANTINED' });
  const release = actor => transaction(pool, db => releasePurchaseQuarantine(db, actor, id, hold.id, { reason: 'Inspeção concluída' }));
  await assert.rejects(release({ ...manager, id: inspector.id }), { code: 'PURCHASE_QUARANTINE_SEGREGATION' });
  const released = await Promise.allSettled([release(manager), release(manager)]);
  assert.equal(released.find(result => result.status === 'fulfilled').value.status, 'RELEASED');
  assert.equal(released.find(result => result.status === 'rejected').reason.code, 'PURCHASE_QUARANTINE_ALREADY_RELEASED');
  assert.equal((await listPurchaseQuarantines(pool, manager, id)).holds[0].releasedBy, manager.id);
  await assert.rejects(pool.query('DELETE FROM erp_purchase_quarantine_release WHERE hold_id = $1', [hold.id]));
  assert.equal((await reverse()).receipts[0].status, 'REVERSED');
  assert.deepEqual((await listPurchaseQuarantineSuppliers(pool, manager)).suppliers, [{
    supplierId: null, supplierName: 'Fornecedor sintético', sku: 'CAIXA', heldQuantity: '0', releasedQuantity: '7',
    oldestOpenAt: null, oldestOpenDays: null,
  }]);
  assert.deepEqual(await listStock(pool, warehouse, { includeLotStock: true }), [{ sku: 'CAIXA', onHand: 10, reserved: 0 }]);
});
