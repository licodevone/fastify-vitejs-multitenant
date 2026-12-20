import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createOperationalMetricsHistory, listOperationalMetricsHistory } from './metrics-history.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('histórico de métricas soma instâncias sem duplicar tentativas e isola a filial', { skip: !url }, async t => {
  const schema = `erp_ops_metric_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  for (const file of ['../platform/001-initial.sql', './105-operational-metrics-history.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('outside','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('outside','main','Outra matriz','BR-SP');`);
  const old = new Date(Math.floor((Date.now() - 8 * 86400000) / 300000) * 300000).toISOString();
  await db.query(`INSERT INTO erp_operational_metric_sample VALUES ('co','main',$1,$2,100,0,0)`, [old, randomUUID()]);

  const actor = { companyId: 'co', branchId: 'main', role: 'requester' };
  const controller = { ...actor, role: 'controller' };
  const other = { ...controller, branchId: 'other' };
  const outside = { ...controller, companyId: 'outside' };
  const cutoff = Date.now();
  let uncertainWrite = true;
  const flaky = { async query(sql, values) {
    const result = await db.query(sql, values);
    if (uncertainWrite && sql.includes('INSERT INTO')) {
      uncertainWrite = false;
      throw new Error('Confirmação da gravação perdida');
    }
    return result;
  } };
  const a = createOperationalMetricsHistory(flaky, { now: () => cutoff });
  const b = createOperationalMetricsHistory(db, { now: () => cutoff });
  a.observe(actor, '/api/catalog/products', 200);
  a.observe(actor, '/api/catalog/products', 422);
  a.observe(actor, '/api/catalog/products', 503);
  a.observe(actor, '/api/ops/metrics', 500);
  a.observe(actor, '/api/session', 401);
  a.observe(null, '/api/catalog/products', 401);
  a.observe(actor, '/index.html', 200);
  a.observe(actor, '/api/catalog/products', 101);
  b.observe(actor, '/api/purchases', 500);
  b.observe(other, '/api/purchases', 200);
  await Promise.all([a.flush(), b.flush()]);
  a.observe(actor, '/api/catalog/products', 200);
  await Promise.all([a.close(), b.close()]);

  const history = await listOperationalMetricsHistory(db, controller, { hours: '1' });
  assert.equal(history.hours, 1);
  assert.equal(history.buckets.length, 1);
  assert.equal(history.buckets[0].requestCount, '5');
  assert.equal(history.buckets[0].clientErrorCount, '1');
  assert.equal(history.buckets[0].serverErrorCount, '2');
  assert.equal((await listOperationalMetricsHistory(db, other)).buckets[0].requestCount, '1');
  assert.deepEqual((await listOperationalMetricsHistory(db, outside)).buckets, []);
  assert.equal((await db.query('SELECT count(*)::int AS remaining FROM erp_operational_metric_sample WHERE window_start = $1', [old])).rows[0].remaining, 0);
  await assert.rejects(listOperationalMetricsHistory(db, actor), { code: 'OPERATIONAL_METRICS_HISTORY_ACCESS_DENIED' });
  await assert.rejects(listOperationalMetricsHistory(db, controller, { hours: '169' }), { code: 'INVALID_OPERATIONAL_METRICS_HISTORY_WINDOW' });
});
