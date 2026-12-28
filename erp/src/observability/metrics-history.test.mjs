import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createOperationalErrorDetector } from './detection.mjs';
import { createOperationalMetricsHistory, listOperationalMetricsHistory } from './metrics-history.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('rejeita retenções fora de 1 a 30 dias antes de iniciar a coleta', () => {
  for (const retentionDays of [0, -1, 31, 1.5, '', '7.5', ' 7', '07', '7e0', 'infinito', null]) {
    assert.throws(() => createOperationalMetricsHistory(null, { retentionDays }), /ERP_METRICS_RETENTION_DAYS/);
  }
});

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
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    './099-operational-alerts.sql', './105-operational-metrics-history.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('outside','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('outside','main','Outra matriz','BR-SP');`);
  const bucketDaysAgo = days => new Date(Math.floor((Date.now() - days * 86400000) / 300000) * 300000).toISOString();
  const old = bucketDaysAgo(8);
  const expired = bucketDaysAgo(31);
  await db.query(`INSERT INTO erp_operational_metric_sample VALUES
    ('co','main',$1,$3,100,0,0), ('co','main',$2,$3,200,0,0), ('co','other',$1,$3,400,0,0)`, [old, expired, randomUUID()]);

  const actor = { companyId: 'co', branchId: 'main', role: 'requester' };
  const controller = { ...actor, role: 'controller' };
  const other = { ...controller, branchId: 'other' };
  const outside = { ...controller, companyId: 'outside' };
  const extended = createOperationalMetricsHistory(db, { retentionDays: '30' });
  await extended.close();
  const extendedHistory = await extended.list(controller, { hours: '720' });
  assert.equal(extendedHistory.maxHours, 720);
  assert.deepEqual(extendedHistory.buckets.map(bucket => bucket.requestCount), ['100']);
  await assert.rejects(extended.list(controller, { hours: '721' }), { code: 'INVALID_OPERATIONAL_METRICS_HISTORY_WINDOW' });
  assert.equal((await db.query('SELECT count(*)::int AS remaining FROM erp_operational_metric_sample WHERE window_start = $1', [expired])).rows[0].remaining, 0);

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
  assert.equal(history.maxHours, 168);
  assert.equal(history.buckets.length, 1);
  assert.equal(history.buckets[0].requestCount, '5');
  assert.equal(history.buckets[0].clientErrorCount, '1');
  assert.equal(history.buckets[0].serverErrorCount, '2');
  const { coverage } = history;
  const asOfBucket = new Date(Math.floor(history.asOf.getTime() / 300000) * 300000).toISOString();
  const activeSampleIsPartial = new Date(history.buckets[0].windowStart).toISOString() === asOfBucket;
  assert.deepEqual(coverage, {
    intervalMinutes: 5, requestedIntervals: 12,
    observedIntervals: activeSampleIsPartial ? 0 : 1, missingIntervals: activeSampleIsPartial ? 12 : 11,
    partialInterval: { windowStart: asOfBucket, observed: activeSampleIsPartial },
  });
  assert.deepEqual(history.completeTotals, activeSampleIsPartial
    ? { requestCount: '0', clientErrorCount: '0', serverErrorCount: '0', intervalsWithServerErrors: 0 }
    : { requestCount: '5', clientErrorCount: '1', serverErrorCount: '2', intervalsWithServerErrors: 1 });
  const otherHistory = await listOperationalMetricsHistory(db, other);
  assert.equal(otherHistory.buckets[0].requestCount, '1');
  await db.query(`INSERT INTO erp_operational_metric_sample
    SELECT 'co', 'other', date_bin(interval '5 minutes', now() - interval '15 minutes', '2000-01-01 UTC'::timestamptz),
      source, 90071992547409915, 2, 1 FROM unnest($1::uuid[]) source`, [[randomUUID(), randomUUID()]]);
  const historyWithGaps = await listOperationalMetricsHistory(db, controller, { hours: '1' });
  assert.equal(historyWithGaps.buckets.length, 1);
  const otherHistoryWithGaps = await listOperationalMetricsHistory(db, other, { hours: '1' });
  assert.equal(otherHistoryWithGaps.buckets.length, 2);
  assert.equal(otherHistoryWithGaps.coverage.observedIntervals, otherHistoryWithGaps.coverage.partialInterval.observed ? 1 : 2);
  assert.equal(otherHistoryWithGaps.coverage.missingIntervals, 12 - otherHistoryWithGaps.coverage.observedIntervals);
  assert.deepEqual(otherHistoryWithGaps.completeTotals, {
    requestCount: otherHistoryWithGaps.coverage.partialInterval.observed ? '180143985094819830' : '180143985094819831',
    clientErrorCount: '4', serverErrorCount: '2', intervalsWithServerErrors: 1,
  });
  const outsideHistory = await listOperationalMetricsHistory(db, outside);
  assert.deepEqual(outsideHistory.buckets, []);
  assert.equal(outsideHistory.capacity, undefined);
  assert.deepEqual((await listOperationalMetricsHistory(db, outside, { capacityLimit: '5' })).capacity,
    { limit: '5', p95: null, withinCount: 0, exceededCount: 0, recent: [], truncated: false });
  assert.deepEqual(outsideHistory.httpAlertCoverage, { eligibleCount: 0, recordedCount: 0, missingCount: 0, recent: [], truncated: false });
  assert.deepEqual(outsideHistory.failureStreaks, { count: 0, truncated: false, recent: [] });
  assert.deepEqual(outsideHistory.completeTotals, { requestCount: '0', clientErrorCount: '0', serverErrorCount: '0', intervalsWithServerErrors: 0 });
  assert.equal(outsideHistory.coverage.observedIntervals, 0);
  assert.equal(outsideHistory.coverage.missingIntervals, 288);
  assert.equal(outsideHistory.coverage.partialInterval.observed, false);
  const noSampleEnd = outsideHistory.coverage.partialInterval.windowStart;
  assert.deepEqual(outsideHistory.trafficPeaks, { busiest: null, highestServerErrorRate: null });
  const noSampleGap = { startAt: new Date(Date.parse(noSampleEnd) - 86400000).toISOString(), endBefore: noSampleEnd, intervalCount: 288 };
  assert.deepEqual(outsideHistory.coverageGaps, { count: 1, truncated: false, recent: [noSampleGap], longest: noSampleGap });
  assert.equal((await db.query('SELECT count(*)::int AS remaining FROM erp_operational_metric_sample WHERE window_start = $1', [old])).rows[0].remaining, 0);
  await assert.rejects(listOperationalMetricsHistory(db, actor), { code: 'OPERATIONAL_METRICS_HISTORY_ACCESS_DENIED' });
  await assert.rejects(listOperationalMetricsHistory(db, controller, { hours: '169' }), { code: 'INVALID_OPERATIONAL_METRICS_HISTORY_WINDOW' });
  await assert.rejects(listOperationalMetricsHistory(null, controller, { httpAlertStatus: 'CLOSED' }),
    { code: 'INVALID_OPERATIONAL_METRICS_HTTP_ALERT_STATUS' });
  for (const capacityLimit of ['0', '-1', '1e3', '5\n', '1'.repeat(31), ['1', '2']]) {
    await assert.rejects(listOperationalMetricsHistory(null, controller, { capacityLimit }),
      { code: 'INVALID_OPERATIONAL_METRICS_CAPACITY_LIMIT' });
  }

  await t.test('agrupa janelas completas consecutivas e interrompe a sequência quando falta uma amostra', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const { rows: [{ start }] } = await client.query(
        "SELECT date_bin(interval '5 minutes', now(), '2000-01-01 UTC'::timestamptz) AS start");
      await client.query(`INSERT INTO erp_operational_metric_sample
        SELECT 'outside', 'main', $1::timestamptz - offset_number * interval '5 minutes', $2::uuid,
          90071992547409915, 0, CASE WHEN offset_number = 6 THEN 0 ELSE 3 END
        FROM (SELECT unnest(ARRAY[0,1,2,4,5,6,8]) AS offset_number
          UNION ALL SELECT generate_series(10,52,2)) fixture`, [start, randomUUID()]);
      const at = offset => new Date(start.getTime() - offset * 300000).toISOString();
      const report = await listOperationalMetricsHistory(client, outside, { hours: 5 });
      const capacity = (await listOperationalMetricsHistory(client, outside, { hours: 5, capacityLimit: '90071992547409914' })).capacity;
      assert.equal(capacity.p95, '90071992547409915');
      assert.equal(capacity.withinCount, 0);
      assert.equal(capacity.exceededCount, report.coverage.observedIntervals);
      assert.equal(capacity.truncated, true);
      assert.equal(capacity.recent.length, 20);
      assert.equal(Date.parse(capacity.recent[0].windowStart), Date.parse(at(1)));
      const atLimit = (await listOperationalMetricsHistory(client, outside, { hours: 5, capacityLimit: '90071992547409915' })).capacity;
      assert.equal(atLimit.withinCount, report.coverage.observedIntervals);
      assert.equal(atLimit.exceededCount, 0);
      const hourlyReport = await listOperationalMetricsHistory(client, outside, { hours: 5, hourly: '1' });
      assert.equal(hourlyReport.hourly[0].startAt, at(60));
      assert.equal(hourlyReport.hourly.at(-1).endBefore, at(0));
      assert.ok(hourlyReport.hourly.every((row, index, all) => index === 0 || row.startAt === all[index - 1].endBefore));
      for (const key of ['observedIntervals', 'requestedIntervals', 'missingIntervals']) {
        assert.equal(hourlyReport.hourly.reduce((sum, row) => sum + row[key], 0), report.coverage[key]);
      }
      for (const key of ['requestCount', 'clientErrorCount', 'serverErrorCount']) {
        assert.equal(String(hourlyReport.hourly.reduce((sum, row) => sum + BigInt(row[key]), 0n)), report.completeTotals[key]);
      }
      await assert.rejects(listOperationalMetricsHistory(null, outside, { hourly: '0' }), { code: 'INVALID_OPERATIONAL_METRICS_HISTORY_HOURLY' });
      const { count, recent, truncated } = report.failureStreaks;
      assert.equal(count, 25);
      assert.equal(recent.length, 20);
      assert.equal(truncated, true);
      assert.deepEqual(recent.slice(0, 3), [
        { startAt: at(2), endBefore: at(0), intervalCount: 2, requestCount: '180143985094819830', serverErrorCount: '6' },
        { startAt: at(5), endBefore: at(3), intervalCount: 2, requestCount: '180143985094819830', serverErrorCount: '6' },
        { startAt: at(8), endBefore: at(7), intervalCount: 1, requestCount: '90071992547409915', serverErrorCount: '3' },
      ]);
      assert.equal(recent.at(-1).startAt, at(42));
      assert.equal((await listOperationalMetricsHistory(client, other)).failureStreaks.count, 1);
      assert.equal(report.coverage.missingIntervals, 32);
      assert.deepEqual(report.coverageGaps, {
        count: 25, truncated: true,
        recent: [3, 7, ...Array.from({ length: 18 }, (_, index) => 9 + index * 2)]
          .map(offset => ({ startAt: at(offset), endBefore: at(offset - 1), intervalCount: 1 })),
        longest: { startAt: at(60), endBefore: at(52), intervalCount: 8 },
      });
      await client.query(`INSERT INTO erp_operational_metric_sample
        SELECT 'outside', 'main', $1::timestamptz - n * interval '5 minutes', $2::uuid, 1, 0, 0
        FROM generate_series(1,12) n WHERE n <> 7`, [start, randomUUID()]);
      const [remainingGap] = (await listOperationalMetricsHistory(client, outside, { hours: 1 })).coverageGaps.recent;
      assert.deepEqual(remainingGap, { startAt: at(7), endBefore: at(6), intervalCount: 1 });
      await client.query("INSERT INTO erp_operational_metric_sample VALUES ('outside','main',$1,$2,1,0,0)", [at(7), randomUUID()]);
      assert.deepEqual((await listOperationalMetricsHistory(client, outside, { hours: 1 })).coverageGaps,
        { count: 0, truncated: false, recent: [], longest: null });
      await client.query(`INSERT INTO erp_operational_metric_sample
        SELECT 'outside', 'main', $1::timestamptz - offset_number * interval '5 minutes', $2::uuid, requests, errors, errors
        FROM (VALUES (0, 900719925474099500::bigint, 50), (9, 2, 1), (3, 2, 1)) fixture(offset_number, requests, errors)`,
      [start, randomUUID()]);
      const { busiest, highestServerErrorRate } = (await listOperationalMetricsHistory(client, outside, { hours: 1 })).trafficPeaks;
      assert.equal(Date.parse(busiest.windowStart), Date.parse(at(1)));
      assert.equal(busiest.requestCount, '90071992547409916');
      assert.equal(Date.parse(highestServerErrorRate.windowStart), Date.parse(at(3)));
      assert.equal(highestServerErrorRate.requestCount, '3');
      assert.equal(highestServerErrorRate.serverErrorCount, '1');
      const underPartialPeak = (await listOperationalMetricsHistory(client, outside, { hours: 1, capacityLimit: '90071992547409916' })).capacity;
      assert.equal(underPartialPeak.p95, busiest.requestCount);
      assert.equal(underPartialPeak.exceededCount, 0);
      await client.query("INSERT INTO erp_operational_metric_sample VALUES ('outside','main',$1,$2,500000000000000000,0,0)",
        [at(9), randomUUID()]);
      const withSpike = await listOperationalMetricsHistory(client, outside, { hours: 5, capacityLimit: busiest.requestCount });
      assert.equal(withSpike.capacity.p95, busiest.requestCount);
      assert.equal(withSpike.capacity.exceededCount, 1);
      assert.equal(withSpike.capacity.recent[0].requestCount, withSpike.trafficPeaks.busiest.requestCount);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  await t.test('reconstitui uma hora até a meia-noite UTC sem amostra posterior ao corte', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL TIME ZONE 'America/Sao_Paulo'");
      await client.query(`INSERT INTO erp_operational_metric_sample
        SELECT company_id, branch_id, observed_at::timestamptz, $1::uuid, requests, 0, errors
        FROM (VALUES ('co','main','2000-01-28T22:55:00Z',100,0), ('co','main','2000-01-28T23:00:00Z',10,5),
          ('co','main','2000-01-28T23:55:00Z',5,1), ('co','main','2000-01-29T00:00:00Z',100,50),
          ('co','other','2000-01-28T23:30:00Z',100,50)) fixture(company_id, branch_id, observed_at, requests, errors)`, [randomUUID()]);
      const history = await listOperationalMetricsHistory(client, controller, { hours: '1', throughDate: '2000-01-28', hourly: '1', httpAlertStatus: 'MISSING' });
      assert.equal(history.throughDate, '2000-01-28');
      assert.equal(history.endBefore, '2000-01-29T00:00:00.000Z');
      assert.deepEqual(history.buckets.map(row => new Date(row.windowStart).toISOString()),
        ['2000-01-28T23:00:00.000Z', '2000-01-28T23:55:00.000Z']);
      assert.deepEqual(history.completeTotals, { requestCount: '15', clientErrorCount: '0', serverErrorCount: '6', intervalsWithServerErrors: 2 });
      assert.deepEqual(history.coverage, { intervalMinutes: 5, observedIntervals: 2, requestedIntervals: 12, missingIntervals: 10, partialInterval: null });
      assert.equal(history.hourly[0].endBefore, history.endBefore);
      assert.equal(history.httpAlertCoverage.filteredCount, 1);
      assert.equal(history.coverageGaps.longest.intervalCount, 10);
      assert.equal((await listOperationalMetricsHistory(client, other, { hours: 1, throughDate: '2000-01-28' })).completeTotals.requestCount, '100');
      await assert.rejects(listOperationalMetricsHistory(client, controller, { throughDate: '9999-01-01' }), { code: 'INVALID_OPERATIONAL_METRICS_HISTORY_CUTOFF' });
      await assert.rejects(listOperationalMetricsHistory(null, controller, { throughDate: '2001-02-29' }), { code: 'INVALID_OPERATIONAL_METRICS_HISTORY_CUTOFF' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  await t.test('confronta os limiares por instância com o registro genuíno do alerta da filial', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const { rows: [{ start }] } = await client.query(
        "SELECT date_bin(interval '5 minutes', now(), '2000-01-01 UTC'::timestamptz) AS start");
      const at = offset => new Date(start.getTime() - offset * 300000).toISOString();
      await client.query(`INSERT INTO erp_operational_metric_sample
        SELECT 'outside', 'main', $1::timestamptz - n * interval '5 minutes',
          CASE second_instance WHEN 0 THEN $2::uuid ELSE $3::uuid END, requests, client_errors, server_errors
        FROM (VALUES (0,0,10,0,5), (1,0,30,5,5), (1,1,10,0,5), (2,0,10,0,5),
          (3,0,10,0,4), (4,0,5,0,3), (4,1,5,0,3), (5,0,26,0,5), (6,0,29,0,5))
          fixtures(n, second_instance, requests, client_errors, server_errors)`, [start, randomUUID(), randomUUID()]);
      const createHttpAlertAt = async (offset, actor) => {
        const detector = createOperationalErrorDetector(client, { now: () => Date.parse(at(offset)) });
        for (const code of [200, 200, 200, 200, 200, 503, 503, 503, 503]) {
          assert.equal(await detector.observe(actor, '/api/purchases', code), false);
        }
        assert.equal(await detector.observe(actor, '/api/purchases', 503), true);
      };
      await createHttpAlertAt(1, controller);
      await createHttpAlertAt(1, other);
      await createHttpAlertAt(2, outside);
      await createHttpAlertAt(6, outside);
      await client.query(`INSERT INTO erp_operational_alert
        (id, company_id, branch_id, reference, category, severity, summary, evidence_reference, created_by)
        VALUES ($1, 'outside', 'main', $2, 'HTTP', 'HIGH', 'Teste manual', 'EVID-001', 'tech')`,
      [randomUUID(), `AUTO-HTTP-5XX:${at(1)}`]);
      const { rows: [{ id }] } = await client.query(
        "SELECT id FROM erp_operational_alert WHERE company_id = 'outside' AND reference = $1", [`AUTO-HTTP-5XX:${at(2)}`]);
      await client.query(`INSERT INTO erp_operational_alert_event
        (alert_id, alert_created_by, action, actor_id, reason, evidence_reference)
        VALUES ($1, 'system:http-5xx', 'acknowledge', 'reviewer', 'Analisado', null),
          ($1, 'system:http-5xx', 'close', 'reviewer', 'Resolvido', 'EVID-002')`, [id]);
      const { httpAlertCoverage } = await listOperationalMetricsHistory(client, outside, { hours: 1 });
      const recent = httpAlertCoverage.recent.map(row => ({ ...row, windowStart: new Date(row.windowStart).toISOString() }));
      assert.deepEqual({ ...httpAlertCoverage, recent }, {
        eligibleCount: 2, recordedCount: 1, missingCount: 1, truncated: false,
        recent: [
          { windowStart: at(1), eligibleInstances: 2, alertId: null },
          { windowStart: at(2), eligibleInstances: 1, alertId: id },
        ],
      });
      await client.query(`INSERT INTO erp_operational_metric_sample
        SELECT 'outside', 'main', $1::timestamptz - n * interval '5 minutes', $2::uuid, 10, 0, 5
        FROM generate_series(13, 33) n`, [start, randomUUID()]);
      const extendedReport = await listOperationalMetricsHistory(client, outside, { hours: 3 });
      const coverage = extendedReport.httpAlertCoverage;
      assert.equal(coverage.eligibleCount, 23);
      assert.equal(coverage.recordedCount, 1);
      assert.equal(coverage.missingCount, 22);
      assert.equal(coverage.truncated, true);
      assert.equal(coverage.recent.length, 20);
      assert.equal(Date.parse(coverage.recent.at(-1).windowStart), Date.parse(at(30)));
      const totals = { eligibleCount: 23, recordedCount: 1, missingCount: 22 };
      const recorded = (await listOperationalMetricsHistory(client, outside, { hours: 3, httpAlertStatus: 'RECORDED' })).httpAlertCoverage;
      assert.deepEqual(recorded, { ...totals, status: 'RECORDED', filteredCount: 1, truncated: false,
        recent: coverage.recent.filter(row => row.alertId) });
      const missing = (await listOperationalMetricsHistory(client, outside, { hours: 3, httpAlertStatus: 'MISSING' })).httpAlertCoverage;
      assert.deepEqual(missing, { ...totals, status: 'MISSING', filteredCount: 22, truncated: true,
        recent: [...coverage.recent.filter(row => !row.alertId), { ...missing.recent.at(-1), eligibleInstances: 1, alertId: null }] });
      assert.equal(Date.parse(missing.recent.at(-1).windowStart), Date.parse(at(31)));
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
