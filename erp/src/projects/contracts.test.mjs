import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { addProjectMilestone, createProject } from './index.mjs';
import { createProjectContract, createProjectMeasurement, listProjectContracts, reviewProjectMeasurement } from './contracts.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('medições preservam evidência, escopo, revisão independente e limite acumulado exato', { skip: !url }, async t => {
  const schema = `erp_project_contract_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './014-projects.sql', './104-project-contracts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','BR-MG');`);
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };
  const reviewer = { ...manager, id: 'controller', role: 'controller' };
  const project = await transaction(db, client => createProject(client, manager, { name: 'Execução', budgetMinor: 120, currency: 'EUR', dueDate: '2027-05-15' }));
  const milestone = await transaction(db, client => addProjectMilestone(client, manager, project.id, { name: 'Entrega', dueDate: '2027-04-15' }));
  const contract = { reference: 'ACORDO-01', agreedMinor: '9007199254740991', reason: 'Escopo pactuado internamente' };
  const register = input => transaction(db, client => createProjectContract(client, manager, project.id, input));
  const base = { milestoneId: milestone.id, measuredOn: '2027-04-15', amountMinor: '4503599627370496', evidenceReference: 'ACEITE-1', reason: 'Entrega parcial' };
  const measure = (reference, input = {}) => transaction(db, client => createProjectMeasurement(client, manager, project.id, { ...base, ...input, reference }));
  const review = (id, decision, actor = reviewer) => transaction(db, client => reviewProjectMeasurement(client, actor, project.id, id, { decision, reason: 'Conferência independente' }));
  await assert.rejects(measure('MED-ANTES'), { code: 'PROJECT_CONTRACT_REQUIRED' });
  await assert.rejects(register({ ...contract, agreedMinor: '9007199254740992' }), { code: 'INVALID_PROJECT_CONTRACT_AMOUNT' });
  assert.equal((await register(contract)).currency, 'EUR');
  await assert.rejects(register({ ...contract, reference: 'OUTRO-ACORDO' }), { code: 'PROJECT_CONTRACT_CONFLICT' });
  await assert.rejects(listProjectContracts(db, { ...reviewer, branchId: 'other' }, project.id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(measure('SEM-MARCO', { milestoneId: randomUUID() }), { code: 'PROJECT_MILESTONE_NOT_FOUND' });
  await assert.rejects(measure('PRAZO', { measuredOn: '2027-05-16' }), { code: 'PROJECT_MEASUREMENT_AFTER_DUE_DATE' });
  const race = await Promise.allSettled([measure('MED-01'), measure('MED-02')]);
  const first = race.find(item => item.status === 'fulfilled').value;
  assert.equal(race.find(item => item.status === 'rejected').reason.code, 'PROJECT_MEASUREMENT_EXCEEDS_CONTRACT');
  assert.equal((await listProjectContracts(db, reviewer, project.id)).contract.availableMinor, '4503599627370495');
  await assert.rejects(review(first.id, 'approve', { ...reviewer, id: manager.id }), { code: 'PROJECT_MEASUREMENT_SEGREGATION' });
  assert.equal((await review(first.id, 'reject')).status, 'REJECTED');
  await assert.rejects(measure(first.reference.toLowerCase()), { code: 'PROJECT_MEASUREMENT_CONFLICT' });

  const replacement = await measure('MED-03', { amountMinor: contract.agreedMinor });
  const decisions = await Promise.allSettled([review(replacement.id, 'approve'), review(replacement.id, 'approve')]);
  assert.equal(decisions.find(item => item.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(decisions.find(item => item.status === 'rejected').reason.code, 'PROJECT_MEASUREMENT_ALREADY_REVIEWED');
  const snapshot = await listProjectContracts(db, reviewer, project.id);
  assert.deepEqual(
    [snapshot.contract.approvedMinor, snapshot.contract.pendingMinor, snapshot.contract.availableMinor],
    [contract.agreedMinor, '0', '0'],
  );
  assert.deepEqual(snapshot.measurements.map(item => item.status), ['APPROVED', 'REJECTED']);
  await assert.rejects(db.query('UPDATE erp_project_measurement SET evidence_reference = $2 WHERE id = $1',
    [replacement.id, 'NOVA-EVIDENCIA']), { code: '55000' });
  await assert.rejects(db.query('DELETE FROM erp_project_contract WHERE project_id = $1', [project.id]), { code: '55000' });
});
