import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createPurchaseStore } from '../platform/store.mjs';
import { summarizePurchaseReceipts } from './receipt-review.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('conferência de recebimentos preserva quantidades exatas e a evidência da compra no escopo da filial', { skip: !testUrl }, async t => {
  const schema = `erp_receipt_review_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  await db.query(await readFile(new URL('../platform/001-initial.sql', import.meta.url), 'utf8'));
  await db.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'); INSERT INTO erp_branch VALUES ('a', 'sp', 'Filial SP', 'BR-SP'), ('a', 'mg', 'Filial MG', 'BR-MG')");

  const id = randomUUID();
  const actor = { companyId: 'a', branchId: 'sp' };
  const occurredAt = '2026-12-01T10:00:00.000Z';
  const reversedAt = '2026-12-02T10:00:00.000Z';
  const largeQuantity = 5_000_000_000_000_000;
  const line = (sku, quantity) => ({ sku, quantity });
  const purchase = { id, items: [line('A', largeQuantity), line('B', 2), line('C', 1)], receipts: [
    { id: 'R-1', status: 'REVERSED', occurredAt, reversal: { occurredAt: reversedAt }, items: [line('A', largeQuantity)] },
    { id: 'R-2', status: 'REVERSED', occurredAt, items: [line('A', largeQuantity)] },
    { id: 'R-3', status: 'RECORDED', occurredAt, items: [line('A', 3), line('B', 2)] },
  ] };
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)', [id, actor.companyId, actor.branchId, purchase]);
  const purchases = createPurchaseStore(db);
  const snapshot = await purchases.get(actor, id);
  const review = summarizePurchaseReceipts(snapshot);
  assert.deepEqual(review.items, [
    { sku: 'A', orderedQuantity: '5000000000000000', receivedQuantity: '3', reversedQuantity: '10000000000000000', pendingQuantity: '4999999999999997' },
    { sku: 'B', orderedQuantity: '2', receivedQuantity: '2', reversedQuantity: '0', pendingQuantity: '0' },
    { sku: 'C', orderedQuantity: '1', receivedQuantity: '0', reversedQuantity: '0', pendingQuantity: '1' },
  ]);
  assert.deepEqual(review.receipts[0], { id: 'R-1', status: 'REVERSED', occurredAt, reversedAt, items: [line('A', '5000000000000000')] });
  assert.equal(review.receipts[1].reversedAt, null);
  assert.deepEqual(snapshot, purchase);
  assert.deepEqual(await purchases.get(actor, id), purchase);
  await assert.rejects(purchases.get({ ...actor, branchId: 'mg' }, id), { code: 'PURCHASE_NOT_FOUND' });
});
