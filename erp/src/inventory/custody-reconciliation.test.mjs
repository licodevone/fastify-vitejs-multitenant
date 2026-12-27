import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../platform/store.mjs';
import { exportCustodyReconciliation, listCustodyReconciliation } from './custody-reconciliation.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const destination = { companyId: 'horizonte', branchId: 'horizonte-mg', role: 'warehouse' };
const origin = { ...destination, branchId: 'horizonte-sp' };

test('conciliação de custódia confere o cursor e o perfil antes da consulta', async () => {
  const db = { query: () => assert.fail('consulta efetuada antes da validação') };
  await assert.rejects(listCustodyReconciliation(db, { ...destination, role: 'requester' }, { pagination: '1' }),
    { code: 'CUSTODY_RECONCILIATION_ACCESS_DENIED' });
  await assert.rejects(listCustodyReconciliation(db, destination, { cursor: '0|A|B' }),
    { code: 'INVALID_CUSTODY_RECONCILIATION_CURSOR' });
  await assert.rejects(listCustodyReconciliation(db, destination, { pagination: '0' }),
    { code: 'INVALID_CUSTODY_RECONCILIATION_PAGINATION' });
  await assert.rejects(listCustodyReconciliation(db, destination, { sku: 'AAA', details: '1', cursor: '0|AAA' }),
    { code: 'INVALID_CUSTODY_RECONCILIATION_DETAILS' });
});

test('conciliação de custódia pagina por situação e SKU com total e exportação de todo o recorte', { skip: !url }, async t => {
  const schema = `erp_custody_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);

  await db.query(`INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand)
    SELECT 'horizonte', 'horizonte-mg', 'SKU-' || lpad(n::text, 3, '0'), 10 FROM generate_series(1, 101) n
    UNION ALL SELECT 'horizonte', 'horizonte-sp', 'SKU-FORA', 10
    UNION ALL SELECT 'horizonte', 'horizonte-sp', 'AAA', 10
    UNION ALL SELECT 'horizonte', 'horizonte-mg', 'AAA', 10`);
  await db.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
    SELECT company_id, branch_id, sku, 'custody_lot_issue', gen_random_uuid(), -1, 0
    FROM erp_stock_position WHERE company_id = 'horizonte' AND sku LIKE 'SKU-%'`);

  await db.query(`INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('horizonte', 'AAA', 'Produto conferido', 'UN');
    INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by)
    VALUES ('10000000-0000-4000-8000-000000000001', 'horizonte', 'AAA', 1, 'DRAFT', 'planejador');
    INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status, created_by)
    VALUES ('20000000-0000-4000-8000-000000000001', 'horizonte', 'horizonte-sp', 'AAA',
      '10000000-0000-4000-8000-000000000001', 1, 1, 'DRAFT', 'planejador');
    INSERT INTO erp_production_report (id, company_id, order_id, quantity, reported_by, reason, lot_code, lot_branch_id, lot_sku)
    VALUES ('30000000-0000-4000-8000-000000000001', 'horizonte', '20000000-0000-4000-8000-000000000001',
      1, 'operador', 'Produção do teste', 'LOT-01', 'horizonte-sp', 'AAA');
    INSERT INTO erp_production_lot_stock (report_id, company_id, branch_id, sku, quantity)
    VALUES ('30000000-0000-4000-8000-000000000001', 'horizonte', 'horizonte-sp', 'AAA', 0);
    INSERT INTO erp_stock_transfer (id, company_id, origin_branch_id, destination_branch_id, reference, reason, items, created_by)
    VALUES ('40000000-0000-4000-8000-000000000001', 'horizonte', 'horizonte-sp', 'horizonte-mg', 'TRANS-01', 'Transferência do teste',
      '[{"sku":"AAA","lotCode":"LOT-01","quantity":1}]', 'expedidor');
    INSERT INTO erp_transferred_lot_dispatch (transfer_id, report_id, sku, lot_code, quantity)
    VALUES ('40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 'AAA', 'LOT-01', 1);
    WITH delivered AS (
      INSERT INTO erp_stock_transfer_receipt (transfer_id, items, reason, actor_id)
      VALUES ('40000000-0000-4000-8000-000000000001', '[{"sku":"AAA","lotCode":"LOT-01","quantity":1}]', 'Recebimento', 'estoque')
      RETURNING id, transfer_id
    ) INSERT INTO erp_transferred_lot_custody (receipt_id, transfer_id, company_id, branch_id, sku, lot_code, quantity)
    SELECT id, transfer_id, 'horizonte', 'horizonte-mg', 'AAA', 'LOT-01', 1 FROM delivered`);

  const selection = { pagination: '1', limit: 100 };
  const first = await listCustodyReconciliation(db, destination, selection);
  assert.equal(first.filteredCount, '102');
  assert.equal(first.rows.length, 100);
  assert.equal(first.rows[0].sku, 'SKU-001');
  assert.equal(first.nextCursor, '0|SKU-100');
  assert.ok(first.rows.every(row => row.issues.includes('MOVEMENT_MISMATCH')));
  const cursor = { ...selection, cursor: first.nextCursor, limit: 1 };
  const second = await listCustodyReconciliation(db, destination, cursor);
  assert.deepEqual(second.rows.map(row => row.sku), ['SKU-101']);
  assert.equal(second.filteredCount, first.filteredCount);
  assert.deepEqual(await exportCustodyReconciliation(db, destination, cursor), {
    schemaVersion: 1, ...second, filters: { sku: null, ...cursor },
  });
  const last = await listCustodyReconciliation(db, destination, { ...selection, cursor: second.nextCursor });
  assert.deepEqual(last.rows.map(row => [row.sku, row.issues]), [['AAA', []]]);
  assert.equal(last.nextCursor, null);
  const filtered = await listCustodyReconciliation(db, destination,
    { ...selection, issue: 'MOVEMENT_MISMATCH', cursor: second.nextCursor });
  assert.deepEqual(filtered, { rows: [], truncated: false, filteredCount: '101', nextCursor: null });
  const summarized = await listCustodyReconciliation(db, destination, { ...selection, summary: '1' });
  assert.deepEqual(summarized.summary, { matched: '1', divergent: '101', byIssue: [{ issue: 'MOVEMENT_MISMATCH', count: '101' }] });
  const tailSelection = { ...selection, issue: 'MOVEMENT_MISMATCH', cursor: second.nextCursor, summary: '1' };
  const summarizedTail = await exportCustodyReconciliation(db, destination, tailSelection);
  assert.deepEqual(summarizedTail.rows, []);
  assert.deepEqual(summarizedTail.summary, { matched: '0', divergent: '101', byIssue: [{ issue: 'MOVEMENT_MISMATCH', count: '101' }] });
  assert.equal(summarizedTail.filters.summary, '1');
  await assert.rejects(listCustodyReconciliation(null, destination, { summary: '0' }), { code: 'INVALID_CUSTODY_RECONCILIATION_SUMMARY' });
  const otherBranch = await listCustodyReconciliation(db, origin, selection);
  assert.equal(otherBranch.filteredCount, '1');
  assert.deepEqual(otherBranch.rows.map(row => row.sku), ['SKU-FORA']);
  const legacy = await listCustodyReconciliation(db, destination, { sku: 'SKU-001', details: '1' });
  assert.deepEqual(Object.keys(legacy), ['rows', 'truncated', 'evidence']);
  assert.equal(legacy.evidence.movements.entries.length, 1);
});
