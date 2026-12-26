import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createProjectBudgetRevision, exportProjectBudgetRevisions, listProjectBudgetRevisions, reviewProjectBudgetRevision } from './budget-revisions.mjs';
import { createProject, listProjects } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('revisão orçamentária preserva o orçamento original, segrega decisões e protege o histórico', { skip: !url }, async t => {
  const schema = `erp_project_budget_qa_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  for (const file of ['../platform/001-initial.sql', './014-projects.sql', './122-project-budget-revisions.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','BR-MG');`);
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };
  const controller = { ...manager, id: 'controller', role: 'controller' };
  const write = (fn, ...args) => transaction(db, client => fn(client, ...args));
  const project = await write(createProject, manager, { name: 'Obra', budgetMinor: 125, currency: 'EUR', dueDate: '2027-12-31' });
  const proposal = amountMinor => ({ amountMinor, evidenceReference: 'MEM-01', reason: 'Memória de custos' });
  const propose = amount => write(createProjectBudgetRevision, manager, project.id, proposal(amount));
  const decide = (actor, revision, decision = 'approve') => write(reviewProjectBudgetRevision, actor, project.id, revision.id,
    { decision, reason: 'Conferência do orçamento' });
  const list = (actor = manager, status) => listProjectBudgetRevisions(db, actor, project.id, { status });
  const exportRegistry = (actor = manager, status) => exportProjectBudgetRevisions(db, actor, project.id.toUpperCase(), { status });

  assert.deepEqual((await list()).budget, { currency: 'EUR', originalAmountMinor: '125', amountMinor: '125' });
  assert.deepEqual(await exportRegistry(), { schemaVersion: 1, projectId: project.id, ...await list() });
  await assert.rejects(list({ ...controller, branchId: 'other' }), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(list({ ...controller, role: 'project_member' }), { code: 'PROJECT_BUDGET_REVISION_DENIED' });
  await assert.rejects(exportRegistry({ ...controller, branchId: 'other' }), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(exportRegistry({ ...controller, companyId: 'another' }), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(exportRegistry({ ...controller, role: 'project_member' }), { code: 'PROJECT_BUDGET_REVISION_DENIED' });
  await assert.rejects(propose('9007199254740992'), { code: 'PROJECT_BUDGET_REVISION_INVALID_AMOUNT' });
  await assert.rejects(propose('125'), { code: 'PROJECT_BUDGET_REVISION_UNCHANGED' });
  const attempts = await Promise.allSettled([propose('130'), propose('135')]);
  const first = attempts.find(item => item.status === 'fulfilled').value;
  assert.equal(attempts.find(item => item.status === 'rejected').reason.code, 'PROJECT_BUDGET_REVISION_CONFLICT');
  assert.equal(first.previousAmountMinor, '125');
  await assert.rejects(decide({ ...controller, id: manager.id }, first), { code: 'PROJECT_BUDGET_REVISION_SEGREGATION' });
  await decide(controller, first, 'reject');
  assert.equal((await list()).budget.amountMinor, '125');

  const second = await propose('9007199254740991');
  const decisions = await Promise.allSettled([decide(controller, second), decide(controller, second)]);
  assert.equal(decisions.find(item => item.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(decisions.find(item => item.status === 'rejected').reason.code, 'PROJECT_BUDGET_REVISION_ALREADY_REVIEWED');
  assert.deepEqual((await list()).budget, { currency: 'EUR', originalAmountMinor: '125', amountMinor: '9007199254740991' });
  const exported = await exportRegistry(controller);
  assert.deepEqual(exported, { schemaVersion: 1, projectId: project.id, ...await list(controller) });
  assert.equal(exported.revisions[0].proposedAmountMinor, '9007199254740991');
  assert.equal(exported.revisions[0].reviewedBy, controller.id);
  assert.deepEqual(exported.revisions.map(row => row.status), ['APPROVED', 'REJECTED']);
  assert.equal((await listProjects(db, manager))[0].budgetMinor, Number.MAX_SAFE_INTEGER);

  const third = await propose('0');
  assert.equal(third.previousAmountMinor, '9007199254740991');
  await db.query('UPDATE erp_project SET budget_minor = 100 WHERE id = $1', [project.id]);
  await assert.rejects(decide(controller, third), { code: 'PROJECT_BUDGET_REVISION_STALE' });
  assert.equal((await list()).revisions[0].status, 'PENDING');
  await decide(controller, third, 'reject');
  assert.equal((await list()).budget.amountMinor, '100');
  await assert.rejects(db.query('DELETE FROM erp_project_budget_revision WHERE id = $1', [second.id]), { code: '55000' });

  const review = { decision: 'reject', reason: 'Cenário de paginação' };
  await transaction(db, async client => {
    for (let index = 0; index < 100; index += 1) {
      const revision = await createProjectBudgetRevision(client, manager, project.id, proposal('135'));
      await reviewProjectBudgetRevision(client, controller, project.id, revision.id, review);
    }
  });
  assert.ok(!(await list()).revisions.some(row => row.id === second.id));
  const firstPage = await listProjectBudgetRevisions(db, controller, project.id, { limit: '100' });
  assert.equal(firstPage.total, '103');
  const nextSelection = { limit: '100', cursor: firstPage.nextCursor };
  const nextPage = await listProjectBudgetRevisions(db, controller, project.id, nextSelection);
  assert.deepEqual(nextPage.revisions.map(row => row.id), [third.id, second.id, first.id]);
  assert.equal(nextPage.total, firstPage.total);
  assert.equal(nextPage.nextCursor, null);
  assert.deepEqual(await exportProjectBudgetRevisions(db, controller, project.id, nextSelection), {
    schemaVersion: 1, projectId: project.id, filters: { ...nextSelection, limit: 100 }, ...nextPage,
  });
  await assert.rejects(listProjectBudgetRevisions(db, controller, project.id, { cursor: randomUUID() }),
    { code: 'PROJECT_BUDGET_REVISION_INVALID_CURSOR' });
  const approved = await list(controller, 'APPROVED');
  assert.deepEqual(approved.budget, { currency: 'EUR', originalAmountMinor: '125', amountMinor: '100' });
  assert.deepEqual(approved.revisions, [exported.revisions[0]]);
  assert.equal(approved.truncated, false);
  assert.deepEqual(await exportRegistry(controller, 'APPROVED'),
    { schemaVersion: 1, projectId: project.id, filters: { status: 'APPROVED' }, ...approved });
  assert.equal((await list(manager, 'REJECTED')).truncated, true);
  assert.deepEqual((await list(manager, 'PENDING')).revisions, []);
  await assert.rejects(list(manager, 'DRAFT'), { code: 'PROJECT_BUDGET_REVISION_INVALID_STATUS' });
  await assert.rejects(exportRegistry({ ...controller, branchId: 'other' }, 'APPROVED'), { code: 'PROJECT_NOT_FOUND' });
});
