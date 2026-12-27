import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { addProjectMilestone, createProject } from './index.mjs';
import { createProjectContract, createProjectMeasurement, exportProjectContract, exportProjectMeasurementDossier, listProjectContracts,
  reviewProjectMeasurement } from './contracts.mjs';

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
  for (const file of ['../platform/001-initial.sql', './014-projects.sql', '../master-data/005-master-data.sql', './104-project-contracts.sql',
    './106-project-billing.sql', './177-project-contract-customer.sql', './178-project-contract-customer-amendments.sql']) {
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
  const exportReport = (actor = reviewer, id = project.id) => transaction(db, client =>
    exportProjectContract(client, actor, id), { consistentSnapshot: true });
  assert.deepEqual(await exportReport(), { schemaVersion: 1, projectId: project.id, contract: null, measurements: [], truncated: false });
  await assert.rejects(exportReport({ ...reviewer, role: 'warehouse' }), { code: 'PROJECT_CONTRACT_ACCESS_DENIED' });
  await assert.rejects(exportReport({ ...reviewer, branchId: 'other' }), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(exportReport({ ...reviewer, companyId: 'external' }), { code: 'PROJECT_NOT_FOUND' });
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
  await db.query(`INSERT INTO erp_project_measurement
    (id, company_id, branch_id, project_id, contract_id, milestone_id, reference, measured_on, amount_minor,
      evidence_reference, reason, created_by, created_at, status, reviewed_by, reviewed_at, review_reason)
    SELECT gen_random_uuid(), $1, $2, $3, $4, $5, 'HIST-' || n, '2027-04-01', 1, 'EVID-HIST', 'Medição anterior',
      $6, '2027-04-01T00:00:00Z', 'REJECTED', $7, '2027-04-02T00:00:00Z', 'Conferência do histórico'
    FROM generate_series(1, 100) n`, [manager.companyId, manager.branchId, project.id, snapshot.contract.id, milestone.id,
    manager.id, reviewer.id]);
  const bounded = await listProjectContracts(db, reviewer, project.id);
  const dossier = JSON.parse(JSON.stringify(await exportReport(reviewer, project.id.toUpperCase())));
  assert.deepEqual(dossier, JSON.parse(JSON.stringify({ schemaVersion: 1, projectId: project.id, ...bounded })));
  assert.equal(dossier.truncated, true);
  assert.equal(dossier.measurements.length, 100);
  assert.equal(dossier.contract.approvedMinor, contract.agreedMinor);
  assert.equal(dossier.measurements[0].reviewedBy, reviewer.id);
  const firstMeasurementPage = await listProjectContracts(db, reviewer, project.id, { status: 'REJECTED', limit: '100' });
  assert.equal(firstMeasurementPage.total, '101');
  const remainderSelection = { status: 'REJECTED', limit: 100, cursor: firstMeasurementPage.nextCursor };
  const remainder = await exportProjectContract(db, reviewer, project.id, remainderSelection);
  assert.equal(remainder.total, '101');
  assert.equal(remainder.nextCursor, null);
  assert.equal(remainder.measurements.length, 1);
  assert.ok(!firstMeasurementPage.measurements.some(row => row.id === remainder.measurements[0].id));
  assert.deepEqual(remainder.contract, snapshot.contract);
  assert.deepEqual(remainder.filters, remainderSelection);
  await assert.rejects(listProjectContracts(db, reviewer, project.id, { cursor: randomUUID() }),
    { code: 'INVALID_PROJECT_MEASUREMENT_CURSOR' });
  const billingId = randomUUID();
  await db.query(`INSERT INTO erp_project_billing (id, company_id, branch_id, project_id, measurement_id, reference, reason, created_by)
    VALUES ($1, $2, $3, $4, $5, 'COBRANCA-01', 'Preparação vinculada', $6)`,
  [billingId, manager.companyId, manager.branchId, project.id, replacement.id, manager.id]);
  const individual = await exportProjectMeasurementDossier(db, reviewer, project.id.toUpperCase(), replacement.id);
  assert.equal(individual.projectId, project.id);
  assert.deepEqual(individual.contract, { id: snapshot.contract.id, reference: contract.reference, currency: 'EUR', agreedMinor: contract.agreedMinor });
  assert.deepEqual(individual.milestone, { id: milestone.id, name: milestone.name, dueDate: '2027-04-15' });
  assert.equal(individual.measurement.amountMinor, contract.agreedMinor);
  assert.equal(individual.measurement.evidenceReference, base.evidenceReference);
  assert.equal(individual.measurement.reviewedBy, reviewer.id);
  assert.deepEqual(individual.billings, [{ id: billingId, reference: 'COBRANCA-01', status: 'PENDING' }]);
  assert.equal(individual.billingsTruncated, false);
  assert.deepEqual((await exportProjectMeasurementDossier(db, reviewer, project.id, first.id)).billings, []);
  await assert.rejects(exportProjectMeasurementDossier(db, { ...reviewer, branchId: 'other' }, project.id, replacement.id),
    { code: 'PROJECT_MEASUREMENT_NOT_FOUND' });
  await assert.rejects(exportProjectMeasurementDossier(db, { ...reviewer, role: 'warehouse' }, project.id, replacement.id),
    { code: 'PROJECT_CONTRACT_ACCESS_DENIED' });
  await assert.rejects(db.query('UPDATE erp_project_measurement SET evidence_reference = $2 WHERE id = $1',
    [replacement.id, 'NOVA-EVIDENCIA']), { code: '55000' });
  await assert.rejects(db.query('DELETE FROM erp_project_contract WHERE project_id = $1', [project.id]), { code: '55000' });
});
