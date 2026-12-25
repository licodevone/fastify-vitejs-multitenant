import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { exportPartnerRegistry, exportProductRegistry, listPartners, listProducts } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

async function setupCatalog(t) {
  const schema = `erp_catalog_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './005-master-data.sql', './008-partner-tax-country.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query("INSERT INTO erp_company VALUES ('co', 'Empresa'), ('other', 'Outra empresa')");
  return db;
}

test('exporta a página do cadastro de produtos com o mesmo cursor e escopo da empresa', { skip: !url }, async t => {
  const db = await setupCatalog(t);
  await db.query(`
    INSERT INTO erp_product (company_id, sku, name, unit, active, version)
    SELECT 'co', 'ITEM-' || lpad(i::text, 3, '0'), 'Produto ' || i, 'UN', i <> 101, 2
    FROM generate_series(1, 101) AS items(i);
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('other', 'ITEM-001', 'Outro produto', 'UN');
  `);
  const actor = { companyId: 'co' };
  const initial = await listProducts(db, actor);
  assert.equal(initial.products.length, 100);
  assert.equal(initial.nextCursor, 'ITEM-100');
  assert.deepEqual(await exportProductRegistry(db, actor), { schemaVersion: 1, filters: { cursor: null }, ...initial });

  const cursor = initial.nextCursor;
  const final = await listProducts(db, actor, cursor);
  assert.deepEqual(final, {
    products: [{ sku: 'ITEM-101', name: 'Produto 101', unit: 'UN', active: false, version: 2 }],
    nextCursor: null,
  });
  assert.deepEqual(await exportProductRegistry(db, actor, { cursor }), { schemaVersion: 1, filters: { cursor }, ...final });
  assert.equal((await exportProductRegistry(db, { companyId: 'other' })).products[0].name, 'Outro produto');
  await assert.rejects(exportProductRegistry(db, actor, { cursor: 'inválido' }), { code: 'INVALID_SKU' });
});

test('exporta apenas metadados da página de parceiros no escopo da empresa', { skip: !url }, async t => {
  const db = await setupCatalog(t);
  await db.query(`
    INSERT INTO erp_partner (id, company_id, name, tax_id, tax_country, kind, active, version)
    SELECT ('a0000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
      'co', 'Parceiro ' || i, lpad(i::text, 9, '0'), 'PT', 'supplier', i <> 101, 2
    FROM generate_series(1, 101) AS partners(i);
    INSERT INTO erp_partner (id, company_id, name, tax_id, kind)
    VALUES ('f0000000-0000-4000-8000-000000000001', 'other', 'Outro parceiro', '00000000000001', 'customer');
  `);
  const actor = { companyId: 'co' };
  const first = await listPartners(db, actor);
  assert.equal(first.partners.length, 100);
  assert.equal(first.nextCursor, 'a0000000-0000-4000-8000-000000000100');
  assert.equal(first.partners[0].name, 'Parceiro 1');
  assert.equal(first.partners[0].taxId, '000000001');
  assert.deepEqual(await exportPartnerRegistry(db, actor), {
    schemaVersion: 1, filters: { cursor: null }, nextCursor: first.nextCursor,
    partners: first.partners.map(({ id, taxCountry, kind, active, version }) => ({ id, taxCountry, kind, active, version })),
  });

  assert.deepEqual(await exportPartnerRegistry(db, actor, { cursor: first.nextCursor.toUpperCase() }), {
    schemaVersion: 1, filters: { cursor: first.nextCursor }, nextCursor: null,
    partners: [{ id: 'a0000000-0000-4000-8000-000000000101', taxCountry: 'PT', kind: 'supplier', active: false, version: 2 }],
  });
  assert.deepEqual((await exportPartnerRegistry(db, { companyId: 'other' })).partners,
    [{ id: 'f0000000-0000-4000-8000-000000000001', taxCountry: 'BR', kind: 'customer', active: true, version: 1 }]);
  await assert.rejects(exportPartnerRegistry(db, actor, { cursor: 'inválido' }), { code: 'INVALID_CURSOR' });
});
