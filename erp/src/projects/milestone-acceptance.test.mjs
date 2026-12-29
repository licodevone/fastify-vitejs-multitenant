import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createProjectContract, createProjectMeasurement, reviewProjectMeasurement } from './contracts.mjs';
import { addProjectMilestone, createProject } from './index.mjs';
import { exportMilestoneAcceptanceDossier, listMilestoneAcceptances, requestMilestoneAcceptance,
  reviewMilestoneAcceptance } from './milestone-acceptance.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('aceite formal segrega revisão, preserva histórico e vincula somente medição aprovada do próprio marco', { skip: !url }, async t => {
  const schema = `erp_milestone_acceptance_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './014-projects.sql', '../master-data/005-master-data.sql', './104-project-contracts.sql', './177-project-contract-customer.sql', './178-project-contract-customer-amendments.sql',
    './106-project-billing.sql', './114-project-milestone-acceptance.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','BR-MG');`);
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };
  const reviewer = { ...manager, id: 'controller', role: 'controller' };
  const change = action => transaction(db, action);
  const project = await change(client => createProject(client, manager, { name: 'Projeto', budgetMinor: 1000, dueDate: '2027-12-31' }));
  const add = name => change(client => addProjectMilestone(client, manager, project.id, { name, dueDate: '2027-10-31' }));
  const mark = await add('Entrega');
  const otherMark = await add('Outro marco');
  const list = (actor = reviewer, milestone = mark, selection) => listMilestoneAcceptances(db, actor, project.id, milestone.id, selection);
  const submit = (fields = {}, target = mark) => change(client => requestMilestoneAcceptance(client, manager, project.id, target.id,
    { evidenceReference: 'TERMO-01', reason: 'Entrega concluída e documentada', ...fields }));
  const decide = (record, decision, actor = reviewer) => change(client => reviewMilestoneAcceptance(client, actor, project.id, mark.id, record.id,
    { decision, reason: 'Termo conferido' }));
  assert.deepEqual(await list(), { status: 'OPEN', requests: [], eligibleMeasurements: [], truncated: false });
  await assert.rejects(list({ ...reviewer, branchId: 'other' }), { code: 'PROJECT_MILESTONE_NOT_FOUND' });
  await assert.rejects(list({ ...reviewer, role: 'project_member' }), { code: 'PROJECT_MILESTONE_ACCEPTANCE_DENIED' });
  await change(client => createProjectContract(client, manager, project.id, { reference: 'ACORDO', agreedMinor: '1000', reason: 'Escopo revisado' }));
  const measurement = await change(client => createProjectMeasurement(client, manager, project.id, {
    milestoneId: mark.id, reference: 'MED-01', measuredOn: '2027-10-30', amountMinor: '100', evidenceReference: 'DOC-01', reason: 'Medição parcial',
  }));
  await assert.rejects(submit({ measurementId: measurement.id }), { code: 'PROJECT_MILESTONE_ACCEPTANCE_MEASUREMENT' });
  await change(client => reviewProjectMeasurement(client, reviewer, project.id, measurement.id, { decision: 'approve', reason: 'Medição verificada' }));
  assert.deepEqual((await list()).eligibleMeasurements, [{ id: measurement.id, reference: 'MED-01', evidenceReference: 'DOC-01' }]);
  await assert.rejects(submit({ measurementId: measurement.id }, otherMark), { code: 'PROJECT_MILESTONE_ACCEPTANCE_MEASUREMENT' });
  const standalone = await submit({}, otherMark);
  assert.equal(standalone.measurementId, null);
  const standaloneDossier = await exportMilestoneAcceptanceDossier(db, manager, project.id, otherMark.id, standalone.id);
  assert.deepEqual(standaloneDossier, { schemaVersion: 1, projectId: project.id, acceptance: standalone,
    milestone: { id: otherMark.id, name: otherMark.name, dueDate: '2027-10-31' }, measurement: null, contract: null });

  const submissions = await Promise.allSettled([submit(), submit({ measurementId: measurement.id })]);
  const first = submissions.find(result => result.status === 'fulfilled').value;
  assert.equal(submissions.find(result => result.status === 'rejected').reason.code, 'PROJECT_MILESTONE_ACCEPTANCE_CONFLICT');
  const actionSelection = { reviewAction: '1' };
  const diagnose = async (actor = reviewer, requestId = first.id) =>
    (await list(actor, mark, actionSelection)).requests.find(row => row.id === requestId).reviewAction;
  assert.deepEqual(await diagnose(), { allowed: true, blocker: null });
  assert.deepEqual(await diagnose(manager), { allowed: false, blocker: 'PROJECT_MILESTONE_ACCEPTANCE_DENIED' });
  assert.deepEqual(await diagnose({ ...reviewer, id: manager.id }), { allowed: false, blocker: 'PROJECT_MILESTONE_ACCEPTANCE_SEGREGATION' });
  await assert.rejects(list(reviewer, mark, { reviewAction: '0' }), { code: 'PROJECT_MILESTONE_ACCEPTANCE_INVALID_REVIEW_ACTION' });
  await assert.rejects(decide(first, 'approve', { ...reviewer, id: manager.id }), { code: 'PROJECT_MILESTONE_ACCEPTANCE_SEGREGATION' });
  assert.equal((await decide(first, 'reject')).status, 'REJECTED');
  assert.deepEqual(await diagnose(), { allowed: false, blocker: 'PROJECT_MILESTONE_ACCEPTANCE_ALREADY_REVIEWED' });
  assert.equal((await list()).status, 'OPEN');
  const second = await submit({ measurementId: measurement.id });
  assert.equal(second.measurementReference, 'MED-01');
  const dossier = (actor = reviewer, target = mark, record = second) =>
    exportMilestoneAcceptanceDossier(db, actor, project.id, target.id, record.id);
  const pendingDossier = await dossier();
  assert.deepEqual(pendingDossier.acceptance, second);
  const dossierWithReview = await exportMilestoneAcceptanceDossier(db, reviewer, project.id, mark.id, second.id, actionSelection);
  assert.deepEqual(dossierWithReview, { ...pendingDossier, acceptance: { ...second, reviewAction: await diagnose(reviewer, second.id) } });
  assert.deepEqual(dossierWithReview.acceptance.reviewAction, { allowed: true, blocker: null });
  assert.equal(pendingDossier.measurement.id, measurement.id);
  assert.equal(pendingDossier.measurement.amountMinor, '100');
  assert.equal(pendingDossier.measurement.reviewReason, 'Medição verificada');
  assert.deepEqual(pendingDossier.contract, { id: measurement.contractId, reference: 'ACORDO', currency: 'BRL', agreedMinor: '1000' });
  const reviews = await Promise.allSettled([decide(second, 'approve'), decide(second, 'approve')]);
  assert.equal(reviews.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'PROJECT_MILESTONE_ACCEPTANCE_ALREADY_REVIEWED');
  await assert.rejects(submit(), { code: 'PROJECT_MILESTONE_ACCEPTANCE_CONFLICT' });
  const history = await list();
  assert.equal(history.status, 'APPROVED');
  assert.deepEqual(history.requests.map(row => row.status), ['APPROVED', 'REJECTED']);
  assert.equal((await dossier()).acceptance.status, 'APPROVED');
  assert.equal((await dossier(reviewer, mark, first)).acceptance.status, 'REJECTED');
  await assert.rejects(dossier(reviewer, otherMark), { code: 'PROJECT_MILESTONE_ACCEPTANCE_NOT_FOUND' });
  await assert.rejects(dossier({ ...reviewer, branchId: 'other' }), { code: 'PROJECT_MILESTONE_ACCEPTANCE_NOT_FOUND' });
  await assert.rejects(dossier({ ...reviewer, role: 'project_member' }), { code: 'PROJECT_MILESTONE_ACCEPTANCE_DENIED' });
  await assert.rejects(db.query('UPDATE erp_project_milestone_acceptance SET reason = $1 WHERE id = $2', ['Alteração', second.id]), { code: '55000' });
  await assert.rejects(db.query('DELETE FROM erp_project_milestone_acceptance WHERE id = $1', [first.id]), { code: '55000' });
});
