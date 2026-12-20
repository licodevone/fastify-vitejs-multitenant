import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { previewDemandForecast } from './demand-forecast.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const planner = { companyId: 'co', branchId: 'main', role: 'manufacturing_planner' };
const selection = { sku: 'ac-01', throughMonth: '2025-03' };

test('previsão rejeita perfis e parâmetros inválidos antes de consultar a base', async () => {
  const db = { query: () => assert.fail('consulta inesperada') };
  await assert.rejects(previewDemandForecast(db, { ...planner, role: 'warehouse' }, selection), { statusCode: 403 });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, sku: ['AC-01'] }), { code: 'INVALID_DEMAND_FORECAST_SKU' });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, throughMonth: '2025-13' }), { code: 'INVALID_DEMAND_FORECAST_MONTH' });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, months: '1e1' }), { code: 'INVALID_DEMAND_FORECAST_HORIZON' });
});

test('previsão inclui meses sem expedição e soma quantidades exatas no fuso e filial corretos', { skip: !url }, async t => {
  const schema = `erp_forecast_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../inventory/049-stock-movement-index.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co', 'Empresa'), ('other', 'Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','BR-MG'), ('other','main','Outra empresa','PT');
    INSERT INTO erp_product (company_id, sku, name, unit) VALUES ('co','AC-01','Peça','UN'), ('other','AC-01','Outra peça','CX');
    INSERT INTO erp_stock_position (company_id, branch_id, sku) VALUES ('co','main','AC-01'), ('co','other','AC-01'), ('other','main','AC-01');`);
  const sourceId = randomUUID();
  await db.query(`INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta, occurred_at)
    VALUES ('co','main','AC-01','sales',$1,-9007199254740991,-9007199254740991,'2025-02-01 02:59:59+00'),
           ('co','main','AC-01','sales',$1,-9007199254740991,-9007199254740991,'2025-01-01 03:00:00+00'),
           ('co','main','AC-01','sales',$1,-2,-2,'2025-04-01 02:59:59+00'),
           ('co','main','AC-01','sales',$1,-100,-100,'2025-04-01 03:00:00+00'),
           ('co','main','AC-01','sales',$1,-30,-30,'2025-01-01 02:59:59+00'),
           ('co','main','AC-01','sales',$1,8,0,'2025-03-01 04:00:00+00'),
           ('co','main','AC-01','sales',$1,0,8,'2025-03-01 04:00:00+00'),
           ('co','main','AC-01','production',$1,-12,0,'2025-03-01 04:00:00+00'),
           ('co','other','AC-01','sales',$1,-54,-54,'2025-03-01 03:00:00+00'),
           ('other','main','AC-01','sales',$1,-71,-71,'2025-03-01 03:00:00+00')`, [sourceId]);

  assert.deepEqual(await previewDemandForecast(db, planner, selection), { sku: 'AC-01', unit: 'UN', timeZone: 'America/Sao_Paulo',
    throughMonth: '2025-03', forecastMonth: '2025-04', method: 'MEAN_MONTHLY_SHIPMENTS', status: 'ESTIMATED',
    history: [{ month: '2025-01', shippedQuantity: '18014398509481982' }, { month: '2025-02', shippedQuantity: '0' },
      { month: '2025-03', shippedQuantity: '2' }], totalShippedQuantity: '18014398509481984', months: 3,
    forecastQuantity: '6004799503160662' });
  const noData = await previewDemandForecast(db, planner, { ...selection, throughMonth: '2024-11', months: '1' });
  assert.equal(noData.status, 'NO_DATA');
  assert.equal(noData.forecastQuantity, null);
  assert.deepEqual(noData.history, [{ month: '2024-11', shippedQuantity: '0' }]);
  assert.equal((await previewDemandForecast(db, { ...planner, branchId: 'other' }, selection)).totalShippedQuantity, '54');
  const other = await previewDemandForecast(db, { ...planner, companyId: 'other' }, selection);
  assert.equal(other.timeZone, 'Europe/Lisbon');
  assert.equal(other.totalShippedQuantity, '71');
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, sku: 'UNKNOWN' }), { statusCode: 404 });
  await assert.rejects(previewDemandForecast(db, planner, { ...selection, throughMonth: '9999-12' }), { code: 'DEMAND_FORECAST_MONTH_NOT_CLOSED' });
});
