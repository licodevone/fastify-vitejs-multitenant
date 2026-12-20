import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createProduct } from '../master-data/index.mjs';
import { applyMasterImport, previewMasterImport } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { id: 'analyst-1', role: 'master_data', companyId: 'a', branchId: 'sp' };
const supplier = { name: 'Fornecedor de teste', taxId: '04.252.011/0001-10', kind: 'supplier' };
const product = (sku) => ({ sku, name: 'Produto de teste', unit: 'UN' });

async function withTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function fixtures(t) {
  const schema = `master_migration_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const pool = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const path of ['../platform/001-initial.sql', '../master-data/005-master-data.sql', '../master-data/008-partner-tax-country.sql']) {
    await pool.query(await readFile(new URL(path, import.meta.url), 'utf8'));
  }
  await pool.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'), ('b', 'Empresa B')");
  return pool;
}

test('nega a importação sem o perfil e valida o limite total antes de consultar o banco', async () => {
  await assert.rejects(previewMasterImport(null, { ...actor, role: 'requester' }, { partners: [supplier] }),
    { statusCode: 403, code: 'MASTER_DATA_ACCESS_DENIED' });
  await assert.rejects(previewMasterImport(null, actor, { partners: [supplier], products: Array(100).fill(product('A')) }),
    { statusCode: 400, code: 'INVALID_MASTER_IMPORT_SIZE' });
  await assert.rejects(previewMasterImport(null, actor, { companyId: 'b', products: [product('A')] }),
    { statusCode: 400, code: 'INVALID_MASTER_IMPORT' });
});

test('prévia sem efeitos, posição dos erros, duplicatas normalizadas e rastreio cadastral', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const otherActor = { ...actor, companyId: 'b' };
  await withTransaction(db, client => applyMasterImport(client, otherActor, { partners: [supplier], products: [product('A')] }));

  const valid = { partners: [supplier], products: [product('A'), product('X')] };
  const preview = await previewMasterImport(db, actor, valid);
  assert.equal(preview.ready, true);
  assert.equal(preview.rows[0].key, '04252011000110');
  assert.equal((await db.query("SELECT * FROM erp_master_change WHERE company_id = 'a'")).rowCount, 0);

  const bad = { partners: [supplier, { ...supplier, taxId: '04252011000110' }],
    products: [product('lowercase'), { ...product('B'), active: false }, null] };
  const problems = await previewMasterImport(db, actor, bad);
  assert.deepEqual(problems.rows.map(row => [row.collection, row.row, row.issues[0].code]), [
    ['partners', 1, 'DUPLICATE_IMPORT_KEY'], ['partners', 2, 'DUPLICATE_IMPORT_KEY'],
    ['products', 1, 'INVALID_SKU'], ['products', 2, 'INVALID_IMPORT_ROW'], ['products', 3, 'INVALID_IMPORT_ROW'],
  ]);
  await assert.rejects(withTransaction(db, client => applyMasterImport(client, actor, bad)),
    { statusCode: 422, code: 'INVALID_MASTER_IMPORT_ROWS', details: problems });
  assert.equal((await db.query("SELECT * FROM erp_product WHERE company_id = 'a'")).rowCount, 0);

  const imported = await withTransaction(db, client => applyMasterImport(client, actor, valid));
  assert.equal(imported.created.length, 3);
  assert.deepEqual(imported.created.map(record => [record.collection, record.row]),
    [['partners', 1], ['products', 1], ['products', 2]]);
  const audit = await db.query("SELECT entity, actor_id FROM erp_master_change WHERE company_id = 'a' ORDER BY id");
  assert.deepEqual(audit.rows, [
    { entity: 'partner', actor_id: actor.id }, { entity: 'product', actor_id: actor.id }, { entity: 'product', actor_id: actor.id },
  ]);
  const conflicts = await previewMasterImport(db, actor, valid);
  assert.equal(conflicts.ready, false);
  await assert.rejects(withTransaction(db, client => applyMasterImport(client, actor, valid)),
    { statusCode: 409, code: 'MASTER_IMPORT_CONFLICT', details: conflicts });
});

test('um conflito concorrente reverte as linhas anteriores do mesmo lote', { skip: !testUrl }, async t => {
  const db = await fixtures(t);
  const concurrent = await db.connect();
  let onContendedInsert;
  const importReachedConflict = new Promise(resolve => { onContendedInsert = resolve; });
  try {
    await concurrent.query('BEGIN');
    await createProduct(concurrent, actor, product('Z-CONTENDED'));
    const result = withTransaction(db, client => applyMasterImport({
      query(sql, parameters) {
        if (sql.includes('INSERT INTO erp_product') && parameters[1] === 'Z-CONTENDED') onContendedInsert();
        return client.query(sql, parameters);
      },
    }, actor, { products: [product('A-FIRST'), product('Z-CONTENDED')] }));
    const checked = assert.rejects(result, error => error.statusCode === 409
      && error.code === 'MASTER_IMPORT_CONFLICT' && error.details.rows[1].row === 2
      && error.details.rows[1].issues[0].code === 'DUPLICATE_PRODUCT');
    await Promise.race([importReachedConflict, checked]);
    await concurrent.query('COMMIT');
    await checked;
    const { rows } = await db.query("SELECT sku FROM erp_product WHERE company_id = 'a' ORDER BY sku");
    assert.deepEqual(rows, [{ sku: 'Z-CONTENDED' }]);
    assert.equal((await db.query("SELECT * FROM erp_master_change WHERE company_id = 'a'")).rowCount, 1);
  } finally {
    await concurrent.query('ROLLBACK');
    concurrent.release();
  }
});
