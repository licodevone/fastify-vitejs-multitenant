import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnOperationalAlert, createOperationalAlert, listOperationalAlerts } from './alerts.mjs';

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
  const create = (actor, payload = input) => transaction(db, client => createOperationalAlert(client, actor, payload));
  const act = (actor, id, payload) => transaction(db, client => actOnOperationalAlert(client, actor, id, payload));
  await assert.rejects(create(controller), { code: 'OPERATIONAL_ALERT_ACCESS_DENIED' });
  await assert.rejects(create(operations, { ...input, category: 'UNKNOWN' }), { code: 'INVALID_OPERATIONAL_ALERT_INPUT' });

  const detected = await Promise.allSettled([create(operations), create(operations, { ...input, reference: input.reference.toLowerCase() })]);
  const alert = detected.find(result => result.status === 'fulfilled').value;
  assert.equal(detected.find(result => result.status === 'rejected').reason.code, 'OPERATIONAL_ALERT_DUPLICATE');
  assert.equal(alert.status, 'OPEN');
  assert.deepEqual(alert.history, []);
  assert.deepEqual(await listOperationalAlerts(db, otherController), { alerts: [], truncated: false });
  assert.deepEqual(await listOperationalAlerts(db, { ...controller, companyId: 'external' }), { alerts: [], truncated: false });
  assert.equal((await listOperationalAlerts(db, operations, { status: 'OPEN' })).alerts[0].id, alert.id);

  const close = { action: 'close', reason: 'Restabelecimento verificado', evidenceReference: 'EVID-RESTAURO' };
  const acknowledge = { action: 'acknowledge', reason: 'Triagem concluída' };
  await assert.rejects(act(controller, alert.id, close), { code: 'OPERATIONAL_ALERT_STATE' });
  await assert.rejects(act(otherController, alert.id, acknowledge), { code: 'OPERATIONAL_ALERT_NOT_FOUND' });
  await assert.rejects(act({ ...operations, role: 'controller' }, alert.id, acknowledge), { code: 'OPERATIONAL_ALERT_SEGREGATION' });

  const acknowledged = await Promise.allSettled([act(controller, alert.id, acknowledge), act(controller, alert.id, acknowledge)]);
  assert.equal(acknowledged.find(result => result.status === 'rejected').reason.code, 'OPERATIONAL_ALERT_STATE');
  assert.equal(acknowledged.find(result => result.status === 'fulfilled').value.status, 'ACKNOWLEDGED');
  await assert.rejects(act(controller, alert.id, { ...close, evidenceReference: undefined }), { code: 'INVALID_OPERATIONAL_ALERT_INPUT' });
  const closed = await act(controller, alert.id, close);
  assert.equal(closed.status, 'CLOSED');
  assert.deepEqual(closed.history.map(row => [row.action, row.evidenceReference, row.actorId]), [
    ['acknowledge', null, controller.id], ['close', close.evidenceReference, controller.id],
  ]);
  assert.equal((await listOperationalAlerts(db, controller, { status: 'CLOSED' })).alerts[0].id, alert.id);
  assert.deepEqual(await listOperationalAlerts(db, controller, { status: 'OPEN' }), { alerts: [], truncated: false });
  await assert.rejects(db.query('UPDATE erp_operational_alert SET summary = $1 WHERE id = $2', ['Editado', alert.id]));
  await assert.rejects(db.query('DELETE FROM erp_operational_alert_event WHERE alert_id = $1', [alert.id]));
});
