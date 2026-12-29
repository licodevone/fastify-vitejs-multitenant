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
  const actionable = await listProjectContracts(db, reviewer, project.id, { reviewAction: '1' });
  assert.deepEqual(actionable.measurements[0].reviewAction, { allowed: true, blocker: null });
  const creatorReview = await listProjectContracts(db, { ...reviewer, id: manager.id }, project.id, { reviewAction: '1' });
  assert.deepEqual(creatorReview.measurements[0].reviewAction, { allowed: false, blocker: 'PROJECT_MEASUREMENT_SEGREGATION' });
  const managerReview = await listProjectContracts(db, manager, project.id, { reviewAction: '1' });
  assert.deepEqual(managerReview.measurements[0].reviewAction, { allowed: false, blocker: 'PROJECT_CONTRACT_ACCESS_DENIED' });
  const decisionDossier = await exportProjectMeasurementDossier(db, reviewer, project.id, first.id, { reviewAction: '1' });
  assert.deepEqual(decisionDossier.reviewAction, actionable.measurements[0].reviewAction);
  const actionExport = await exportProjectContract(db, reviewer, project.id, { reviewAction: '1' });
  assert.deepEqual(actionExport, { schemaVersion: 1, projectId: project.id, filters: { reviewAction: '1' }, ...actionable });
  await assert.rejects(listProjectContracts(db, reviewer, project.id, { reviewAction: '0' }),
    { code: 'INVALID_PROJECT_MEASUREMENT_REVIEW_ACTION' });
  await assert.rejects(review(first.id, 'approve', { ...reviewer, id: manager.id }), { code: 'PROJECT_MEASUREMENT_SEGREGATION' });
  assert.equal((await review(first.id, 'reject')).status, 'REJECTED');
  assert.equal((await exportProjectMeasurementDossier(db, reviewer, project.id, first.id, { reviewAction: '1' })).reviewAction.blocker,
    'PROJECT_MEASUREMENT_ALREADY_REVIEWED');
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

  await t.test('reconstitui saldo, medições e tomador no último instante da data UTC', async () => {
    const historicalProject = await createProject(db, manager, { name: 'Histórico', budgetMinor: 100, currency: 'EUR', dueDate: '2027-02-01' });
    const mark = await addProjectMilestone(db, manager, historicalProject.id, { name: 'Marco histórico', dueDate: '2027-01-31' });
    const [contractId, customerId, approved, laterReview, laterCapture] = Array.from({ length: 5 }, () => randomUUID());
    await db.query(`INSERT INTO erp_project_contract
      (id, company_id, branch_id, project_id, currency, reference, agreed_minor, reason, created_by, created_at)
      VALUES ($1,'co','main',$2,'EUR','ACORDO-HIST',100,'Acordo histórico','manager','2027-01-01T00:00:00Z')`,
    [contractId, historicalProject.id]);
    await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind)
      VALUES ($1,'co','Tomador histórico','12345678000199','customer')`, [customerId]);
    await db.query(`INSERT INTO erp_project_contract_customer_amendment
      (contract_id, company_id, branch_id, project_id, customer_id, customer_name, customer_version, reason, created_by, created_at)
      VALUES ($1,'co','main',$2,$3,'Tomador histórico',1,'Vínculo após o corte','manager','2027-01-03T00:00:00Z')`,
    [contractId, historicalProject.id, customerId]);
    await db.query(`INSERT INTO erp_project_measurement
      (id, company_id, branch_id, project_id, contract_id, milestone_id, reference, measured_on, amount_minor,
        evidence_reference, reason, created_by, created_at, status, reviewed_by, reviewed_at, review_reason)
      VALUES ($4,'co','main',$1,$2,$3,'MED-A','2027-01-01',25,'EVID-A','Entrega','manager',
          '2027-01-01T23:00:00Z','APPROVED','controller','2027-01-02T23:59:59.999999Z','Aprovada no corte'),
        ($5,'co','main',$1,$2,$3,'MED-B','2027-01-02',35,'EVID-B','Entrega','manager',
          '2027-01-02T23:59:59.999999Z','REJECTED','controller','2027-01-03T00:00:00Z','Rejeitada depois'),
        ($6,'co','main',$1,$2,$3,'MED-C','2027-01-02',40,'EVID-C','Entrega','manager',
          '2027-01-03T00:00:00Z','PENDING',NULL,NULL,NULL)`,
    [historicalProject.id, contractId, mark.id, approved, laterReview, laterCapture]);
    const list = filters => listProjectContracts(db, reviewer, historicalProject.id, filters);
    const asOf = '2027-01-02';
    const filters = { asOf, status: 'PENDING', limit: 1 };
    const report = await list(filters);
    assert.equal(report.asOf, asOf);
    assert.equal(report.total, '1');
    assert.equal(report.nextCursor, null);
    assert.equal(report.contract.customer, null);
    assert.equal(report.contract.customerAmendment, null);
    assert.deepEqual([report.contract.pendingMinor, report.contract.approvedMinor, report.contract.availableMinor], ['35', '25', '40']);
    assert.deepEqual(report.measurements.map(row => [row.id, row.status, row.reviewedBy, row.reviewedAt, row.reviewReason]),
      [[laterReview, 'PENDING', null, null, null]]);
    assert.deepEqual(await exportProjectContract(db, reviewer, historicalProject.id, filters),
      { schemaVersion: 1, projectId: historicalProject.id, filters, ...report });
    const [billingAtCutoff, billingAfterCutoff] = [randomUUID(), randomUUID()];
    await db.query(`INSERT INTO erp_project_billing
      (id, company_id, branch_id, project_id, measurement_id, reference, reason, created_by, created_at)
      VALUES ($1, 'co', 'main', $2, $3, 'COBRANCA-HIST', 'Primeira proposta', 'manager', '2027-01-02T23:59:59.999999Z')`,
    [billingAtCutoff, historicalProject.id, approved]);
    await db.query(`UPDATE erp_project_billing SET status = 'REJECTED', reviewed_by = 'controller',
      reviewed_at = '2027-01-03T00:00:00Z', review_reason = 'Devolução posterior' WHERE id = $1`, [billingAtCutoff]);
    await db.query(`INSERT INTO erp_project_billing
      (id, company_id, branch_id, project_id, measurement_id, reference, reason, created_by, created_at)
      VALUES ($1, 'co', 'main', $2, $3, 'COBRANCA-NOVA', 'Nova proposta', 'manager', '2027-01-03T00:00:00Z')`,
    [billingAfterCutoff, historicalProject.id, approved]);
    const pendingDossier = await exportProjectMeasurementDossier(db, reviewer, historicalProject.id, laterReview, { asOf, reviewAction: '1' });
    assert.deepEqual(pendingDossier.reviewAction, { allowed: false, blocker: 'PROJECT_MEASUREMENT_HISTORICAL_READ_ONLY' });
    const [pendingRow] = report.measurements;
    assert.deepEqual(pendingDossier.measurement, { ...pendingRow, createdAt: '2027-01-02T23:59:59.999999+00:00' });
    assert.equal(pendingDossier.asOf, asOf);
    const historicalDossier = await exportProjectMeasurementDossier(db, reviewer, historicalProject.id, approved, { asOf });
    assert.deepEqual(historicalDossier.billings, [{ id: billingAtCutoff, reference: 'COBRANCA-HIST', status: 'PENDING' }]);
    const currentDossier = await exportProjectMeasurementDossier(db, reviewer, historicalProject.id, approved);
    assert.deepEqual(currentDossier.billings.map(row => [row.id, row.status]), [
      [billingAfterCutoff, 'PENDING'], [billingAtCutoff, 'REJECTED'],
    ]);
    await assert.rejects(exportProjectMeasurementDossier(db, reviewer, historicalProject.id, laterCapture, { asOf }),
      { code: 'PROJECT_MEASUREMENT_NOT_FOUND' });
    await assert.rejects(exportProjectMeasurementDossier(db, reviewer, historicalProject.id, approved, { asOf: '2027-02-30' }),
      { code: 'INVALID_PROJECT_CONTRACT_CUTOFF' });
    const first = await list({ asOf, limit: 1 });
    assert.equal(first.nextCursor, laterReview);
    assert.deepEqual((await list({ asOf, limit: 1, cursor: first.nextCursor })).measurements.map(row => [row.id, row.status]),
      [[approved, 'APPROVED']]);
    assert.equal((await list({ asOf: '2027-01-03' })).contract.customer.id, customerId);
    assert.deepEqual(await list({ asOf: '2026-12-31' }),
      { contract: null, measurements: [], truncated: false, asOf: '2026-12-31', total: '0', nextCursor: null });
    await assert.rejects(list({ asOf, cursor: laterCapture }), { code: 'INVALID_PROJECT_MEASUREMENT_CURSOR' });
    await assert.rejects(list({ asOf: '2027-02-30' }), { code: 'INVALID_PROJECT_CONTRACT_CUTOFF' });
  });
});
