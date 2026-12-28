import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnBillOfMaterials, createBillOfMaterials, exportBillOfMaterialsRegistry,
  listActiveBillsOfMaterials, listBillOfMaterialsPage, listBillsOfMaterials } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('estrutura versionada separa empresas e funções e bloqueia ciclos incrementais e concorrentes', { skip: !url }, async t => {
  const schema = `erp_bom_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../master-data/005-master-data.sql', './010-bills-of-materials.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('company', 'Empresa'), ('other', 'Outra empresa');
    INSERT INTO erp_product (company_id, sku, name, unit)
    SELECT 'company', sku, sku, 'UN' FROM unnest(ARRAY['A','B','C','D','E','F','G']) AS sku;
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('other','EXTERNAL','Externo','UN');`);
  const planner = { companyId: 'company', branchId: 'sp', id: 'planner', role: 'manufacturing_planner' };
  const manager = { ...planner, id: 'manager', role: 'manufacturing_manager' };
  const external = { ...manager, companyId: 'other' };
  const draft = (sku, components) => transaction(db, client =>
    createBillOfMaterials(client, planner, { sku, components: components.map(component => ({ sku: component, quantity: 2 })) }));
  const decide = (id, action = 'activate', actor = manager) => transaction(db, client =>
    actOnBillOfMaterials(client, actor, id, action, { reason: 'Revisão técnica concluída' }));

  await assert.rejects(draft('A', ['EXTERNAL']), { code: 'BOM_PRODUCT_UNAVAILABLE' });
  await assert.rejects(draft('A', ['A']), { code: 'BOM_CYCLE' });
  await assert.rejects(draft('A', ['B', 'B']), { code: 'INVALID_BOM_COMPONENTS' });
  const first = await draft('A', ['B']);
  assert.equal(first.revision, 1);
  assert.equal(first.status, 'DRAFT');
  await assert.rejects(decide(first.id, 'activate', { ...manager, id: planner.id }), { code: 'BOM_SEGREGATION' });
  await assert.rejects(decide(first.id, 'activate', external), { code: 'BOM_NOT_FOUND' });
  assert.deepEqual(await listBillsOfMaterials(db, external), []);
  await decide(first.id);
  await decide((await draft('B', ['C'])).id);
  await assert.rejects(decide((await draft('C', ['A'])).id), { code: 'BOM_CYCLE' });

  const earlierDraft = await draft('A', ['C']);
  const latestDraft = await draft('A', ['D']);
  const active = await decide(latestDraft.id);
  assert.equal(active.revision, 3);
  assert.deepEqual(active.components, [{ sku: 'D', quantity: 2 }]);
  const historical = await listBillsOfMaterials(db, planner, { sku: 'A' });
  assert.deepEqual(historical.map(record => record.status), ['ACTIVE', 'DRAFT', 'RETIRED']);
  assert.deepEqual(historical[2].components, first.components);
  assert.deepEqual(await exportBillOfMaterialsRegistry(db, planner, { sku: 'A' }), {
    schemaVersion: 1, filters: { sku: 'A' }, bills: historical, truncated: false,
  });
  assert.deepEqual(await exportBillOfMaterialsRegistry(db, external), {
    schemaVersion: 1, filters: { sku: null }, bills: [], truncated: false,
  });
  await assert.rejects(exportBillOfMaterialsRegistry(db, { ...planner, role: 'requester' }), { code: 'MANUFACTURING_ACCESS_DENIED' });
  await assert.rejects(exportBillOfMaterialsRegistry(db, planner, { sku: '' }), { code: 'INVALID_BOM_SKU' });
  const componentFilter = { componentSku: 'C', limit: '1' };
  const componentPage = await listBillOfMaterialsPage(db, planner, componentFilter);
  assert.deepEqual(componentPage.bills.map(bill => bill.id), [earlierDraft.id]);
  assert.equal(componentPage.total, '2');
  assert.equal(componentPage.nextCursor, earlierDraft.id);
  const continuation = { ...componentFilter, cursor: componentPage.nextCursor };
  const nextComponentPage = await listBillOfMaterialsPage(db, planner, continuation);
  assert.deepEqual(nextComponentPage.bills.map(bill => [bill.sku, bill.status]), [['B', 'ACTIVE']]);
  assert.equal(nextComponentPage.total, '2');
  assert.equal(nextComponentPage.nextCursor, null);
  assert.deepEqual(await exportBillOfMaterialsRegistry(db, planner, continuation), {
    schemaVersion: 1, filters: { sku: null, componentSku: 'C', cursor: earlierDraft.id, limit: 1 }, ...nextComponentPage,
  });
  assert.deepEqual((await listBillOfMaterialsPage(db, planner, { ...componentFilter, sku: 'A', status: 'ACTIVE' })).bills, []);
  await assert.rejects(listBillOfMaterialsPage(db, external, continuation), { code: 'INVALID_BOM_CURSOR' });
  await assert.rejects(listBillOfMaterialsPage(null, planner, { status: 'ALL' }), { code: 'INVALID_BOM_STATUS' });
  await assert.rejects(decide(earlierDraft.id), { code: 'BOM_REVISION_SUPERSEDED' });
  await decide(active.id, 'retire');
  assert.equal((await listActiveBillsOfMaterials(db, manager)).some(record => record.sku === 'A'), false);

  const [e, f] = await Promise.all([draft('E', ['F']), draft('F', ['E'])]);
  const outcomes = await Promise.allSettled([decide(e.id), decide(f.id)]);
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(outcome => outcome.status === 'rejected').reason.code, 'BOM_CYCLE');
  const g = await draft('G', ['C']);
  await db.query(`UPDATE erp_product SET active = false WHERE company_id = 'company' AND sku = 'C'`);
  await assert.rejects(decide(g.id), { code: 'BOM_PRODUCT_UNAVAILABLE' });

  await db.query(`INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by)
    SELECT gen_random_uuid(), 'company', 'A', revision, 'DRAFT', 'planner'
    FROM generate_series(4, 101) AS revision`);
  const truncated = await exportBillOfMaterialsRegistry(db, planner, { sku: 'A' });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.bills.length, 100);
  assert.equal(truncated.bills[0].revision, 101);
  assert.equal(truncated.bills.at(-1).revision, 2);
  assert.equal((await exportBillOfMaterialsRegistry(db, planner, { sku: 'B' })).truncated, false);
  await t.test('reconstitui vigência e decisões ao fim da data em UTC', async () => {
    await db.query(`UPDATE erp_bill_of_materials bill SET created_at = events.created, activated_at = events.activated,
      retired_at = events.retired FROM (VALUES
        ($1::uuid, '2000-01-01'::timestamptz, '2000-01-01T23:59:59.999999Z'::timestamptz, '2000-01-02T00:00:00Z'::timestamptz),
        ($2::uuid, '2000-01-01T23:00:00Z'::timestamptz, NULL, NULL),
        ($3::uuid, '2000-01-01T23:30:00Z'::timestamptz, '2000-01-02T00:00:00Z'::timestamptz, '2000-01-03T00:00:00Z'::timestamptz)
      ) events(id, created, activated, retired) WHERE bill.id = events.id`, [first.id, earlierDraft.id, active.id]);
    const selection = { sku: 'A', asOf: '2000-01-01', limit: '1' };
    const page = await listBillOfMaterialsPage(db, planner, selection);
    assert.equal(page.total, '3');
    assert.equal(page.nextCursor, active.id);
    assert.deepEqual(page.bills.map(row => [row.id, row.status, row.activatedBy, row.activationReason, row.retiredBy]),
      [[active.id, 'DRAFT', null, null, null]]);
    const dayOneActive = await listBillOfMaterialsPage(db, planner, { ...selection, status: 'ACTIVE', componentSku: 'B' });
    assert.equal(dayOneActive.total, '1');
    assert.deepEqual(dayOneActive.bills.map(row => [row.id, row.status, row.activatedBy, row.retiredAt, row.retirementReason]),
      [[first.id, 'ACTIVE', manager.id, null, null]]);
    assert.deepEqual((await listActiveBillsOfMaterials(db, planner, { asOf: selection.asOf })).find(row => row.sku === 'A'),
      dayOneActive.bills[0]);
    const next = await listBillOfMaterialsPage(db, planner, { ...selection, cursor: page.nextCursor });
    assert.equal(next.bills[0].id, earlierDraft.id);
    assert.deepEqual(await exportBillOfMaterialsRegistry(db, planner, { ...selection, cursor: page.nextCursor }), {
      schemaVersion: 1, filters: { sku: 'A', asOf: selection.asOf, limit: 1, cursor: active.id }, ...next,
    });
    const dayTwo = await listBillOfMaterialsPage(db, planner, { ...selection, asOf: '2000-01-02', status: 'ACTIVE' });
    assert.equal(dayTwo.bills[0].id, active.id);
    assert.equal(dayTwo.bills[0].retiredBy, null);
    await assert.rejects(listBillOfMaterialsPage(db, planner, { ...selection, asOf: '1999-12-31', cursor: active.id }),
      { code: 'INVALID_BOM_CURSOR' });
    await assert.rejects(listBillOfMaterialsPage(null, planner, { ...selection, asOf: '2000-02-30' }), { code: 'INVALID_BOM_CUTOFF' });
  });
});
