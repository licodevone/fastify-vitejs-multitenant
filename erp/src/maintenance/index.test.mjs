import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { applyWorkOrderAction, createAsset, createWorkOrder, getWorkOrder, listAssets, listWorkOrders } from './index.mjs';
import { applyMaintenancePlanAction, createMaintenancePlan, getMaintenancePlan, listMaintenancePlans } from './plans.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const planner = { id: 'planner', companyId: 'a', branchId: 'sp', role: 'maintenance_planner' };
const tech = { ...planner, id: 'tech', role: 'maintenance_technician' };
const order = { assetCode: 'M-01', type: 'corrective', summary: 'Inspecionar conjunto de acionamento' };

test('valida o perfil, os tipos e as datas antes de acessar o banco', async () => {
  await assert.rejects(createAsset(null, tech, { code: 'M-01', name: 'Máquina de teste' }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(createWorkOrder(null, planner, { ...order, type: 'other' }), { code: 'INVALID_MAINTENANCE_TYPE' });
  // A client stub fails if invoked because a malformed calendar day must fail before querying.
  await assert.rejects(createWorkOrder({ query() { throw new Error('consulta inesperada'); } }, planner,
    { ...order, dueAt: '2026-02-31T08:00:00Z' }), { code: 'INVALID_MAINTENANCE_DATE' });
});

test('opera ordens com isolamento, segregação de funções, reserva exclusiva de indisponibilidade e histórico', { skip: !testUrl }, async t => {
  const schema = `erp_maintenance_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
      './013-maintenance.sql', './037-maintenance-plans.sql', './038-maintenance-plan-timezone.sql']) {
      await client.query(await readFile(new URL(path, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'), ('b', 'Empresa B')");
    await client.query("INSERT INTO erp_branch VALUES ('a', 'sp', 'São Paulo', 'BR-SP'), ('a', 'mg', 'Minas Gerais', 'BR-MG'), ('b', 'sp', 'São Paulo', 'BR-SP')");
  });

  const asset = { code: 'M-01', name: 'Máquina de teste' };
  await createAsset(db, planner, asset);
  await createAsset(db, { ...planner, branchId: 'mg' }, asset);
  await assert.rejects(createAsset(db, planner, asset), { code: 'DUPLICATE_ASSET_CODE' });
  assert.equal((await listAssets(db, tech)).assets.length, 1);
  assert.equal((await listAssets(db, { ...tech, companyId: 'b' })).assets.length, 0);
  const create = (data = order) => transaction(db, client => createWorkOrder(client, planner, data));
  const act = (person, id, action, body) => transaction(db, client => applyWorkOrderAction(client, person, id, action, body));
  const first = await create();
  const second = await create({ ...order, type: 'preventive', dueAt: '2026-12-30T14:00:00Z' });
  await assert.rejects(act(planner, first.id, 'start', { downtime: true }), { code: 'MAINTENANCE_ACCESS_DENIED' });
  await assert.rejects(act({ ...tech, id: planner.id }, first.id, 'start', { downtime: true }), { code: 'MAINTENANCE_SEGREGATION_REQUIRED' });
  await assert.rejects(getWorkOrder(db, { ...tech, branchId: 'mg' }, first.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
  await assert.rejects(getWorkOrder(db, { ...tech, companyId: 'b' }, first.id), { code: 'MAINTENANCE_ORDER_NOT_FOUND' });
  const simultaneous = await Promise.allSettled([
    act(tech, first.id, 'start', { downtime: true }),
    act(tech, second.id, 'start', { downtime: true }),
  ]);
  const running = simultaneous.find(result => result.status === 'fulfilled').value;
  const waiting = running.id === first.id ? second : first;
  assert.equal(simultaneous.find(result => result.status === 'rejected').reason.code, 'ASSET_DOWNTIME_CONFLICT');
  const parallel = await create();
  await act(tech, parallel.id, 'start', { downtime: false });
  const done = await act(tech, running.id, 'finish', { reason: 'Serviço validado' });
  assert.equal(done.status, 'COMPLETED');
  const next = await act(tech, waiting.id, 'start', { downtime: true });
  assert.ok(+next.startedAt >= +done.finishedAt);
  await assert.rejects(act(planner, next.id, 'cancel', {}), { code: 'INVALID_MAINTENANCE_INPUT' });
  await act(planner, next.id, 'cancel', { reason: 'Material indisponível' });
  const detail = await getWorkOrder(db, tech, next.id);
  assert.deepEqual(detail.history.map(({ action, beforeStatus, afterStatus, actorId }) => [action, beforeStatus, afterStatus, actorId]), [
    ['request', null, 'REQUESTED', planner.id], ['start', 'REQUESTED', 'IN_PROGRESS', tech.id],
    ['cancel', 'IN_PROGRESS', 'CANCELLED', planner.id],
  ]);
  assert.equal(detail.history[2].reason, 'Material indisponível');
  assert.ok(+detail.finishedAt >= +detail.startedAt);
  assert.equal((await listWorkOrders(db, tech, { assetCode: 'M-01' })).workOrders.length, 3);
  await assert.rejects(db.query('DELETE FROM erp_maintenance_order_history'), /append-only/);

  await t.test('gera uma ocorrência preventiva por data local e preserva histórico sob concorrência', async () => {
    const input = { assetCode: 'M-01', summary: 'Inspecionar a lubrificação', firstDueOn: '2020-07-01', intervalDays: 7 };
    const createPlan = (actor, data = input) => transaction(db, client => createMaintenancePlan(client, actor, data));
    const actPlan = (actor, id, action, version) => transaction(db,
      client => applyMaintenancePlanAction(client, actor, id, action, { version, reason: 'Ação de teste verificada' }));
    await assert.rejects(createPlan(tech), { code: 'MAINTENANCE_ACCESS_DENIED' });
    await assert.rejects(createPlan(planner, { ...input, firstDueOn: '2020-02-30' }), { code: 'INVALID_MAINTENANCE_PLAN' });
    const pending = await createPlan(planner, { ...input, firstDueOn: '2099-07-01' });
    assert.equal(pending.due, false);
    await assert.rejects(actPlan(planner, pending.id, 'generate', pending.version), { code: 'MAINTENANCE_PLAN_NOT_DUE' });
    const scheduled = await createPlan(planner);
    assert.equal(scheduled.timeZone, 'America/Sao_Paulo');
    assert.equal(scheduled.due, true);
    assert.deepEqual(await listMaintenancePlans(db, { ...tech, branchId: 'mg' }), { plans: [], nextCursor: null });
    assert.equal((await listMaintenancePlans(db, tech)).plans.length, 2);
    await assert.rejects(getMaintenancePlan(db, { ...tech, branchId: 'mg' }, scheduled.id), { code: 'MAINTENANCE_PLAN_NOT_FOUND' });
    await assert.rejects(actPlan(tech, scheduled.id, 'generate', scheduled.version), { code: 'MAINTENANCE_ACCESS_DENIED' });
    assert.equal((await listWorkOrders(db, tech)).workOrders.length, 3);

    const pause = await actPlan(planner, scheduled.id, 'pause', scheduled.version);
    assert.equal(pause.plan.status, 'PAUSED');
    await assert.rejects(actPlan(planner, scheduled.id, 'generate', pause.plan.version), { code: 'MAINTENANCE_PLAN_INVALID_STATE' });
    const resume = await actPlan(planner, scheduled.id, 'resume', pause.plan.version);
    const attempts = await Promise.allSettled([
      actPlan(planner, scheduled.id, 'generate', resume.plan.version),
      actPlan(planner, scheduled.id, 'generate', resume.plan.version),
    ]);
    const generated = attempts.find(attempt => attempt.status === 'fulfilled').value;
    assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.code, 'MAINTENANCE_PLAN_VERSION_CONFLICT');
    assert.equal(generated.plan.nextDueOn, '2020-07-08');
    assert.equal(generated.workOrder.dueAt.toISOString(), '2020-07-01T03:00:00.000Z');
    assert.equal(generated.workOrder.status, 'REQUESTED');
    assert.equal(generated.workOrder.type, 'preventive');
    assert.equal((await listWorkOrders(db, tech)).workOrders.length, 4);
    const history = (await getMaintenancePlan(db, tech, scheduled.id)).history;
    assert.deepEqual(history.map(({ action, version }) => [action, version]), [['generate', 4], ['resume', 3], ['pause', 2], ['create', 1]]);
    assert.equal(history[0].orderId, generated.workOrder.id);
    assert.equal(history[0].dueOn, '2020-07-01');
    await assert.rejects(db.query('UPDATE erp_maintenance_plan_event SET reason = $1 WHERE order_id = $2', ['Alteração', generated.workOrder.id]), /append-only/);

    await db.query("INSERT INTO erp_branch VALUES ('a', 'lis', 'Lisboa', 'PT')");
    const portugal = { ...planner, branchId: 'lis' };
    await createAsset(db, portugal, asset);
    const portuguese = await createPlan(portugal);
    assert.equal(portuguese.timeZone, 'Europe/Lisbon');
    const portugueseOrder = await actPlan(portugal, portuguese.id, 'generate', portuguese.version);
    assert.equal(portugueseOrder.workOrder.dueAt.toISOString(), '2020-06-30T23:00:00.000Z');
    assert.notEqual(portugueseOrder.workOrder.id, generated.workOrder.id);
  });
});
