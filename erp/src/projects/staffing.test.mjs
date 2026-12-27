import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createProject } from './index.mjs';
import { createProjectStaffing, exportProjectStaffingSummary, listProjectStaffing, listProjectStaffingCandidates, releaseProjectStaffing } from './staffing.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('alocação respeita vínculo de RH, escopo, prazo e concorrência entre projetos', { skip: !url }, async t => {
  const schema = `erp_staffing_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './014-projects.sql', '../hr/016-hr-registry.sql', './098-project-staffing.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('company', 'Empresa'),('outside','Outra empresa');
    INSERT INTO erp_branch VALUES ('company','main','Matriz','BR-SP'),('company','remote','Filial','BR-MG'),('outside','main','Matriz','BR-SP');`);
  const manager = { companyId: 'company', branchId: 'main', id: 'manager', role: 'project_manager' };
  const controller = { ...manager, id: 'control', role: 'controller' };
  const member = { ...manager, id: 'member', role: 'project_member' };
  const otherBranch = { ...manager, branchId: 'remote' };
  const otherCompany = { ...manager, companyId: 'outside' };
  const projects = [];
  for (const name of ['Migração', 'Capacitação']) projects.push(await createProject(db, manager, { name, budgetMinor: 0, dueDate: '2027-06-30' }));
  const staff = randomUUID();
  const inactive = randomUUID();
  const foreign = randomUUID();
  const team = randomUUID();
  const position = randomUUID();
  const assignment = randomUUID();
  await db.query(`INSERT INTO erp_hr_team (id,company_id,branch_id,name,created_by) VALUES ($1,'company','main','Implantação','hr')`, [team]);
  await db.query(`INSERT INTO erp_hr_position (id,company_id,branch_id,team_id,title,created_by)
    VALUES ($1,'company','main',$2,'Analista','hr')`, [position, team]);
  await db.query(`INSERT INTO erp_hr_collaborator (id,company_id,branch_id,code,name,created_by)
    VALUES ($1,'company','main','COL-1','Ana','hr'),($2,'company','main','COL-2','Pedro','hr'),
      ($3,'company','remote','COL-3','Rita','hr')`, [staff, inactive, foreign]);
  await db.query(`INSERT INTO erp_hr_assignment (id,company_id,branch_id,collaborator_id,position_id,starts_on,
    ends_on,created_by,ended_by,ended_at,end_reason) VALUES
    ($1,'company','main',$2,$3,'2027-04-01','2027-06-01','hr','hr',clock_timestamp(),'Fim da atribuição')`, [assignment, staff, position]);
  const input = { collaboratorId: staff, startsOn: '2027-05-01', endsOn: '2027-05-15', weeklyMinutes: 1800, reason: 'Etapa do projeto' };
  const assign = (actor, projectId, payload = input) => transaction(db, client => createProjectStaffing(client, actor, projectId, payload));
  const release = (actor, projectId, id) => transaction(db, client => releaseProjectStaffing(client, actor, projectId, id, { reason: 'Replanejamento' }));
  await assert.rejects(assign(otherBranch, projects[0].id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(listProjectStaffing(db, otherCompany, projects[0].id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(listProjectStaffing(db, member, projects[0].id), { code: 'PROJECT_STAFFING_ACCESS_DENIED' });
  await assert.rejects(exportProjectStaffingSummary(db, otherBranch, projects[0].id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(exportProjectStaffingSummary(db, otherCompany, projects[0].id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(exportProjectStaffingSummary(db, member, projects[0].id), { code: 'PROJECT_STAFFING_ACCESS_DENIED' });
  assert.deepEqual(await exportProjectStaffingSummary(db, controller, projects[0].id.toUpperCase()), {
    schemaVersion: 1, projectId: projects[0].id, byPosition: [],
  });
  await assert.rejects(assign(controller, projects[0].id), { code: 'PROJECT_STAFFING_ACCESS_DENIED' });
  await assert.rejects(assign(manager, projects[0].id, { ...input, collaboratorId: inactive }), { code: 'PROJECT_STAFFING_INACTIVE_COLLABORATOR' });
  await assert.rejects(assign(manager, projects[0].id, { ...input, collaboratorId: foreign }), { code: 'PROJECT_STAFFING_COLLABORATOR_NOT_FOUND' });
  await assert.rejects(assign(manager, projects[0].id, { ...input, endsOn: '2027-06-01' }), { code: 'PROJECT_STAFFING_INACTIVE_COLLABORATOR' });
  await assert.rejects(assign(manager, projects[0].id, { ...input, endsOn: '2027-07-01' }), { code: 'PROJECT_STAFFING_DEADLINE' });
  await assert.rejects(assign(manager, projects[0].id, { ...input, weeklyMinutes: 2401 }), { code: 'INVALID_PROJECT_STAFFING_INPUT' });
  assert.deepEqual((await listProjectStaffingCandidates(db, manager, projects[0].id, input)).collaborators, [{ id: staff, code: 'COL-1', name: 'Ana' }]);

  const attempts = await Promise.allSettled(projects.map(project => assign(manager, project.id)));
  const allocation = attempts.find(outcome => outcome.status === 'fulfilled').value;
  const blocked = attempts.find(outcome => outcome.status === 'rejected');
  assert.equal(blocked.reason.code, 'PROJECT_STAFFING_OVERLAP');
  assert.equal(allocation.weeklyMinutes, 1800);
  assert.equal(allocation.collaboratorName, 'Ana');
  assert.equal((await listProjectStaffing(db, controller, allocation.projectId)).allocations[0].status, 'ALLOCATED');
  assert.deepEqual(await exportProjectStaffingSummary(db, controller, allocation.projectId), {
    schemaVersion: 1, projectId: allocation.projectId,
    byPosition: [{ positionTitle: 'Analista', allocatedCount: '1', releasedCount: '0', allocatedWeeklyMinutes: '1800' }],
  });
  const alternate = projects.find(project => project.id !== allocation.projectId);
  await assert.rejects(assign(manager, alternate.id, { ...input, startsOn: '2027-05-15', endsOn: '2027-05-16' }), { code: 'PROJECT_STAFFING_OVERLAP' });
  assert.deepEqual((await listProjectStaffingCandidates(db, manager, alternate.id, input)).collaborators, []);
  assert.equal((await assign(manager, alternate.id, { ...input, startsOn: '2027-05-16', endsOn: '2027-05-16' })).status, 'ALLOCATED');
  await assert.rejects(release(manager, alternate.id, allocation.id), { code: 'PROJECT_STAFFING_NOT_FOUND' });
  const releaseAttempts = await Promise.allSettled(Array.from({ length: 2 }, () => release(manager, allocation.projectId, allocation.id)));
  assert.equal(releaseAttempts.find(outcome => outcome.status === 'fulfilled').value.status, 'RELEASED');
  assert.equal(releaseAttempts.find(outcome => outcome.status === 'rejected').reason.code, 'PROJECT_STAFFING_ALREADY_RELEASED');
  assert.equal((await assign(manager, alternate.id)).status, 'ALLOCATED');
  assert.deepEqual((await exportProjectStaffingSummary(db, manager, allocation.projectId)).byPosition, [
    { positionTitle: 'Analista', allocatedCount: '0', releasedCount: '1', allocatedWeeklyMinutes: '0' },
  ]);
  assert.deepEqual((await exportProjectStaffingSummary(db, manager, alternate.id)).byPosition, [
    { positionTitle: 'Analista', allocatedCount: '2', releasedCount: '0', allocatedWeeklyMinutes: '3600' },
  ]);
  await assert.rejects(db.query('UPDATE erp_project_staffing SET weekly_minutes = 1 WHERE id = $1', [allocation.id]), { code: '55000' });
  await assert.rejects(db.query('DELETE FROM erp_project_staffing_release WHERE staffing_id = $1', [allocation.id]), { code: '55000' });
  // O recorte precisa localizar a liberação antiga mesmo após a primeira página de alocações.
  await db.query(`INSERT INTO erp_project_staffing (id, company_id, branch_id, project_id, collaborator_id, assignment_id,
      starts_on, ends_on, weekly_minutes, reason, created_by, created_at)
    SELECT id, 'company', 'main', $1, $2, $3, '2027-05-20', '2027-05-20', 60, 'Alocação sintética', 'manager',
      clock_timestamp() + interval '1 minute' FROM unnest($4::uuid[]) AS id`,
  [allocation.projectId, staff, assignment, Array.from({ length: 101 }, () => randomUUID())]);
  assert.ok((await listProjectStaffing(db, manager, allocation.projectId)).allocations.every(row => row.status === 'ALLOCATED'));
  const allocated = await listProjectStaffing(db, manager, allocation.projectId, { status: 'ALLOCATED' });
  assert.equal(allocated.allocations.length, 100);
  assert.equal(allocated.truncated, true);
  const released = await listProjectStaffing(db, controller, allocation.projectId, { status: 'RELEASED' });
  assert.deepEqual(released.allocations.map(({ id, status }) => ({ id, status })), [{ id: allocation.id, status: 'RELEASED' }]);
  assert.equal(released.truncated, false);
  for (const plannedOn of [input.startsOn, input.endsOn]) {
    const dateSelection = await listProjectStaffing(db, controller, allocation.projectId, { plannedOn });
    assert.deepEqual(dateSelection.allocations.map(row => row.id), [allocation.id]);
    assert.equal(dateSelection.truncated, false);
    assert.deepEqual(await listProjectStaffing(db, controller, allocation.projectId, { plannedOn, status: 'ALLOCATED' }), {
      allocations: [], truncated: false,
    });
    assert.deepEqual(await exportProjectStaffingSummary(db, controller, allocation.projectId, { plannedOn }), {
      schemaVersion: 1, projectId: allocation.projectId, filters: { plannedOn },
      byPosition: [{ positionTitle: 'Analista', allocatedCount: '0', releasedCount: '1', allocatedWeeklyMinutes: '0' }],
    });
  }
  const plannedOn = '2027-05-20';
  const plannedRange = { plannedFrom: '2027-05-19', plannedTo: plannedOn };
  const rangeReport = await exportProjectStaffingSummary(db, manager, allocation.projectId, plannedRange);
  assert.deepEqual(rangeReport.filters, plannedRange);
  assert.deepEqual(rangeReport.byPosition, [{ positionTitle: 'Analista', allocatedCount: '101', releasedCount: '0', allocatedWeeklyMinutes: '6060' }]);
  const rangeAllocations = await listProjectStaffing(db, manager, allocation.projectId, { ...plannedRange, status: 'ALLOCATED' });
  assert.equal(rangeAllocations.allocations.length, 100);
  assert.equal(rangeAllocations.truncated, true);
  const selection = { ...plannedRange, status: 'ALLOCATED', limit: '100' };
  const firstPage = await listProjectStaffing(db, manager, allocation.projectId, selection);
  assert.deepEqual(firstPage.allocations, rangeAllocations.allocations);
  assert.equal(firstPage.total, '101');
  assert.equal(firstPage.nextCursor, firstPage.allocations.at(-1).id);
  const lastPage = await listProjectStaffing(db, controller, allocation.projectId, { ...selection, cursor: firstPage.nextCursor });
  assert.equal(lastPage.total, '101');
  assert.equal(lastPage.allocations.length, 1);
  assert.ok(firstPage.allocations.every(row => row.id !== lastPage.allocations[0].id));
  assert.equal(lastPage.nextCursor, null);
  assert.equal(lastPage.truncated, false);
  await assert.rejects(listProjectStaffing(db, manager, alternate.id, { ...selection, cursor: firstPage.nextCursor }),
    { code: 'INVALID_PROJECT_STAFFING_CURSOR' });
  await assert.rejects(listProjectStaffing(null, controller, allocation.projectId, { limit: '101' }),
    { code: 'INVALID_PROJECT_STAFFING_LIMIT' });
  assert.deepEqual((await exportProjectStaffingSummary(db, manager, allocation.projectId, { plannedTo: '2027-05-19', plannedFrom: '2027-05-19' })).byPosition, []);
  await assert.rejects(listProjectStaffing(db, manager, allocation.projectId, { ...plannedRange, plannedOn }),
    { code: 'INVALID_PROJECT_STAFFING_PLANNED_WINDOW' });
  assert.deepEqual((await exportProjectStaffingSummary(db, manager, allocation.projectId, { plannedOn })).byPosition, [
    { positionTitle: 'Analista', allocatedCount: '101', releasedCount: '0', allocatedWeeklyMinutes: '6060' },
  ]);
  assert.deepEqual((await exportProjectStaffingSummary(db, manager, allocation.projectId, { plannedOn: '2027-05-19' })).byPosition, []);
  await assert.rejects(listProjectStaffing(db, manager, allocation.projectId, { plannedOn: '2027-02-30' }),
    { code: 'INVALID_PROJECT_STAFFING_PLANNED_DATE' });
  await assert.rejects(exportProjectStaffingSummary(db, manager, allocation.projectId, { plannedOn: '' }),
    { code: 'INVALID_PROJECT_STAFFING_PLANNED_DATE' });
  await assert.rejects(listProjectStaffing(db, manager, allocation.projectId, { status: 'UNKNOWN' }), { code: 'INVALID_PROJECT_STAFFING_STATUS' });
  await assert.rejects(listProjectStaffing(db, otherBranch, allocation.projectId, { status: 'RELEASED' }), { code: 'PROJECT_NOT_FOUND' });
  assert.deepEqual((await exportProjectStaffingSummary(db, manager, allocation.projectId)).byPosition, [
    { positionTitle: 'Analista', allocatedCount: '101', releasedCount: '1', allocatedWeeklyMinutes: '6060' },
  ]);
});
