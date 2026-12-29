import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnOperationalAlert, createOperationalAlert, exportOperationalAlert, exportOperationalAlerts, listOperationalAlerts } from './alerts.mjs';
import { createOperationalErrorDetector } from './detection.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('alertas operacionais preservam escopo, evidências e decisões independentes', { skip: !url }, async t => {
  const schema = `erp_ops_alert_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    './099-operational-alerts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const operations = { id: 'ops', role: 'operations', companyId: 'co', branchId: 'main' };
  const controller = { ...operations, id: 'reviewer', role: 'controller' };
  const otherController = { ...controller, branchId: 'other' };
  const input = { reference: 'ALERTA-001', category: 'DATABASE', severity: 'HIGH',
    summary: 'Indisponibilidade observada na verificação interna', evidenceReference: 'EVID-001' };
  const empty = { alerts: [], truncated: false, summary: { pendingCount: '0', groups: [] } };
  const create = (actor, payload = input) => transaction(db, client => createOperationalAlert(client, actor, payload));
  const act = (actor, id, payload) => transaction(db, client => actOnOperationalAlert(client, actor, id, payload));
  await assert.rejects(create(controller), { code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  await assert.rejects(create(operations, { ...input, category: 'UNKNOWN' }), { code: 'INVALID_OPERATIONAL_ALERT_INPUT' });
  await assert.rejects(create(operations, { ...input, reference: 'auto-http-5xx:2026-12-20T00:00:00.000Z' }),
    { code: 'OPERATIONAL_ALERT_AUTOMATIC_REFERENCE' });

  const detected = await Promise.allSettled([create(operations), create(operations, { ...input, reference: input.reference.toLowerCase() })]);
  const alert = detected.find(result => result.status === 'fulfilled').value;
  assert.equal(detected.find(result => result.status === 'rejected').reason.code, 'OPERATIONAL_ALERT_DUPLICATE');
  assert.equal(alert.status, 'OPEN');
  assert.deepEqual(alert.history, []);
  assert.deepEqual(await exportOperationalAlert(db, operations, alert.id.toUpperCase()), { schemaVersion: 1, alert });
  await assert.rejects(exportOperationalAlert(db, controller, 'invalido'), { statusCode: 400, code: 'INVALID_OPERATIONAL_ALERT_ID' });
  for (const actor of [otherController, { ...controller, companyId: 'external' }]) {
    await assert.rejects(exportOperationalAlert(db, actor, alert.id), { statusCode: 404, code: 'OPERATIONAL_ALERT_NOT_FOUND' });
  }
  await assert.rejects(exportOperationalAlert(db, controller, randomUUID()), { statusCode: 404, code: 'OPERATIONAL_ALERT_NOT_FOUND' });
  await assert.rejects(exportOperationalAlert(db, { ...controller, role: 'requester' }, alert.id),
    { statusCode: 403, code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  assert.deepEqual(await listOperationalAlerts(db, otherController), empty);
  assert.deepEqual(await listOperationalAlerts(db, { ...controller, companyId: 'external' }), empty);
  await assert.rejects(listOperationalAlerts(db, { ...controller, role: 'requester' }), { code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  await assert.rejects(listOperationalAlerts(db, controller, { status: 'UNKNOWN' }), { code: 'INVALID_OPERATIONAL_ALERT_STATUS' });
  assert.equal((await listOperationalAlerts(db, operations, { status: 'OPEN' })).alerts[0].id, alert.id);

  const diagnostics = { alertActions: '1' };
  const denied = blocker => ({ allowed: false, blocker });
  const available = { allowed: true, blocker: null };
  const expectedOpen = { acknowledge: available, close: denied('OPERATIONAL_ALERT_STATE') };
  const openDiagnostics = await listOperationalAlerts(db, controller, diagnostics);
  assert.deepEqual(openDiagnostics.alerts[0].alertActions, expectedOpen);
  const exportOpen = await exportOperationalAlerts(db, controller, diagnostics);
  assert.equal(exportOpen.filters.alertActions, '1');
  assert.deepEqual(exportOpen.alerts, openDiagnostics.alerts);
  assert.deepEqual((await exportOperationalAlert(db, controller, alert.id, diagnostics)).alert.alertActions, expectedOpen);
  assert.deepEqual((await listOperationalAlerts(db, operations, diagnostics)).alerts[0].alertActions.acknowledge,
    denied('OPERATIONAL_ALERT_ACCESS_DENIED'));
  assert.deepEqual((await listOperationalAlerts(db, { ...operations, role: 'controller' }, diagnostics)).alerts[0].alertActions.acknowledge,
    denied('OPERATIONAL_ALERT_SEGREGATION'));
  const historicalDiagnostics = await exportOperationalAlert(db, controller, alert.id,
    { ...diagnostics, asOf: alert.createdAt.toISOString().slice(0, 10) });
  assert.deepEqual(historicalDiagnostics.alert.alertActions, { acknowledge: denied('OPERATIONAL_ALERT_HISTORICAL_READ_ONLY'),
    close: denied('OPERATIONAL_ALERT_HISTORICAL_READ_ONLY') });
  await assert.rejects(listOperationalAlerts(db, controller, { alertActions: '0' }), { code: 'INVALID_OPERATIONAL_ALERT_ACTIONS' });
  await assert.rejects(exportOperationalAlert(db, controller, alert.id, { alertActions: '0' }), { code: 'INVALID_OPERATIONAL_ALERT_ACTIONS' });

  const close = { action: 'close', reason: 'Restabelecimento verificado', evidenceReference: 'EVID-RESTAURO' };
  const acknowledge = { action: 'acknowledge', reason: 'Triagem concluída' };
  await assert.rejects(act(controller, alert.id, close), { code: 'OPERATIONAL_ALERT_STATE' });
  await assert.rejects(act(otherController, alert.id, acknowledge), { code: 'OPERATIONAL_ALERT_NOT_FOUND' });
  await assert.rejects(act({ ...operations, role: 'controller' }, alert.id, acknowledge), { code: 'OPERATIONAL_ALERT_SEGREGATION' });

  const acknowledged = await Promise.allSettled([act(controller, alert.id, acknowledge), act(controller, alert.id, acknowledge)]);
  assert.equal(acknowledged.find(result => result.status === 'rejected').reason.code, 'OPERATIONAL_ALERT_STATE');
  assert.equal(acknowledged.find(result => result.status === 'fulfilled').value.status, 'ACKNOWLEDGED');
  assert.deepEqual((await exportOperationalAlert(db, controller, alert.id, diagnostics)).alert.alertActions,
    { acknowledge: denied('OPERATIONAL_ALERT_STATE'), close: available });
  await assert.rejects(act(controller, alert.id, { ...close, evidenceReference: undefined }), { code: 'INVALID_OPERATIONAL_ALERT_INPUT' });
  const closed = await act(controller, alert.id, close);
  assert.equal(closed.status, 'CLOSED');
  assert.deepEqual((await exportOperationalAlert(db, controller, alert.id, diagnostics)).alert.alertActions.close,
    denied('OPERATIONAL_ALERT_STATE'));
  assert.deepEqual(closed.history.map(row => [row.action, row.evidenceReference, row.actorId]), [
    ['acknowledge', null, controller.id], ['close', close.evidenceReference, controller.id],
  ]);
  const closedOnly = await listOperationalAlerts(db, controller, { status: 'CLOSED' });
  assert.deepEqual(await exportOperationalAlert(db, controller, alert.id), { schemaVersion: 1, alert: closedOnly.alerts[0] });
  assert.equal(closedOnly.alerts[0].id, alert.id);
  assert.deepEqual(closedOnly.summary, empty.summary);
  assert.deepEqual(await exportOperationalAlerts(db, controller, { status: 'CLOSED' }), {
    schemaVersion: 1, ...closedOnly, filters: { status: 'CLOSED', limit: 100 },
  });
  assert.deepEqual(await listOperationalAlerts(db, controller, { status: 'OPEN' }), empty);
  await assert.rejects(db.query('UPDATE erp_operational_alert SET summary = $1 WHERE id = $2', ['Editado', alert.id]));
  await assert.rejects(db.query('DELETE FROM erp_operational_alert_event WHERE alert_id = $1', [alert.id]));

  const clock = () => Date.parse('2026-12-20T15:31:00.000Z');
  const firstDetector = createOperationalErrorDetector(db, { now: clock });
  const secondDetector = createOperationalErrorDetector(db, { now: clock });
  const collect = async detector => {
    for (const status of [200, 200, 200, 200, 200, 500, 500, 500, 500]) {
      assert.equal(await detector.observe(operations, '/api/purchases/:id', status), false);
    }
    return detector.observe(operations, '/api/purchases/:id', 503);
  };
  assert.deepEqual((await Promise.all([collect(firstDetector), collect(secondDetector)])).sort(), [false, true]);
  const [automatic] = (await listOperationalAlerts(db, controller, { status: 'OPEN' })).alerts;
  assert.equal(automatic.createdBy, 'system:http-5xx');
  assert.equal(automatic.reference, 'AUTO-HTTP-5XX:2026-12-20T15:30:00.000Z');
  assert.match(automatic.summary, /5 respostas 5xx em 10 respostas/);
  assert.doesNotMatch(automatic.summary, /purchase|:id/);
  assert.equal((await listOperationalAlerts(db, otherController)).alerts.length, 0);
  assert.equal((await act(controller, automatic.id, acknowledge)).status, 'ACKNOWLEDGED');

  await db.query(`INSERT INTO erp_operational_alert
    (id, company_id, branch_id, reference, category, severity, summary, evidence_reference, created_by, created_at)
    SELECT gen_random_uuid(), 'co', 'main', 'ALERTA-PAGINA-' || n, 'PROCESS', 'CRITICAL', 'Sintoma', 'EVID', 'ops',
      now() - interval '80 hours' FROM generate_series(1, 101) n
    UNION ALL
    SELECT gen_random_uuid(), company, branch, 'FAIXA-' || hours, category, severity, 'Sintoma', 'EVID', 'ops',
      now() - hours * interval '1 hour'
    FROM (VALUES ('co', 'main', 'DATABASE', 'LOW', 1), ('co', 'main', 'DATABASE', 'HIGH', 25),
      ('co', 'other', 'DATABASE', 'HIGH', 25), ('external', 'main', 'DATABASE', 'HIGH', 25))
      AS examples(company, branch, category, severity, hours)`);
  const open = await listOperationalAlerts(db, controller, { status: 'OPEN' });
  assert.equal(open.alerts.length, 100);
  assert.equal(open.truncated, true);
  assert.deepEqual(open.summary, { pendingCount: '103', groups: [
    { category: 'DATABASE', severity: 'HIGH', ageBand: 'FROM_24H_TO_72H', count: '1' },
    { category: 'DATABASE', severity: 'LOW', ageBand: 'UNDER_24H', count: '1' },
    { category: 'PROCESS', severity: 'CRITICAL', ageBand: 'AT_LEAST_72H', count: '101' },
  ] });
  const exportedOpen = await exportOperationalAlerts(db, operations, { status: 'OPEN' });
  assert.deepEqual(JSON.parse(JSON.stringify(exportedOpen)), {
    schemaVersion: 1, ...JSON.parse(JSON.stringify(open)), filters: { status: 'OPEN', limit: 100 },
  });
  const criticalScope = { status: 'OPEN', category: 'PROCESS', severity: 'CRITICAL' };
  const critical = await listOperationalAlerts(db, controller, criticalScope);
  assert.equal(critical.alerts.length, 100);
  assert.ok(critical.alerts.every(row => row.category === 'PROCESS' && row.severity === 'CRITICAL'));
  assert.equal(critical.truncated, true);
  assert.deepEqual(critical.summary, { pendingCount: '101', groups: [
    { category: 'PROCESS', severity: 'CRITICAL', ageBand: 'AT_LEAST_72H', count: '101' },
  ] });
  assert.deepEqual(await exportOperationalAlerts(db, operations, criticalScope), {
    schemaVersion: 1, ...critical, filters: { ...criticalScope, limit: 100 },
  });
  assert.equal(critical.nextCursor, critical.alerts.at(-1).id);
  const pageSelection = { ...criticalScope, cursor: critical.nextCursor };
  const next = await listOperationalAlerts(db, controller, pageSelection);
  assert.equal(next.alerts.length, 1);
  assert.ok(!critical.alerts.some(row => row.id === next.alerts[0].id));
  assert.deepEqual(next.summary, critical.summary);
  assert.equal(next.nextCursor, undefined);
  assert.deepEqual(await exportOperationalAlerts(db, operations, pageSelection),
    { schemaVersion: 1, ...next, filters: { ...pageSelection, limit: 100 } });
  await assert.rejects(listOperationalAlerts(db, otherController, pageSelection), { code: 'INVALID_OPERATIONAL_ALERT_CURSOR' });
  await assert.rejects(listOperationalAlerts(null, controller, { limit: '101' }), { code: 'INVALID_OPERATIONAL_ALERT_LIMIT' });
  const databaseHigh = await listOperationalAlerts(db, controller, { category: 'DATABASE', severity: 'HIGH' });
  assert.deepEqual(databaseHigh.alerts.map(row => row.reference), [alert.reference, 'FAIXA-25']);
  assert.equal(databaseHigh.summary.pendingCount, '1');
  const agedScope = { ...criticalScope, reference: ' alerta-pagina- ', ageBand: 'AT_LEAST_72H' };
  const aged = await listOperationalAlerts(db, controller, agedScope);
  assert.deepEqual(aged, critical);
  assert.deepEqual(await exportOperationalAlerts(db, operations, agedScope), {
    schemaVersion: 1, ...aged, filters: { ...agedScope, reference: 'alerta-pagina-', limit: 100 },
  });
  assert.deepEqual(await listOperationalAlerts(db, otherController, agedScope), empty);
  assert.deepEqual(await listOperationalAlerts(db, controller, { ...agedScope, reference: '%' }), empty);
  assert.deepEqual(await listOperationalAlerts(db, controller, { ...agedScope, ageBand: 'UNDER_24H' }), empty);
  await assert.rejects(listOperationalAlerts(db, controller, { ageBand: 'OLD' }), { code: 'INVALID_OPERATIONAL_ALERT_AGE_BAND' });
  await assert.rejects(listOperationalAlerts(db, controller, { category: 'UNKNOWN' }), { code: 'INVALID_OPERATIONAL_ALERT_CATEGORY' });
  await assert.rejects(exportOperationalAlerts(db, controller, { severity: '' }), { code: 'INVALID_OPERATIONAL_ALERT_SEVERITY' });
  const exportedOther = await exportOperationalAlerts(db, otherController);
  assert.deepEqual(exportedOther.filters, { status: null, limit: 100 });
  assert.deepEqual(exportedOther.alerts.map(row => row.reference), ['FAIXA-25']);
  assert.equal((await exportOperationalAlerts(db, { ...controller, companyId: 'external' })).summary.pendingCount, '1');
  await assert.rejects(exportOperationalAlerts(db, { ...controller, role: 'requester' }), { code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  await assert.rejects(exportOperationalAlerts(db, controller, { status: 'UNKNOWN' }), { code: 'INVALID_OPERATIONAL_ALERT_STATUS' });
  assert.equal((await listOperationalAlerts(db, controller)).summary.pendingCount, '104');
  assert.equal((await listOperationalAlerts(db, controller, { status: 'ACKNOWLEDGED' })).summary.pendingCount, '1');
  assert.equal((await listOperationalAlerts(db, otherController)).summary.pendingCount, '1');
  assert.equal((await listOperationalAlerts(db, { ...controller, companyId: 'external' })).summary.pendingCount, '1');

  const longOpen = { ...criticalScope, minStageHours: '80' };
  const stagePage = await listOperationalAlerts(db, controller, longOpen);
  assert.ok(stagePage.alerts.every(row => row.stageAgeHours === 80));
  assert.equal(stagePage.summary.pendingCount, '101');
  const nextStage = await exportOperationalAlerts(db, controller, { ...longOpen, cursor: stagePage.nextCursor });
  assert.equal(nextStage.filters.minStageHours, 80);
  assert.equal(nextStage.alerts.length, 1);
  assert.deepEqual(nextStage.summary, stagePage.summary);
  const boundedStage = { ...longOpen, maxStageHours: '80' };
  const boundedStagePage = await listOperationalAlerts(db, controller, boundedStage);
  assert.deepEqual(boundedStagePage, stagePage);
  const boundedStageExport = await exportOperationalAlerts(db, controller, { ...boundedStage, cursor: boundedStagePage.nextCursor });
  assert.deepEqual(boundedStageExport, { ...nextStage, filters: { ...nextStage.filters, maxStageHours: 80 } });
  assert.deepEqual((await listOperationalAlerts(db, controller, { ...criticalScope, maxStageHours: '79' })).alerts, []);
  assert.deepEqual((await listOperationalAlerts(db, controller, { status: 'CLOSED', maxStageHours: '80' })).alerts, []);
  for (const filters of [{ maxStageHours: '80\n' }, { maxStageHours: 87601 }, { minStageHours: 80, maxStageHours: 79 }]) {
    await assert.rejects(listOperationalAlerts(null, controller, filters), { code: 'INVALID_OPERATIONAL_ALERT_MAX_STAGE_HOURS' });
  }
  assert.deepEqual(await listOperationalAlerts(db, controller, { minStageHours: 81 }), empty);
  const oldestOpen = stagePage.alerts[0];
  assert.equal((await act(controller, oldestOpen.id, acknowledge)).stageAgeHours, 0);
  assert.deepEqual(await listOperationalAlerts(db, controller, { status: 'ACKNOWLEDGED', minStageHours: 1 }), empty);
  assert.deepEqual(await listOperationalAlerts(db, controller, { status: 'CLOSED', minStageHours: 0 }), empty);
  assert.equal(closedOnly.alerts[0].stageAgeHours, null);
  await assert.rejects(listOperationalAlerts(null, controller, { minStageHours: '-1' }), { code: 'INVALID_OPERATIONAL_ALERT_MIN_STAGE_HOURS' });

  await db.query(`INSERT INTO erp_operational_alert
    (id, company_id, branch_id, reference, category, severity, summary, evidence_reference, created_by, created_at)
    SELECT gen_random_uuid(), 'co', branch, reference, 'PROCESS', 'LOW', 'Sintoma', 'EVID', 'ops', created_at::timestamptz
    FROM (VALUES ('main', 'DATA-ANTES', '2022-04-01T23:59:59.999999Z'), ('main', 'DATA-INICIO', '2022-04-02T00:00:00Z'),
      ('main', 'DATA-FIM', '2022-04-02T23:59:59.999999Z'), ('main', 'DATA-DEPOIS', '2022-04-03T00:00:00Z'),
      ('other', 'DATA-OUTRA-FILIAL', '2022-04-02T00:00:00Z')) AS examples(branch, reference, created_at)`);
  const dateFilters = { createdFrom: '2022-04-02', createdTo: '2022-04-02', limit: 1, reference: 'DATA-' };
  const datePage = await listOperationalAlerts(db, controller, dateFilters);
  assert.equal(datePage.alerts[0].reference, 'DATA-FIM');
  assert.deepEqual(datePage.statusCounts, { OPEN: '2', ACKNOWLEDGED: '0', CLOSED: '0' });
  const dateNext = await exportOperationalAlerts(db, controller, { ...dateFilters, cursor: datePage.nextCursor });
  assert.equal(dateNext.alerts[0].reference, 'DATA-INICIO');
  assert.deepEqual(dateNext.statusCounts, datePage.statusCounts);
  assert.deepEqual(dateNext.filters, { status: null, ...dateFilters, cursor: datePage.nextCursor });
  for (const invalid of [{ createdFrom: '2022-02-29' }, { createdFrom: '2022-04-03', createdTo: '2022-04-02' }]) {
    await assert.rejects(listOperationalAlerts(null, controller, invalid), { code: 'INVALID_OPERATIONAL_ALERT_CREATION_RANGE' });
  }
  await db.query(`INSERT INTO erp_operational_alert_event
    (alert_id, alert_created_by, action, actor_id, reason, evidence_reference, occurred_at)
    SELECT a.id, a.created_by, action.name, 'reviewer', 'Teste de encerramento no recorte', 'EVID', CASE action.name
      WHEN 'acknowledge' THEN a.created_at + CASE WHEN a.reference = 'DATA-INICIO' THEN interval '10 minutes 59 seconds' ELSE interval '0' END
      ELSE examples.closed_at::timestamptz END
    FROM erp_operational_alert a JOIN (VALUES ('DATA-ANTES', '2022-04-02T00:00:00Z'), ('DATA-INICIO', '2022-04-02T01:59:30Z'),
      ('DATA-FIM', '2022-04-03T00:00:00Z'), ('DATA-OUTRA-FILIAL', '2022-04-02T03:00:00Z')) AS examples(reference, closed_at)
      USING (reference) CROSS JOIN (VALUES ('acknowledge'), ('close')) AS action(name)`);
  await db.query(`INSERT INTO erp_operational_alert_event
    (alert_id, alert_created_by, action, actor_id, reason, occurred_at)
    SELECT id, created_by, 'acknowledge', 'reviewer', 'Reconhecimento no dia posterior', created_at
    FROM erp_operational_alert WHERE reference = 'DATA-DEPOIS'`);
  const acknowledgments = { acknowledgedFrom: '2022-04-02', acknowledgedTo: '2022-04-02', limit: 1, reference: 'DATA-' };
  const acknowledgedPage = await listOperationalAlerts(db, controller, { ...acknowledgments, asOf: '2022-04-02' });
  assert.deepEqual(acknowledgedPage.alerts.map(row => [row.reference, row.status]), [['DATA-FIM', 'ACKNOWLEDGED']]);
  assert.deepEqual(acknowledgedPage.statusCounts, { OPEN: '0', ACKNOWLEDGED: '1', CLOSED: '1' });
  assert.deepEqual(acknowledgedPage.acknowledgment, { count: '2', minimumMinutes: '0', maximumMinutes: '10', averageMinutes: '5' });
  const acknowledgedNext = await exportOperationalAlerts(db, operations, {
    ...acknowledgments, asOf: '2022-04-02', cursor: acknowledgedPage.nextCursor,
  });
  assert.deepEqual(acknowledgedNext.alerts.map(row => [row.reference, row.status]), [['DATA-INICIO', 'CLOSED']]);
  assert.deepEqual(acknowledgedNext.acknowledgment, acknowledgedPage.acknowledgment);
  assert.deepEqual(acknowledgedNext.filters, { status: null, ...acknowledgments, asOf: '2022-04-02', cursor: acknowledgedPage.nextCursor });
  assert.equal((await listOperationalAlerts(db, otherController, acknowledgments)).acknowledgment.count, '1');
  assert.deepEqual((await listOperationalAlerts(db, controller, { ...acknowledgments, asOf: '2022-04-01' })).acknowledgment,
    { count: '0', minimumMinutes: null, maximumMinutes: null, averageMinutes: null });
  await assert.rejects(listOperationalAlerts(db, controller, { ...acknowledgments, acknowledgedTo: '2022-04-01' }),
    { code: 'INVALID_OPERATIONAL_ALERT_ACKNOWLEDGMENT_RANGE' });
  const [beforeAck] = (await listOperationalAlerts(db, controller, { reference: 'DATA-ANTES' })).alerts;
  await assert.rejects(listOperationalAlerts(db, controller, { ...acknowledgments, cursor: beforeAck.id }),
    { code: 'INVALID_OPERATIONAL_ALERT_CURSOR' });
  const closure = { closedFrom: '2022-04-02', closedTo: '2022-04-02', limit: '1', reference: 'DATA-' };
  const closedPage = await listOperationalAlerts(db, controller, closure);
  assert.deepEqual(closedPage.alerts.map(row => row.reference), ['DATA-INICIO']);
  assert.equal(closedPage.summary.pendingCount, '0');
  assert.deepEqual(closedPage.statusCounts, { OPEN: '0', ACKNOWLEDGED: '0', CLOSED: '2' });
  assert.deepEqual(closedPage.resolution, { count: '2', minimumMinutes: '0', maximumMinutes: '119', averageMinutes: '59' });
  const closedNext = await exportOperationalAlerts(db, operations, { ...closure, cursor: closedPage.nextCursor });
  assert.deepEqual(closedNext.alerts.map(row => row.reference), ['DATA-ANTES']);
  assert.deepEqual(closedNext.resolution, closedPage.resolution);
  assert.deepEqual(closedNext.filters, { status: null, ...closure, limit: 1, cursor: closedPage.nextCursor });
  const targetSelection = { ...closure, resolutionTargetMinutes: '119' };
  const targetPage = await listOperationalAlerts(db, controller, targetSelection);
  assert.equal(targetPage.alerts[0].resolutionTargetStatus, 'EXCEEDED');
  assert.deepEqual(targetPage.resolutionTarget, { minutes: 119, withinCount: '1', exceededCount: '1',
    bySeverity: [{ severity: 'LOW', withinCount: '1', exceededCount: '1' }] });
  const targetNext = await exportOperationalAlerts(db, operations, { ...targetSelection, cursor: targetPage.nextCursor });
  assert.deepEqual(targetNext.resolutionTarget, targetPage.resolutionTarget);
  assert.equal(targetNext.filters.resolutionTargetMinutes, 119);
  assert.equal(targetNext.alerts[0].resolutionTargetStatus, 'WITHIN');
  const withinTarget = { ...targetSelection, resolutionTargetStatus: 'WITHIN' };
  const withinPage = await exportOperationalAlerts(db, operations, withinTarget);
  assert.deepEqual(withinPage.alerts.map(row => row.reference), ['DATA-ANTES']);
  assert.equal(withinPage.filteredCount, '1');
  assert.equal(withinPage.filters.resolutionTargetStatus, 'WITHIN');
  assert.deepEqual(withinPage.resolutionTarget, targetPage.resolutionTarget);
  assert.equal(withinPage.resolution.count, '1');
  assert.deepEqual((await listOperationalAlerts(db, controller, { ...withinTarget, cursor: withinPage.alerts[0].id })).alerts, []);
  await assert.rejects(listOperationalAlerts(db, controller, { ...withinTarget, cursor: targetPage.nextCursor }),
    { code: 'INVALID_OPERATIONAL_ALERT_CURSOR' });
  const exceededPage = await listOperationalAlerts(db, controller, { ...targetSelection, resolutionTargetStatus: 'EXCEEDED' });
  assert.deepEqual(exceededPage.alerts.map(row => row.reference), ['DATA-INICIO']);
  assert.equal(exceededPage.filteredCount, '1');
  assert.deepEqual(exceededPage.resolutionTarget, targetPage.resolutionTarget);
  await assert.rejects(listOperationalAlerts(null, controller, { resolutionTargetStatus: 'WITHIN' }),
    { code: 'INVALID_OPERATIONAL_ALERT_RESOLUTION_STATUS' });
  assert.equal((await listOperationalAlerts(db, controller, { ...closure, resolutionTargetMinutes: 120 })).resolutionTarget.withinCount, '2');
  const openTarget = await listOperationalAlerts(db, controller, { status: 'OPEN', limit: 1, resolutionTargetMinutes: 119 });
  assert.equal(openTarget.alerts[0].resolutionTargetStatus, null);
  assert.deepEqual(openTarget.resolutionTarget, { minutes: 119, withinCount: '0', exceededCount: '0', bySeverity: [] });
  assert.equal((await listOperationalAlerts(db, otherController, targetSelection)).resolutionTarget.exceededCount, '1');
  await assert.rejects(listOperationalAlerts(null, controller, { resolutionTargetMinutes: '0' }),
    { code: 'INVALID_OPERATIONAL_ALERT_RESOLUTION_TARGET' });
  const closedEmpty = await listOperationalAlerts(db, controller, { ...closure, status: 'OPEN' });
  assert.deepEqual(closedEmpty.alerts, []);
  assert.deepEqual(closedEmpty.resolution, { count: '0', minimumMinutes: null, maximumMinutes: null, averageMinutes: null });
  assert.equal((await listOperationalAlerts(db, otherController, { closedTo: closure.closedTo })).resolution.count, '1');
  const cutoff = { asOf: '2022-04-02', reference: 'DATA-', limit: 1, resolutionTargetMinutes: 119 };
  const historical = await listOperationalAlerts(db, controller, cutoff);
  assert.deepEqual(historical.statusCounts, { OPEN: '0', ACKNOWLEDGED: '1', CLOSED: '2' });
  assert.equal(historical.alerts[0].reference, 'DATA-FIM');
  assert.equal(historical.alerts[0].status, 'ACKNOWLEDGED');
  assert.equal(historical.alerts[0].stageAgeHours, 0);
  assert.equal(historical.alerts[0].resolutionTargetStatus, null);
  assert.deepEqual(historical.alerts[0].history.map(event => event.action), ['acknowledge']);
  const { resolutionTargetStatus, ...historicalAlert } = historical.alerts[0];
  assert.deepEqual(await exportOperationalAlert(db, controller, historicalAlert.id, cutoff), {
    schemaVersion: 1, asOf: cutoff.asOf, alert: historicalAlert,
  });
  const nextHistorical = await exportOperationalAlerts(db, operations, { ...cutoff, cursor: historical.nextCursor });
  assert.equal(nextHistorical.filters.asOf, cutoff.asOf);
  assert.deepEqual(nextHistorical.statusCounts, historical.statusCounts);
  assert.equal(nextHistorical.alerts[0].resolutionTargetStatus, 'EXCEEDED');
  assert.equal((await listOperationalAlerts(db, controller, { ...cutoff, asOf: '2022-04-01' })).alerts[0].status, 'ACKNOWLEDGED');
  await assert.rejects(exportOperationalAlert(db, controller, historicalAlert.id, { asOf: '2022-04-01' }),
    { statusCode: 404, code: 'OPERATIONAL_ALERT_NOT_FOUND' });
  await assert.rejects(listOperationalAlerts(db, controller, { ...cutoff, asOf: '2022-04-01', cursor: historicalAlert.id }),
    { code: 'INVALID_OPERATIONAL_ALERT_CURSOR' });
  await assert.rejects(listOperationalAlerts(null, controller, { asOf: '2022-02-29' }),
    { code: 'INVALID_OPERATIONAL_ALERT_CUTOFF' });
  for (const invalid of [{ closedFrom: '2022-02-29' }, { closedFrom: '2022-04-03', closedTo: '2022-04-02' }]) {
    await assert.rejects(listOperationalAlerts(null, controller, invalid), { code: 'INVALID_OPERATIONAL_ALERT_CLOSURE_RANGE' });
  }
});

test('detector usa somente respostas elegíveis, separa janelas e aguarda após falha de gravação', async () => {
  const actor = { id: 'person', companyId: 'company', branchId: 'branch' };
  let time = Date.parse('2026-12-20T15:31:00.000Z');
  let attempts = 0;
  const detector = createOperationalErrorDetector({
    async query() {
      attempts += 1;
      if (attempts === 1) throw new Error('database unavailable');
      return { rowCount: 1 };
    },
  }, { now: () => time });
  for (let i = 0; i < 20; i++) {
    await detector.observe(null, '/api/production/orders', 500);
    await detector.observe(actor, '/api/ops/alerts', 500);
    await detector.observe(actor, '/api/session', 500);
    await detector.observe(actor, '/api/production/orders', 400);
  }
  assert.equal(attempts, 0);
  for (let i = 0; i < 9; i++) assert.equal(await detector.observe(actor, '/api/production/orders', 500), false);
  assert.equal(await detector.observe(actor, '/api/production/orders', 500), false);
  assert.equal(attempts, 1);
  time += 29_999;
  assert.equal(await detector.observe(actor, '/api/production/orders', 503), false);
  assert.equal(attempts, 1);
  time += 1;
  assert.equal(await detector.observe(actor, '/api/production/orders', 200), true);
  assert.equal(await detector.observe(actor, '/api/production/orders', 500), false);
  time += 5 * 60 * 1000;
  for (let i = 0; i < 30; i++) await detector.observe(actor, '/api/production/orders', 200);
  for (let i = 0; i < 5; i++) await detector.observe(actor, '/api/production/orders', 500);
  assert.equal(attempts, 2);
});
