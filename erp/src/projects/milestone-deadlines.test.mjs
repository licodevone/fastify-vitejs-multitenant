import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createProjectContract, createProjectMeasurement, reviewProjectMeasurement } from './contracts.mjs';
import { addProjectMilestone, createProject } from './index.mjs';
import { exportProjectMilestoneDeadlines, listProjectMilestoneDeadlines, searchMilestoneDeadlineProjects } from './milestone-deadlines.mjs';
import { requestMilestoneAcceptance, reviewMilestoneAcceptance } from './milestone-acceptance.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };

test('protege a fila e valida o recorte antes de consultar o banco', async () => {
  await assert.rejects(listProjectMilestoneDeadlines(null, { ...manager, role: 'project_member' }),
    { code: 'PROJECT_MILESTONE_DEADLINE_ACCESS_DENIED' });
  await assert.rejects(listProjectMilestoneDeadlines(null, manager, { days: '181' }),
    { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_FILTER' });
  await assert.rejects(listProjectMilestoneDeadlines(null, manager, { status: 'APPROVED' }),
    { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_FILTER' });
  await assert.rejects(exportProjectMilestoneDeadlines(null, { ...manager, role: 'project_member' }),
    { code: 'PROJECT_MILESTONE_DEADLINE_ACCESS_DENIED' });
  await assert.rejects(exportProjectMilestoneDeadlines(null, manager, { acceptance: 'UNKNOWN' }),
    { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_FILTER' });
  await assert.rejects(exportProjectMilestoneDeadlines(null, manager, { acceptanceTiming: 'PENDING' }),
    { code: 'INVALID_PROJECT_MILESTONE_ACCEPTANCE_TIMING' });
  for (const projectId of ['', 'invalid-id', [randomUUID()]]) {
    await assert.rejects(listProjectMilestoneDeadlines(null, manager, { projectId }),
      { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_FILTER' });
  }
  for (const limit of ['', '101', 1.5, ['2']]) {
    await assert.rejects(listProjectMilestoneDeadlines(null, manager, { limit }),
      { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_LIMIT' });
  }
  for (const cursor of [[], `2026-02-30|${randomUUID()}`, '2026-12-01|invalid']) {
    await assert.rejects(listProjectMilestoneDeadlines(null, manager, { cursor }),
      { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_CURSOR' });
  }
  await assert.rejects(searchMilestoneDeadlineProjects(null, { ...manager, role: 'project_member' }),
    { code: 'PROJECT_MILESTONE_DEADLINE_ACCESS_DENIED' });
  for (const q of ['x'.repeat(121), ['projeto'], 'x\0']) {
    await assert.rejects(searchMilestoneDeadlineProjects(null, manager, { q }),
      { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_SEARCH' });
  }
});

test('reúne prazos locais e evidências por filial sem inferir conclusão do marco', { skip: !url }, async t => {
  const schema = `erp_milestone_deadlines_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    './014-projects.sql', '../master-data/005-master-data.sql', './104-project-contracts.sql', './177-project-contract-customer.sql', './178-project-contract-customer-amendments.sql', './106-project-billing.sql', './114-project-milestone-acceptance.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','PT');
    INSERT INTO erp_accounting_policy (company_id,time_zone) VALUES ('co','Pacific/Honolulu');`);
  const { rows: [dates] } = await db.query(`SELECT to_char(local_day - 1,'YYYY-MM-DD') AS yesterday,
    to_char(local_day,'YYYY-MM-DD') AS today, to_char(local_day + 1,'YYYY-MM-DD') AS tomorrow,
    to_char(local_day + 20,'YYYY-MM-DD') AS later
    FROM (SELECT (statement_timestamp() AT TIME ZONE 'Pacific/Honolulu')::date AS local_day) clock`);
  const reviewer = { ...manager, id: 'reviewer', role: 'controller' };
  const other = { ...manager, branchId: 'other' };
  const buildProject = (actor, name) => transaction(db, client => createProject(client, actor, { name, budgetMinor: 1000, dueDate: dates.later }));
  const add = (actor, project, name, dueDate) => transaction(db, client => addProjectMilestone(client, actor, project.id, { name, dueDate }));
  const project = await buildProject(manager, 'Execução');
  const past = await add(manager, project, 'Ontem', dates.yesterday);
  const current = await add(manager, project, 'Hoje', dates.today);
  const next = await add(manager, project, 'Amanhã', dates.tomorrow);
  await add(manager, project, 'Fora da janela', dates.later);
  const outside = await buildProject(other, 'Outra filial');
  const foreignMark = await add(other, outside, 'Marco externo', dates.today);
  await transaction(db, client => createProjectContract(client, manager, project.id,
    { reference: 'ACORDO-01', agreedMinor: '1000', reason: 'Escopo' }));
  const measure = reference => transaction(db, client => createProjectMeasurement(client, manager, project.id, {
    milestoneId: past.id, reference, measuredOn: dates.yesterday, amountMinor: '100', evidenceReference: `DOC-${reference}`, reason: 'Entrega parcial',
  }));
  const approved = await measure('MED-01');
  await transaction(db, client => reviewProjectMeasurement(client, reviewer, project.id, approved.id,
    { decision: 'approve', reason: 'Evidência conferida' }));
  const pending = await measure('MED-02');

  const queue = await listProjectMilestoneDeadlines(db, reviewer, { days: '1' });
  assert.equal(queue.timeZone, 'Pacific/Honolulu');
  assert.equal(queue.asOf, dates.today);
  assert.equal(queue.through, dates.tomorrow);
  assert.deepEqual(queue.milestones.map(row => [row.id, row.deadlineStatus, row.daysUntilDue]), [
    [past.id, 'OVERDUE', -1], [current.id, 'DUE_TODAY', 0], [next.id, 'UPCOMING', 1],
  ]);
  assert.deepEqual(queue.projectSummary, [{ projectId: project.id, projectName: 'Execução', open: '3',
    awaitingAcceptance: '0', accepted: '0', overdue: '1', dueToday: '1', upcoming: '1' }]);
  const first = queue.milestones[0];
  assert.equal(first.projectName, 'Execução');
  assert.deepEqual(first.measurementCounts, { pending: '1', approved: '1', rejected: '0' });
  assert.equal(first.latestEvidence.id, pending.id);
  assert.equal(first.latestApprovedEvidence.id, approved.id);
  assert.equal(first.latestApprovedEvidence.evidenceReference, 'DOC-MED-01');
  assert.equal(first.latestApprovedEvidence.reviewReason, 'Evidência conferida');
  assert.equal(first.acceptanceStatus, 'OPEN');
  assert.equal(queue.milestones[1].latestEvidence, null);
  assert.equal(queue.truncated, false);
  const readySelection = { days: 1, projectId: project.id, approvedEvidence: 'WITH_APPROVED' };
  const withEvidence = await listProjectMilestoneDeadlines(db, reviewer, readySelection);
  assert.deepEqual(withEvidence.milestones.map(row => [row.id, row.latestEvidence.id, row.latestApprovedEvidence.id]),
    [[past.id, pending.id, approved.id]]);
  assert.equal(withEvidence.projectSummary[0].open, '1');
  assert.deepEqual(await exportProjectMilestoneDeadlines(db, reviewer, readySelection), {
    schemaVersion: 1, ...withEvidence, filters: { ...readySelection, status: 'ALL', acceptance: 'ALL' },
  });
  const missingSelection = { ...readySelection, approvedEvidence: 'WITHOUT_APPROVED', limit: 1 };
  const missingFirst = await listProjectMilestoneDeadlines(db, reviewer, missingSelection);
  assert.deepEqual(missingFirst.milestones.map(row => row.id), [current.id]);
  assert.equal(missingFirst.projectSummary[0].open, '2');
  assert.ok(missingFirst.nextCursor);
  const missingNext = await listProjectMilestoneDeadlines(db, reviewer, { ...missingSelection, cursor: missingFirst.nextCursor });
  assert.deepEqual(missingNext.milestones.map(row => row.id), [next.id]);
  assert.deepEqual(missingNext.projectSummary, missingFirst.projectSummary);
  assert.deepEqual((await listProjectMilestoneDeadlines(db, other, readySelection)).milestones, []);
  await assert.rejects(listProjectMilestoneDeadlines(null, reviewer, { approvedEvidence: 'PENDING' }),
    { code: 'INVALID_PROJECT_MILESTONE_APPROVED_EVIDENCE' });
  assert.deepEqual((await listProjectMilestoneDeadlines(db, manager, { status: 'UPCOMING', days: 1 })).milestones.map(row => row.id), [next.id]);
  const external = await listProjectMilestoneDeadlines(db, other);
  assert.equal(external.timeZone, 'Europe/Lisbon');
  assert.deepEqual(external.milestones.map(row => row.id), [foreignMark.id]);
  assert.deepEqual(external.projectSummary.map(row => row.projectId), [outside.id]);
  const acceptance = await transaction(db, client => requestMilestoneAcceptance(client, manager, project.id, past.id,
    { measurementId: approved.id, evidenceReference: 'TERMO-01', reason: 'Solicitar aceite formal' }));
  const beforeDecision = await listProjectMilestoneDeadlines(db, manager, { limit: 1, projectId: project.id });
  assert.equal(beforeDecision.milestones[0].id, past.id);
  const pendingAcceptance = await listProjectMilestoneDeadlines(db, reviewer, { acceptance: 'PENDING' });
  assert.deepEqual(pendingAcceptance.milestones.map(row => row.id), [past.id]);
  const aging = { days: 1, minOverdueDays: '1', projectId: project.id, limit: 1 };
  const overduePending = await listProjectMilestoneDeadlines(db, reviewer, aging);
  assert.deepEqual(overduePending.milestones.map(row => row.id), [past.id]);
  assert.equal(overduePending.projectSummary[0].maxOverdueDays, 1);
  assert.deepEqual((await listProjectMilestoneDeadlines(db, reviewer, { ...aging, minOverdueDays: '2' })).projectSummary, []);
  assert.deepEqual(pendingAcceptance.projectSummary, [{ projectId: project.id, projectName: 'Execução', open: '0',
    awaitingAcceptance: '1', accepted: '0', overdue: '1', dueToday: '0', upcoming: '0' }]);
  await transaction(db, client => reviewMilestoneAcceptance(client, reviewer, project.id, past.id, acceptance.id,
    { decision: 'approve', reason: 'Termo conferido' }));
  const accepted = await listProjectMilestoneDeadlines(db, reviewer, { acceptance: 'APPROVED' });
  assert.deepEqual(accepted.milestones.map(row => [row.id, row.deadlineStatus, row.acceptanceStatus, row.acceptanceId]),
    [[past.id, 'OVERDUE', 'APPROVED', acceptance.id]]);
  assert.ok(accepted.milestones[0].acceptedAt);
  assert.deepEqual((await listProjectMilestoneDeadlines(db, reviewer, aging)).milestones, []);
  assert.deepEqual(accepted.projectSummary, [{ projectId: project.id, projectName: 'Execução', open: '0',
    awaitingAcceptance: '0', accepted: '1', overdue: '0', dueToday: '0', upcoming: '0' }]);
  const afterDecision = await listProjectMilestoneDeadlines(db, manager,
    { projectId: project.id, days: 1, acceptance: 'OPEN', cursor: beforeDecision.nextCursor });
  assert.deepEqual(afterDecision.milestones.map(row => row.id), [current.id, next.id]);

  const crowded = await buildProject(manager, 'Outro projeto');
  await db.query(`INSERT INTO erp_project_milestone (id, company_id, branch_id, project_id, name, due_date, created_by)
    SELECT gen_random_uuid(), $1, $2, $3, 'Marco ' || n, $4, $5 FROM generate_series(1, 105) AS n`,
  [manager.companyId, manager.branchId, crowded.id, dates.yesterday, manager.id]);
  const truncated = await listProjectMilestoneDeadlines(db, manager, { days: 1, status: 'OVERDUE', acceptance: 'OPEN' });
  assert.equal(truncated.milestones.length, 100);
  assert.equal(truncated.truncated, true);
  assert.deepEqual(truncated.projectSummary, [{ projectId: crowded.id, projectName: 'Outro projeto', open: '105',
    awaitingAcceptance: '0', accepted: '0', overdue: '105', dueToday: '0', upcoming: '0' }]);
  const agingCrowded = { ...aging, projectId: crowded.id };
  const firstAged = await listProjectMilestoneDeadlines(db, reviewer, agingCrowded);
  const nextAged = await exportProjectMilestoneDeadlines(db, reviewer, { ...agingCrowded, cursor: firstAged.nextCursor });
  assert.deepEqual(nextAged.projectSummary, firstAged.projectSummary);
  assert.equal(nextAged.projectSummary[0].overdue, '105');
  assert.equal(nextAged.filters.minOverdueDays, 1);
  await assert.rejects(listProjectMilestoneDeadlines(null, reviewer, { minOverdueDays: '0' }), { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_AGE' });
  const narrowed = await listProjectMilestoneDeadlines(db, reviewer, { projectId: project.id.toUpperCase(), days: 1, acceptance: 'OPEN' });
  assert.deepEqual(narrowed.milestones.map(row => row.id), [current.id, next.id]);
  assert.equal(narrowed.truncated, false);
  assert.deepEqual(narrowed.projectSummary, [{ projectId: project.id, projectName: 'Execução', open: '2',
    awaitingAcceptance: '0', accepted: '0', overdue: '0', dueToday: '1', upcoming: '1' }]);
  const milestoneSelection = { days: 1, acceptance: 'OPEN', milestoneId: current.id.toUpperCase(), milestoneName: ` ${current.name.toUpperCase()} ` };
  const matchingMilestone = await listProjectMilestoneDeadlines(db, reviewer, milestoneSelection);
  assert.deepEqual(matchingMilestone.milestones.map(row => row.id), [current.id]);
  assert.deepEqual(matchingMilestone.projectSummary, [{ projectId: project.id, projectName: 'Execução', open: '1',
    awaitingAcceptance: '0', accepted: '0', overdue: '0', dueToday: '1', upcoming: '0' }]);
  assert.deepEqual(await exportProjectMilestoneDeadlines(db, reviewer, milestoneSelection), {
    schemaVersion: 1, ...matchingMilestone,
    filters: { ...milestoneSelection, status: 'ALL', projectId: null, milestoneId: current.id, milestoneName: current.name.toUpperCase() },
  });
  assert.deepEqual((await listProjectMilestoneDeadlines(db, reviewer, { ...milestoneSelection, milestoneName: '%' })).milestones, []);
  assert.deepEqual((await listProjectMilestoneDeadlines(db, reviewer, { ...milestoneSelection, projectId: outside.id })).milestones, []);
  await assert.rejects(listProjectMilestoneDeadlines(null, reviewer, { milestoneId: `${current.id}\n` }),
    { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_FILTER' });
  const crowdedOnly = await listProjectMilestoneDeadlines(db, manager, { projectId: crowded.id, days: 1, acceptance: 'OPEN' });
  assert.equal(crowdedOnly.truncated, true);
  assert.deepEqual(crowdedOnly.projectSummary, truncated.projectSummary);
  const otherBranch = await listProjectMilestoneDeadlines(db, reviewer, { projectId: outside.id });
  assert.deepEqual(otherBranch.milestones, []);
  assert.deepEqual(otherBranch.projectSummary, []);
  const exported = await exportProjectMilestoneDeadlines(db, manager, {
    projectId: crowded.id.toUpperCase(), days: '1', status: 'OVERDUE', acceptance: 'OPEN',
  });
  assert.deepEqual(exported, {
    schemaVersion: 1, ...truncated,
    filters: { projectId: crowded.id, days: 1, status: 'OVERDUE', acceptance: 'OPEN' },
  });
  const exportedOutside = await exportProjectMilestoneDeadlines(db, reviewer, { projectId: outside.id });
  assert.deepEqual(exportedOutside, {
    schemaVersion: 1, ...otherBranch,
    filters: { projectId: outside.id, days: 30, status: 'ALL', acceptance: 'ALL' },
  });
  const continuation = { projectId: crowded.id, days: 1, acceptance: 'OPEN', limit: '5', cursor: crowdedOnly.nextCursor.toUpperCase() };
  const lastPage = await listProjectMilestoneDeadlines(db, manager, continuation);
  assert.equal(lastPage.milestones.length, 5);
  assert.equal(lastPage.nextCursor, null);
  assert.deepEqual(lastPage.projectSummary, crowdedOnly.projectSummary);
  const allIds = [...crowdedOnly.milestones, ...lastPage.milestones].map(row => row.id);
  assert.equal(new Set(allIds).size, 105);
  assert.deepEqual(allIds, allIds.toSorted());
  assert.deepEqual(await exportProjectMilestoneDeadlines(db, manager, continuation), {
    schemaVersion: 1, ...lastPage,
    filters: { ...continuation, status: 'ALL', limit: 5, cursor: crowdedOnly.nextCursor },
  });
  for (const position of [{ cursor: `${dates.today}|${foreignMark.id}` },
    { cursor: `${dates.today}|${crowdedOnly.milestones.at(-1).id}` }, { cursor: crowdedOnly.nextCursor, projectId: project.id }]) {
    await assert.rejects(listProjectMilestoneDeadlines(db, manager, position),
      { code: 'INVALID_PROJECT_MILESTONE_DEADLINE_CURSOR' });
  }

  await db.query(`INSERT INTO erp_project (id, company_id, branch_id, name, budget_minor, currency, due_date, created_by)
    SELECT gen_random_uuid(), $1, $2, 'Apoio ' || n, 1000, 'BRL', $3, $4 FROM generate_series(1, 101) AS n`,
  [manager.companyId, manager.branchId, dates.later, manager.id]);
  const broadSearch = await searchMilestoneDeadlineProjects(db, reviewer);
  assert.equal(broadSearch.projects.length, 100);
  assert.equal(broadSearch.truncated, true);
  assert.ok(!broadSearch.projects.some(row => row.id === project.id));
  const scopedSearch = await searchMilestoneDeadlineProjects(db, reviewer, { q: '  EXEC  ' });
  assert.deepEqual(scopedSearch, { projects: [{ id: project.id, name: project.name }], truncated: false });
  await buildProject(manager, project.name);
  assert.equal((await searchMilestoneDeadlineProjects(db, reviewer, { q: project.name })).projects.length, 2);
  assert.deepEqual(await searchMilestoneDeadlineProjects(db, reviewer, { q: project.id.toUpperCase() }), scopedSearch);
  assert.deepEqual(await searchMilestoneDeadlineProjects(db, reviewer, { q: outside.id }), { projects: [], truncated: false });
  const projectOnly = await listProjectMilestoneDeadlines(db, reviewer, { projectId: scopedSearch.projects[0].id, days: '1' });
  assert.deepEqual(projectOnly.milestones.map(row => row.id), [past.id, current.id, next.id]);
  const literalName = await buildProject(manager, 'Entrega 100%');
  assert.deepEqual((await searchMilestoneDeadlineProjects(db, reviewer, { q: '%' })).projects,
    [{ id: literalName.id, name: literalName.name }]);
  assert.deepEqual(await searchMilestoneDeadlineProjects(db, reviewer, { q: 'Outra filial' }), { projects: [], truncated: false });

  const onTime = await add(manager, project, 'Aceite no fim do dia', dates.yesterday);
  const onTimeAcceptanceId = randomUUID();
  await db.query(`INSERT INTO erp_project_milestone_acceptance
    (id, company_id, branch_id, project_id, milestone_id, evidence_reference, reason, created_by, created_at)
    VALUES ($1, 'co', 'main', $2, $3, 'TERMO-02', 'Solicitar aceite', 'manager', $4::date::timestamp AT TIME ZONE 'Pacific/Honolulu')`,
  [onTimeAcceptanceId, project.id, onTime.id, dates.yesterday]);
  await db.query(`UPDATE erp_project_milestone_acceptance SET status = 'APPROVED', reviewed_by = 'reviewer',
    review_reason = 'Termo aprovado', reviewed_at = ($2::date + time '23:59:59') AT TIME ZONE 'Pacific/Honolulu' WHERE id = $1`,
  [onTimeAcceptanceId, dates.yesterday]);
  const onTimeSelection = { projectId: project.id, acceptanceTiming: 'ON_TIME' };
  const onTimeQueue = await listProjectMilestoneDeadlines(db, reviewer, onTimeSelection);
  assert.deepEqual(onTimeQueue.milestones.map(row => [row.id, row.acceptanceTiming]), [[onTime.id, 'ON_TIME']]);
  assert.equal(new Date(onTimeQueue.milestones[0].acceptedAt).toISOString().slice(0, 10), dates.today);
  assert.deepEqual(await exportProjectMilestoneDeadlines(db, reviewer, onTimeSelection), {
    schemaVersion: 1, ...onTimeQueue, filters: { ...onTimeSelection, days: 30, status: 'ALL', acceptance: 'ALL' },
  });
  const lateQueue = await listProjectMilestoneDeadlines(db, reviewer, { ...onTimeSelection, acceptanceTiming: 'LATE' });
  assert.deepEqual(lateQueue.milestones.map(row => [row.id, row.acceptanceTiming]), [[past.id, 'LATE']]);
  const timingSelection = { ...onTimeSelection, acceptanceTiming: 'ALL', limit: 1 };
  const timingPage = await listProjectMilestoneDeadlines(db, reviewer, timingSelection);
  const nextTimingPage = await listProjectMilestoneDeadlines(db, reviewer, { ...timingSelection, cursor: timingPage.nextCursor });
  assert.equal(timingPage.projectSummary[0].accepted, '2');
  assert.deepEqual(nextTimingPage.projectSummary, timingPage.projectSummary);
  assert.deepEqual([...timingPage.milestones, ...nextTimingPage.milestones].map(row => row.id).sort(), [onTime.id, past.id].sort());
});
