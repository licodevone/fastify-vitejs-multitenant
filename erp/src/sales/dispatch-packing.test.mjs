import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { exportDispatchPacking, listDispatchPacking } from './dispatch-packing.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('conferência pré-despacho pagina por data e UUID e exporta o total de todo o recorte', { skip: !url }, async t => {
  const schema = `erp_dispatch_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query('ALTER TABLE erp_sales_order ADD UNIQUE (company_id, branch_id, id)');
  await db.query(await readFile(new URL('./083-dispatch-packing.sql', import.meta.url), 'utf8'));
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG');`);
  const saleId = randomUUID();
  const otherSaleId = randomUUID();
  const otherCursor = randomUUID();
  await db.query(`INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot)
    VALUES ($1,'co','main','{"shipments":[]}'), ($2,'co','other','{"shipments":[]}')`, [saleId, otherSaleId]);
  await db.query(`INSERT INTO erp_dispatch_packing
    (id, company_id, branch_id, sale_id, shipment_id, reference, reason, items, created_by, created_at)
    SELECT ('11111111-2222-4333-8444-' || lpad(number::text, 12, '0'))::uuid, 'co', 'main', $1::uuid,
      'ENV-' || number, 'Conferência ' || number, 'Confirmada',
      CASE WHEN number % 2 = 0 THEN '[{"sku":"A","lotCode":"L-1"},{"sku":"B","lotCode":"L-2"}]'::jsonb
        ELSE '[{"sku":"A","lotCode":"L-2"},{"sku":"B","lotCode":"L-1"}]'::jsonb END,
      'warehouse', '2026-03-01T10:45:00.000001Z'
    FROM generate_series(1, 101) number
    UNION ALL SELECT $2, 'co', 'other', $3::uuid, 'ENV-OUTRO', 'Conferência remota', 'Confirmada', '[{}]', 'warehouse', now()`,
  [saleId, otherCursor, otherSaleId]);
  const actor = { id: 'warehouse', companyId: 'co', branchId: 'main', role: 'warehouse' };
  const selection = { status: 'VERIFIED', reference: 'conferência', limit: 100 };
  const first = await listDispatchPacking(db, actor, saleId, selection);
  assert.equal(first.filteredCount, '101');
  assert.equal(first.plans.length, 100);
  assert.equal(first.nextCursor, first.plans.at(-1).id);
  assert.equal(first.plans[0].shipmentId, 'ENV-101');
  const itemSelection = { sku: ' A ', lotCode: 'l-1', limit: 1 };
  const firstItemPage = await listDispatchPacking(db, actor, saleId, itemSelection);
  assert.equal(firstItemPage.filteredCount, '50');
  assert.equal(firstItemPage.plans[0].shipmentId, 'ENV-100');
  assert.deepEqual(firstItemPage.plans[0].items, [{ sku: 'A', lotCode: 'L-1' }, { sku: 'B', lotCode: 'L-2' }]);
  const nextItemFilters = { ...itemSelection, cursor: firstItemPage.nextCursor };
  const nextItemPage = await listDispatchPacking(db, actor, saleId, nextItemFilters);
  assert.equal(nextItemPage.filteredCount, '50');
  assert.equal(nextItemPage.plans[0].shipmentId, 'ENV-98');
  assert.deepEqual(await exportDispatchPacking(db, actor, saleId, nextItemFilters), {
    schemaVersion: 1, saleId, filters: { ...nextItemFilters, sku: 'A', lotCode: 'L-1' }, ...nextItemPage,
  });
  await assert.rejects(listDispatchPacking(db, actor, saleId, { ...itemSelection, cursor: first.plans[0].id }),
    { code: 'INVALID_DISPATCH_PACKING_CURSOR' });
  await db.query('UPDATE erp_sales_order SET snapshot = $2 WHERE id = $1', [saleId,
    { shipments: [{ id: first.plans.at(-1).shipmentId, dispatchPackingId: first.nextCursor, occurredAt: '2026-03-02T00:00:00Z' }] }]);
  const nextFilters = { ...selection, cursor: first.nextCursor.toUpperCase() };
  const second = await listDispatchPacking(db, actor, saleId, nextFilters);
  assert.equal(second.filteredCount, '100');
  assert.equal(second.nextCursor, null);
  assert.deepEqual(second.plans.map(row => row.shipmentId), ['ENV-1']);
  assert.deepEqual(await exportDispatchPacking(db, actor, saleId, nextFilters), {
    schemaVersion: 1, saleId, filters: { ...selection, cursor: first.nextCursor }, ...second,
  });
  assert.deepEqual(await listDispatchPacking(db, actor, saleId, { ...selection, cursor: second.plans[0].id }),
    { plans: [], filteredCount: '100', truncated: false, nextCursor: null });
  await assert.rejects(listDispatchPacking(db, actor, saleId, { ...selection, cursor: otherCursor }),
    { code: 'INVALID_DISPATCH_PACKING_CURSOR' });
  await assert.rejects(listDispatchPacking(db, actor, otherSaleId, selection), { code: 'DISPATCH_PACKING_SALE_NOT_FOUND' });
  await assert.rejects(listDispatchPacking(db, actor, saleId, { limit: 101 }), { code: 'INVALID_DISPATCH_PACKING_LIMIT' });

  const cancelled = first.plans[0];
  await db.query(`UPDATE erp_dispatch_packing SET cancelled_by = 'warehouse', cancelled_at = '2026-03-02T00:00:00Z',
    cancel_reason = 'Troca de embalagem' WHERE id = $1`, [cancelled.id]);
  await db.query(`INSERT INTO erp_dispatch_packing
    (id, company_id, branch_id, sale_id, shipment_id, reference, reason, items, created_by, created_at)
    VALUES ($1, 'co', 'main', $2, 'ENV-102', 'Conferência 102', 'Confirmada', '[{}]', 'warehouse', '2026-03-02T00:00:00Z')`,
  [randomUUID(), saleId]);
  const pastSelection = { ...selection, asOf: '2026-03-01' };
  assert.deepEqual(await listDispatchPacking(db, actor, saleId, pastSelection), first);
  assert.deepEqual(await exportDispatchPacking(db, actor, saleId, pastSelection), {
    schemaVersion: 1, saleId, filters: pastSelection, ...first,
  });
  const later = await listDispatchPacking(db, actor, saleId, { asOf: '2026-03-02', status: 'CANCELLED' });
  assert.deepEqual(later.plans.map(plan => [plan.id, plan.status, plan.cancelReason]),
    [[cancelled.id, 'CANCELLED', 'Troca de embalagem']]);
  assert.deepEqual((await listDispatchPacking(db, actor, saleId, { asOf: '2026-03-02', status: 'SHIPPED' })).plans.map(plan => plan.id),
    [first.nextCursor]);
  await assert.rejects(listDispatchPacking(db, actor, saleId, { asOf: '2026-02-30' }), { code: 'INVALID_DISPATCH_PACKING_CUTOFF' });
});
