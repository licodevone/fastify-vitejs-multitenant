import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { addProjectMilestone, createProject, reviewProjectTime, submitProjectTime } from './index.mjs';
import { createProjectLaborCost, exportProjectLaborCosts, listProjectLaborCosts, reviewProjectLaborCost } from './costs.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('apuração de trabalho congela horas aprovadas e exige revisão independente com total exato', { skip: !url }, async t => {
  const schema = `erp_project_cost_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './014-projects.sql', './101-project-labor-costs.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'),('co','other','Filial','BR-MG');`);
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };
  const member = { ...manager, id: 'member', role: 'project_member' };
  const reviewer = { ...manager, id: 'controller', role: 'controller' };
  const project = await transaction(db, client => createProject(client, manager, { name: 'Obra', budgetMinor: 120, currency: 'EUR', dueDate: '2027-05-15' }));
  const milestone = await transaction(db, client => addProjectMilestone(client, manager, project.id, { name: 'Execução', dueDate: '2027-04-15' }));
  const time = (workDate, minutes) => transaction(db, client => submitProjectTime(client, member, project.id, {
    milestoneId: milestone.id, workDate, minutes, description: 'Execução',
  }));
  const approveTime = entry => transaction(db, client => reviewProjectTime(client, manager, project.id, entry.id, 'approve', { reason: 'Validado' }));
  const payload = { period: '2027-02', hourlyRateMinor: '9007199254740991', reason: 'Custo de trabalho interno' };
  const create = (input = payload, actor = manager) => transaction(db, client => createProjectLaborCost(client, actor, project.id, input));
  const review = (id, decision, actor = reviewer) => transaction(db, client => reviewProjectLaborCost(client, actor, project.id, id, { decision, reason: 'Conferência' }));
  await assert.rejects(create(), { code: 'PROJECT_LABOR_COST_NO_APPROVED_TIME' });
  await assert.rejects(create({ ...payload, hourlyRateMinor: '9007199254740992' }), { code: 'PROJECT_LABOR_COST_INVALID_RATE' });
  await assert.rejects(create(payload, member), { code: 'PROJECT_LABOR_COST_ACCESS_DENIED' });
  await assert.rejects(listProjectLaborCosts(db, { ...reviewer, branchId: 'other' }, project.id), { code: 'PROJECT_NOT_FOUND' });
  const firstTime = await time('2027-02-01', 61);
  const lastTime = await time('2027-02-28', 61);
  const other = await time('2027-03-01', 300);
  const waiting = await time('2027-02-20', 30);
  await Promise.all([approveTime(firstTime), approveTime(lastTime), approveTime(other)]);
  const attempts = await Promise.allSettled([create(), create()]);
  const cost = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'PROJECT_LABOR_COST_CONFLICT');
  assert.equal(cost.currency, 'EUR');
  assert.equal(cost.entryCount, '2');
  assert.equal(cost.approvedMinutes, '122');
  assert.equal(cost.costMinor, '18314638484640015');
  await assert.rejects(review(cost.id, 'approve', { ...reviewer, id: manager.id }), { code: 'PROJECT_LABOR_COST_SEGREGATION' });
  await approveTime(waiting);
  const decisions = await Promise.allSettled([review(cost.id, 'reject'), review(cost.id, 'reject')]);
  assert.equal(decisions.find(result => result.status === 'fulfilled').value.approvedMinutes, '122');
  assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'PROJECT_LABOR_COST_ALREADY_REVIEWED');
  const replacement = await create({ ...payload, hourlyRateMinor: 3 });
  assert.equal(replacement.approvedMinutes, '152');
  assert.equal(replacement.costMinor, '8');
  assert.equal((await review(replacement.id, 'approve')).status, 'APPROVED');
  assert.deepEqual((await listProjectLaborCosts(db, reviewer, project.id)).costs.map(row => row.status), ['APPROVED', 'REJECTED']);
  await assert.rejects(listProjectLaborCosts(db, reviewer, project.id, { status: '' }), { code: 'PROJECT_LABOR_COST_INVALID_STATUS' });
  await assert.rejects(listProjectLaborCosts(db, member, project.id, { status: 'APPROVED' }), { code: 'PROJECT_LABOR_COST_ACCESS_DENIED' });
  await assert.rejects(listProjectLaborCosts(db, { ...reviewer, branchId: 'other' }, project.id, { status: 'APPROVED' }), { code: 'PROJECT_NOT_FOUND' });
  assert.deepEqual(await listProjectLaborCosts(db, reviewer, project.id, { status: 'PENDING' }), { costs: [], truncated: false });
  await db.query(`INSERT INTO erp_project_labor_cost
    (id, company_id, branch_id, project_id, period, currency, hourly_rate_minor, entry_ids, approved_minutes,
     cost_minor, reason, created_by, status, reviewed_by, reviewed_at, review_reason)
    SELECT seed.id, company_id, branch_id, project_id, DATE '2027-03-01', currency, hourly_rate_minor, entry_ids,
      approved_minutes, cost_minor, reason, created_by, status, reviewed_by, reviewed_at, review_reason
    FROM erp_project_labor_cost CROSS JOIN unnest($2::uuid[]) AS seed(id)
    WHERE erp_project_labor_cost.id = $1`, [cost.id, Array.from({ length: 100 }, () => randomUUID())]);
  const latest = await listProjectLaborCosts(db, reviewer, project.id);
  assert.equal(latest.costs.length, 100);
  assert.ok(latest.costs.every(row => row.status === 'REJECTED'));
  assert.equal(latest.truncated, true);
  assert.equal(latest.nextCursor, latest.costs.at(-1).id);
  const remaining = await listProjectLaborCosts(db, reviewer, project.id, { cursor: latest.nextCursor });
  assert.deepEqual(remaining.costs.map(row => row.id), [replacement.id, cost.id]);
  assert.equal(remaining.nextCursor, null);
  const nextRejected = { status: 'REJECTED', cursor: latest.nextCursor };
  const rejectedPage = await exportProjectLaborCosts(db, reviewer, project.id, nextRejected);
  assert.deepEqual(rejectedPage.filters, nextRejected);
  assert.deepEqual(rejectedPage.costs.map(row => row.id), [cost.id]);
  await assert.rejects(listProjectLaborCosts(db, reviewer, project.id, { cursor: randomUUID() }),
    { code: 'PROJECT_LABOR_COST_INVALID_CURSOR' });
  const anotherProject = await transaction(db, client => createProject(client, manager, {
    name: 'Outra obra', budgetMinor: 120, currency: 'EUR', dueDate: '2027-05-15',
  }));
  await assert.rejects(listProjectLaborCosts(db, reviewer, anotherProject.id, { cursor: latest.nextCursor }),
    { code: 'PROJECT_LABOR_COST_INVALID_CURSOR' });
  const approved = await listProjectLaborCosts(db, manager, project.id, { status: 'APPROVED' });
  assert.deepEqual(approved.costs.map(row => row.id), [replacement.id]);
  assert.equal(approved.truncated, false);
  assert.equal((await listProjectLaborCosts(db, reviewer, project.id, { status: 'REJECTED' })).truncated, true);
  const rejected = await listProjectLaborCosts(db, reviewer, project.id, { status: 'REJECTED' });
  const exported = await exportProjectLaborCosts(db, reviewer, project.id.toUpperCase(), { status: 'REJECTED' });
  assert.deepEqual(exported, { schemaVersion: 1, projectId: project.id, filters: { status: 'REJECTED' }, ...rejected });
  assert.equal(exported.costs[0].costMinor, '18314638484640015');
  assert.equal(exported.costs[0].approvedMinutes, '122');
  assert.equal(exported.costs[0].reviewedBy, reviewer.id);
  const february = { period: '2027-02', status: 'REJECTED' };
  const februaryRejected = await listProjectLaborCosts(db, reviewer, project.id, february);
  assert.deepEqual(februaryRejected.costs.map(row => row.id), [cost.id]);
  assert.equal(februaryRejected.truncated, false);
  assert.deepEqual(await exportProjectLaborCosts(db, reviewer, project.id, february), {
    schemaVersion: 1, projectId: project.id, filters: february, ...februaryRejected,
  });
  assert.equal(februaryRejected.costs[0].costMinor, '18314638484640015');
  assert.deepEqual((await listProjectLaborCosts(db, reviewer, project.id, { period: '2027-02' })).costs.map(row => row.id),
    [replacement.id, cost.id]);
  assert.deepEqual(await listProjectLaborCosts(db, reviewer, project.id, { period: '2027-03', status: 'APPROVED' }),
    { costs: [], truncated: false });
  await assert.rejects(exportProjectLaborCosts(db, reviewer, project.id, { period: '2027-13' }), { code: 'PROJECT_LABOR_COST_INVALID_PERIOD' });
  const range = { status: 'REJECTED', periodFrom: '2027-02', periodTo: '2027-03' };
  const ranged = await listProjectLaborCosts(db, reviewer, project.id, range);
  assert.deepEqual(ranged.costs, rejected.costs);
  assert.deepEqual(ranged.summary, [{ currency: 'EUR', status: 'REJECTED', count: '101', approvedMinutes: '12322',
    costMinor: String(101n * BigInt(cost.costMinor)) }]);
  const rangedExport = await exportProjectLaborCosts(db, reviewer, project.id, { ...range, cursor: ranged.nextCursor });
  assert.deepEqual(rangedExport.filters, { ...range, cursor: ranged.nextCursor });
  assert.deepEqual(rangedExport.costs.map(row => row.id), [cost.id]);
  assert.deepEqual(rangedExport.summary, ranged.summary);
  assert.equal(rangedExport.nextCursor, null);
  assert.deepEqual((await listProjectLaborCosts(db, reviewer, project.id, { ...range, periodFrom: undefined, periodTo: '2027-02' }))
    .costs.map(row => row.id), [cost.id]);
  for (const invalid of [{ ...range, periodFrom: '2027-04' }, { ...range, period: '2027-02' }]) {
    await assert.rejects(listProjectLaborCosts(db, reviewer, project.id, invalid), { code: 'PROJECT_LABOR_COST_INVALID_PERIOD_RANGE' });
  }
  assert.deepEqual(await exportProjectLaborCosts(db, manager, project.id), { schemaVersion: 1, projectId: project.id, filters: { status: null }, ...latest });
  await assert.rejects(exportProjectLaborCosts(db, reviewer, project.id, { status: '' }), { code: 'PROJECT_LABOR_COST_INVALID_STATUS' });
  await assert.rejects(exportProjectLaborCosts(db, member, project.id), { code: 'PROJECT_LABOR_COST_ACCESS_DENIED' });
  await assert.rejects(exportProjectLaborCosts(db, { ...reviewer, branchId: 'other' }, project.id), { code: 'PROJECT_NOT_FOUND' });
  const stored = await db.query('SELECT entry_ids FROM erp_project_labor_cost WHERE id = $1', [cost.id]);
  assert.deepEqual(stored.rows[0].entry_ids, [firstTime.id, lastTime.id]);
  await assert.rejects(db.query('UPDATE erp_project_labor_cost SET reason = $2 WHERE id = $1', [cost.id, 'Alterado']), { code: '55000' });
  const [visibleId, pendingId, futureId] = [randomUUID(), randomUUID(), randomUUID()];
  await db.query(`INSERT INTO erp_project_labor_cost
    (id, company_id, branch_id, project_id, period, currency, hourly_rate_minor, entry_ids, approved_minutes,
     cost_minor, reason, created_by, created_at, status, reviewed_by, reviewed_at, review_reason)
    SELECT historical.id, company_id, branch_id, project_id, historical.period, currency, hourly_rate_minor, entry_ids,
      approved_minutes, cost_minor, reason, created_by, historical.created_at, 'APPROVED', $5, historical.reviewed_at, 'Conferida'
    FROM erp_project_labor_cost CROSS JOIN (VALUES
      ($2::uuid, DATE '2040-02-01', '2040-03-01T12:00:00Z'::timestamptz, '2040-03-01T23:59:59.999999Z'::timestamptz),
      ($3::uuid, DATE '2040-03-01', '2040-03-01T23:59:59Z'::timestamptz, '2040-03-02T00:00:00Z'::timestamptz),
      ($4::uuid, DATE '2040-04-01', '2040-03-02T00:00:00Z'::timestamptz, '2040-03-02T12:00:00Z'::timestamptz)
    ) historical(id, period, created_at, reviewed_at) WHERE erp_project_labor_cost.id = $1`,
  [cost.id, visibleId, pendingId, futureId, reviewer.id]);
  const history = { asOf: '2040-03-01', periodFrom: '2040-02' };
  const historical = await listProjectLaborCosts(db, reviewer, project.id, history);
  assert.deepEqual(historical.costs.map(row => [row.id, row.status, row.reviewedBy, row.reviewReason]),
    [[pendingId, 'PENDING', null, null], [visibleId, 'APPROVED', reviewer.id, 'Conferida']]);
  assert.equal(historical.costs[0].reviewedAt, null);
  assert.deepEqual(historical.summary.map(row => [row.status, row.count, row.costMinor]),
    [['APPROVED', '1', cost.costMinor], ['PENDING', '1', cost.costMinor]]);
  assert.deepEqual(await exportProjectLaborCosts(db, reviewer, project.id, history),
    { schemaVersion: 1, projectId: project.id, filters: { status: null, ...history }, ...historical });
  assert.deepEqual((await listProjectLaborCosts(db, reviewer, project.id, { ...history, status: 'APPROVED' })).costs.map(row => row.id),
    [visibleId]);
  await assert.rejects(listProjectLaborCosts(db, reviewer, project.id, { ...history, cursor: futureId }),
    { code: 'PROJECT_LABOR_COST_INVALID_CURSOR' });
  await assert.rejects(listProjectLaborCosts(db, reviewer, project.id, { asOf: '2040-02-30' }),
    { code: 'PROJECT_LABOR_COST_INVALID_CUTOFF' });
});
