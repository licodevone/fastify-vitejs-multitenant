import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { exportProductRegistry, listProducts } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('exporta a página do cadastro de produtos com o mesmo cursor e escopo da empresa', { skip: !url }, async t => {
  const schema = `erp_products_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './005-master-data.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`
    INSERT INTO erp_company VALUES ('co', 'Empresa'), ('other', 'Outra empresa');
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
