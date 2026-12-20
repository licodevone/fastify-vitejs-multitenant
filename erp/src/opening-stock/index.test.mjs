import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { listStock, moveStock, stockPosition } from '../platform/stock.mjs';
import { actOnOpeningStockBatch, createOpeningStockBatch, listOpeningStockBatches, previewOpeningStock } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('saldo inicial usa aprovação segregada e bloqueia posição com histórico mesmo que retornasse a zero', { skip: !url }, async t => {
  const schema = `erp_opening_stock_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../master-data/005-master-data.sql', './030-opening-stock.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');
    INSERT INTO erp_product (company_id, sku, name, unit)
    SELECT 'co', sku, sku, 'UN' FROM unnest(ARRAY['A','B','C','ZERO','OLD','INACTIVE']) AS sku;
    UPDATE erp_product SET active = false WHERE sku = 'INACTIVE';`);
  const warehouse = { companyId: 'co', branchId: 'main', id: 'warehouse', role: 'warehouse' };
  const controller = { ...warehouse, id: 'controller', role: 'controller' };
  const external = { ...controller, companyId: 'other' };
  const remote = { ...controller, branchId: 'other' };
  const payload = (reference, entries) => ({ reference, cutoffDate: '2026-12-20', entries });
  const line = (sku, quantity = 6) => ({ sku, quantity });
  const draft = (actor, fields) => transaction(db, client => createOpeningStockBatch(client, actor, fields));
  const decide = (actor, id, action = 'apply') => transaction(db, client =>
    actOnOpeningStockBatch(client, actor, id, action, { reason: 'Saldo físico conferido' }));
  const move = amount => transaction(db, client => moveStock(client, warehouse, 'fixture', randomUUID(),
    new Map([['OLD', { onHand: amount, reserved: 0 }]])));
  await move(1);
  await move(-1);
  await transaction(db, client => stockPosition(client, warehouse, 'ZERO'));

  const bad = payload('REPROVADO', [line('OLD'), line('INACTIVE'), line('A'), line('A'), line('B', 1.2)]);
  const report = await previewOpeningStock(db, warehouse, bad);
  assert.equal(report.ready, false);
  assert.deepEqual(report.rows.map(row => row.issues[0].code), [
    'OPENING_STOCK_ALREADY_EXISTS', 'OPENING_STOCK_PRODUCT_UNAVAILABLE', 'DUPLICATE_OPENING_STOCK_SKU',
    'DUPLICATE_OPENING_STOCK_SKU', 'INVALID_OPENING_STOCK_LINE',
  ]);
  await assert.rejects(draft(warehouse, bad), { code: 'OPENING_STOCK_ROWS_INVALID' });
  assert.deepEqual(await listOpeningStockBatches(db, warehouse), []);
  assert.deepEqual((await listStock(db, warehouse)).map(row => row.sku), ['OLD', 'ZERO']);
  const first = await draft(warehouse, payload('ORIGEM-A', [line('A'), line('ZERO')]));
  const second = await draft(warehouse, payload('ORIGEM-B', [line('B'), line('A')]));
  assert.deepEqual(await listOpeningStockBatches(db, remote), []);
  assert.deepEqual(await listOpeningStockBatches(db, external), []);
  await assert.rejects(decide(remote, first.id), { code: 'OPENING_STOCK_BATCH_NOT_FOUND' });
  await assert.rejects(decide({ ...warehouse, role: 'controller' }, first.id), { code: 'OPENING_STOCK_SEGREGATION' });
  const duplicate = await previewOpeningStock(db, controller, payload('origem-a', [line('C')]));
  assert.equal(duplicate.referenceConflict, true);
  assert.equal(duplicate.ready, false);
  await assert.rejects(draft(warehouse, payload('origem-a', [line('C')])), { code: 'DUPLICATE_OPENING_STOCK_REFERENCE' });
  const decisions = await Promise.allSettled([decide(controller, first.id), decide(controller, second.id)]);
  assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'OPENING_STOCK_ALREADY_EXISTS');
  const applied = decisions.find(result => result.status === 'fulfilled').value;
  const skipped = [first, second].find(batch => batch.id !== applied.id);
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.cutoffDate, '2026-12-20');
  assert.equal((await decide(controller, skipped.id, 'reject')).status, 'REJECTED');
  const { rows } = await db.query("SELECT source_id, sku, on_hand_delta FROM erp_stock_movement WHERE source_type = 'opening_stock' ORDER BY sku");
  assert.deepEqual(rows, [...applied.entries].sort((a, b) => a.sku.localeCompare(b.sku))
    .map(entry => ({ source_id: applied.id, sku: entry.sku, on_hand_delta: String(entry.quantity) })));
  const rolledBack = (await listStock(db, warehouse)).find(row => row.sku === skipped.entries.find(entry => entry.sku !== 'A').sku);
  assert.equal(rolledBack?.onHand ?? 0, 0);
});
