import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { addProjectMilestone, createProject, exportProjectPortfolio, listProjects, reviewProjectTime, submitProjectTime } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('projetos isolam filial e apontamentos, somam minutos exatos e bloqueiam revisão dupla', { skip: !url }, async t => {
  const schema = `erp_project_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './014-projects.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };
  const member = { ...manager, id: 'member', role: 'project_member' };
  const colleague = { ...member, id: 'colleague' };
  const external = { ...manager, companyId: 'other' };
  const scoped = { ...manager, branchId: 'other' };
  const projectDraft = { name: 'Implantação', budgetMinor: Number.MAX_SAFE_INTEGER, dueDate: '2027-03-15' };
  const create = (actor, draft = projectDraft) => transaction(db, client => createProject(client, actor, draft));
  const milestone = (actor, projectId, dueDate = '2027-02-15') => transaction(db, client =>
    addProjectMilestone(client, actor, projectId, { name: 'Planejamento', dueDate }));
  const submit = (actor, projectId, milestoneId, minutes) => transaction(db, client =>
    submitProjectTime(client, actor, projectId, { milestoneId, workDate: '2026-12-21', minutes, description: 'Preparação' }));
  const review = (actor, projectId, entryId, action) => transaction(db, client =>
    reviewProjectTime(client, actor, projectId, entryId, action, { reason: 'Conferência concluída' }));

  await assert.rejects(create(member), { code: 'PROJECT_ACCESS_DENIED' });
  await assert.rejects(create(manager, { ...projectDraft, dueDate: '2027-02-30' }), { code: 'INVALID_PROJECT_DATE' });
  const project = await create(manager);
  const second = await create(manager);
  assert.equal(project.budgetMinor, Number.MAX_SAFE_INTEGER);
  assert.equal(project.currency, 'BRL');
  assert.equal(project.approvedMinutes, '0');
  assert.deepEqual(await listProjects(db, external), []);
  assert.deepEqual(await listProjects(db, scoped), []);
  await assert.rejects(milestone(scoped, project.id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(milestone(manager, project.id, '2027-04-01'), { code: 'PROJECT_MILESTONE_DEADLINE' });
  const mark = await milestone(manager, project.id);
  await assert.rejects(submit(member, second.id, mark.id, 20), { code: 'PROJECT_MILESTONE_NOT_FOUND' });
  await assert.rejects(submit(member, project.id, mark.id, 4.5), { code: 'INVALID_PROJECT_MINUTES' });
  const entry = await submit(member, project.id, mark.id, 127);
  const rejected = await submit(colleague, project.id, mark.id, 45);
  await assert.rejects(review({ ...member, role: 'project_manager' }, project.id, entry.id, 'approve'), { code: 'PROJECT_TIME_SEGREGATION' });
  await assert.rejects(review(manager, second.id, entry.id, 'approve'), { code: 'PROJECT_TIME_NOT_FOUND' });
  const attempts = await Promise.allSettled([1, 2].map(() => review(manager, project.id, entry.id, 'approve')));
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'PROJECT_TIME_DECIDED');
  await review(manager, project.id, rejected.id, 'reject');
  const report = (await listProjects(db, manager)).find(row => row.id === project.id);
  assert.equal(report.approvedMinutes, '127');
  assert.equal(report.timeEntryCount, '2');
  assert.deepEqual(report.milestones, [mark]);
  assert.equal(report.timeEntries.find(row => row.id === entry.id).reviewedBy, manager.id);
  await db.query(`INSERT INTO erp_project (id, company_id, branch_id, name, budget_minor, currency, due_date, created_by, created_at)
    SELECT gen_random_uuid(), 'co', 'main', 'Projeto recente ' || n, 0, 'BRL', '2027-03-15', 'manager', clock_timestamp()
    FROM generate_series(1, 100) n`);
  await create(scoped, { ...projectDraft, name: projectDraft.name + ' fora da filial' });
  await create(external, { ...projectDraft, name: projectDraft.name + ' fora da empresa' });
  assert.ok(!(await listProjects(db, manager)).some(row => row.id === project.id));
  assert.deepEqual((await listProjects(db, manager, { q: '  IMPLANTAÇÃO ' })).map(row => row.id), [second.id, project.id]);
  assert.deepEqual(await listProjects(db, manager, { q: '%' }), []);
  assert.deepEqual(await listProjects(db, manager, { q: project.id.toUpperCase() }), [report]);
  const [memberProject] = await listProjects(db, member, { q: project.id });
  assert.deepEqual(memberProject.timeEntries.map(row => row.id), [entry.id]);
  assert.equal(memberProject.timeEntryCount, '1');
  await assert.rejects(listProjects(db, manager, { q: 'a'.repeat(121) }), { code: 'INVALID_PROJECT_SEARCH' });
  await assert.rejects(listProjects(db, { ...manager, role: 'purchaser' }, { q: project.id }), { code: 'PROJECT_ACCESS_DENIED' });
  const selectedPortfolio = await exportProjectPortfolio(db, manager, { q: '  IMPLANTAÇÃO ' });
  assert.deepEqual(selectedPortfolio, { schemaVersion: 1, filters: { q: 'IMPLANTAÇÃO' }, truncated: false,
    projects: [second, project].map(({ id, name, budgetMinor, currency, dueDate }) =>
      ({ id, name, budgetMinor, currency, dueDate, approvedMinutes: id === project.id ? '127' : '0' })),
  });
  const allProjects = await exportProjectPortfolio(db, manager);
  assert.equal(allProjects.truncated, true);
  assert.deepEqual(allProjects.filters, { q: null });
  assert.deepEqual(allProjects.projects.map(row => row.id), (await listProjects(db, manager)).map(row => row.id));
  assert.deepEqual((await exportProjectPortfolio(db, colleague, { q: project.id })).projects,
    [{ ...selectedPortfolio.projects[1], approvedMinutes: '0' }]);
  assert.deepEqual((await exportProjectPortfolio(db, scoped, { q: project.id })).projects, []);
  assert.deepEqual((await exportProjectPortfolio(db, external, { q: project.id })).projects, []);
  await assert.rejects(exportProjectPortfolio(db, manager, { q: 'a'.repeat(121) }), { code: 'INVALID_PROJECT_SEARCH' });
  await assert.rejects(exportProjectPortfolio(db, { ...manager, role: 'purchaser' }), { code: 'PROJECT_ACCESS_DENIED' });
});
