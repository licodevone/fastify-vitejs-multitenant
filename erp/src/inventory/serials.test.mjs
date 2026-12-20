import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { listStockSerials, registerStockSerial, retireStockSerial } from './serials.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('série exige conferência, evita duplicatas e preserva encerramento independente por filial', { skip: !url }, async t => {
  const schema = `erp_serial_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../master-data/005-master-data.sql', './087-stock-serial-registry.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('outside','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','target','Filial','BR-MG'),
      ('outside','main','Outra matriz','BR-RJ');
    INSERT INTO erp_product (company_id, sku, name, unit, active) VALUES
      ('co','A','Produto A','UN',true), ('co','B','Produto B','UN',false), ('outside','A','Produto A','UN',true);
    INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand) VALUES ('co','main','A',7);`);

  const controller = { companyId: 'co', branchId: 'main', id: 'controller', role: 'controller' };
  const warehouse = { ...controller, id: 'warehouse', role: 'warehouse' };
  const target = { ...warehouse, branchId: 'target' };
  const outside = { ...warehouse, companyId: 'outside' };
  const evidence = { evidenceReference: 'INSPECAO-01', reason: 'Identificação conferida na etiqueta física' };
  const register = (actor, values = {}) => transaction(db, client => registerStockSerial(client, actor, { ...evidence, sku: 'a', serial: ' sn-001 ', ...values }));
  const retirement = { evidenceReference: 'AUDITORIA-02', reason: 'Etiqueta desativada conforme conferência' };
  const retire = (actor, id) => transaction(db, client => retireStockSerial(client, actor, id, retirement));
  await assert.rejects(register(controller), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
  await assert.rejects(register(warehouse, { sku: 'B' }), { code: 'STOCK_SERIAL_PRODUCT_NOT_FOUND' });
  await assert.rejects(register(warehouse, { evidenceReference: ' ' }), { code: 'INVALID_STOCK_SERIAL_INPUT' });

  const competing = await Promise.allSettled([register(warehouse), register(warehouse, { serial: 'SN-001' })]);
  assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(competing.find(result => result.status === 'rejected').reason.code, 'STOCK_SERIAL_DUPLICATE');
  const record = competing.find(result => result.status === 'fulfilled').value;
  assert.equal(record.serial, 'SN-001');
  assert.equal(record.status, 'REGISTERED');
  await assert.rejects(register(target), { code: 'STOCK_SERIAL_DUPLICATE' });
  assert.equal((await register(outside)).serial, record.serial);
  assert.deepEqual(await listStockSerials(db, target), { serials: [], truncated: false });
  assert.equal((await listStockSerials(db, controller, { sku: ' a ', serial: 'sn-001' })).serials[0].id, record.id);
  await assert.rejects(retire(warehouse, record.id), { code: 'STOCK_SERIAL_ACCESS_DENIED' });
  await assert.rejects(retire({ ...controller, branchId: target.branchId }, record.id), { code: 'STOCK_SERIAL_NOT_FOUND' });
  await assert.rejects(retire({ ...controller, id: warehouse.id }, record.id), { code: 'STOCK_SERIAL_SEGREGATION_REQUIRED' });
  const reviews = await Promise.allSettled([retire(controller, record.id), retire(controller, record.id)]);
  assert.equal(reviews.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'STOCK_SERIAL_ALREADY_RETIRED');
  const closed = (await listStockSerials(db, warehouse)).serials[0];
  assert.equal(closed.status, 'RETIRED');
  assert.equal(closed.retirementReference, retirement.evidenceReference);
  assert.equal(closed.evidenceReference, evidence.evidenceReference);
  await assert.rejects(register(warehouse), { code: 'STOCK_SERIAL_DUPLICATE' });
  await assert.rejects(db.query('DELETE FROM erp_stock_serial_retirement'), { code: 'P8701' });
  await assert.rejects(db.query('UPDATE erp_stock_serial SET reason = $1', ['Alterada']), { code: 'P8701' });
  assert.equal((await db.query('SELECT on_hand::text AS quantity FROM erp_stock_position')).rows[0].quantity, '7');
  assert.equal((await db.query('SELECT * FROM erp_stock_movement')).rowCount, 0);
});
