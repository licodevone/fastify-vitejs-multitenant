import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createProjectBilling, createProjectBillingFiscalReference, exportProjectBilling, exportProjectBillingFiscalQueue,
  exportProjectBillingFiscalReferences, getProjectBillingReadiness, inspectProjectBillingServiceEvidence, listProjectBilling, listProjectBillingFiscalQueue,
  listProjectBillingFiscalReferences, previewProjectBillingPosting, reviewProjectBilling, reviewProjectBillingFiscalReference } from './billing.mjs';
import { createProjectContract, createProjectMeasurement, exportProjectContract, linkProjectContractCustomer, reviewProjectMeasurement } from './contracts.mjs';
import { addProjectMilestone, createProject } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('preparação comercial usa a medição aprovada uma vez e preserva decisões independentes', { skip: !url }, async t => {
  const schema = `erp_project_billing_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', './014-projects.sql',
    '../master-data/005-master-data.sql', './104-project-contracts.sql', './177-project-contract-customer.sql',
    './178-project-contract-customer-amendments.sql', './106-project-billing.sql', './181-project-billing-fiscal-queue.sql',
    './183-project-billing-fiscal-reference.sql', '../service-fiscal/028-service-fiscal-drafts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','BR-MG');`);
  for (const file of ['../accounting/004-accounting.sql', '../accounting/009-chart-of-accounts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };
  const reviewer = { ...manager, id: 'controller', role: 'controller' };
  const project = await transaction(db, client => createProject(client, manager, { name: 'Projeto', budgetMinor: 100, currency: 'EUR', dueDate: '2027-12-31' }));
  const milestone = await transaction(db, client => addProjectMilestone(client, manager, project.id, { name: 'Marco', dueDate: '2027-10-31' }));
  const amountMinor = '9007199254740991';
  const [customerId, inactiveId, supplierId, outsideId] = Array.from({ length: 4 }, () => randomUUID());
  await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind, active, version)
    VALUES ($1,'co','Tomador original','11111111111111','customer',true,7),
           ($2,'co','Cliente inativo','22222222222222','customer',false,1),
           ($3,'co','Fornecedor','33333333333333','supplier',true,1),
           ($4,'other','Cliente externo','44444444444444','customer',true,1)`,
  [customerId, inactiveId, supplierId, outsideId]);
  const createContract = id => transaction(db, client => createProjectContract(client, manager, project.id,
    { reference: 'CONTRATO-01', agreedMinor: amountMinor, reason: 'Valor pactuado', customerId: id }));
  await assert.rejects(createContract('texto'), { code: 'INVALID_CUSTOMER_ID' });
  await assert.rejects(createContract(outsideId), { code: 'CUSTOMER_NOT_FOUND' });
  await assert.rejects(createContract(inactiveId), { code: 'INVALID_CUSTOMER' });
  await assert.rejects(createContract(supplierId), { code: 'INVALID_CUSTOMER' });
  await assert.rejects(db.query(`INSERT INTO erp_project_contract
    (id, company_id, branch_id, project_id, currency, reference, agreed_minor, reason, created_by,
      customer_id, customer_name, customer_version)
    VALUES ($1,'co','main',$2,'EUR','FORA-ESCOPO',100,'Teste de isolamento','manager',$3,'Cliente externo',1)`,
  [randomUUID(), project.id, outsideId]), { code: '23503', constraint: 'erp_project_contract_customer_scope' });
  const customer = { id: customerId, name: 'Tomador original', version: 7 };
  assert.deepEqual((await createContract(customerId)).customer, customer);
  const measurement = await transaction(db, client => createProjectMeasurement(client, manager, project.id, {
    milestoneId: milestone.id, reference: 'MED-01', measuredOn: '2027-10-30', amountMinor, evidenceReference: 'ACEITE-01', reason: 'Entrega indicada',
  }));
  const prepare = (reference, actor = manager) => transaction(db, client => createProjectBilling(client, actor, project.id,
    { measurementId: measurement.id, reference, reason: 'Separar registro comercial do projeto' }));
  const decide = (record, decision, actor = reviewer) => transaction(db, client => reviewProjectBilling(client, actor, project.id, record.id,
    { decision, reason: 'Conferência do valor da medição' }));
  await assert.rejects(prepare('FAT-00'), { code: 'PROJECT_BILLING_MEASUREMENT_NOT_APPROVED' });
  await assert.rejects(prepare('FAT-00', reviewer), { code: 'PROJECT_BILLING_ACCESS_DENIED' });
  await assert.rejects(listProjectBilling(db, { ...reviewer, branchId: 'other' }, project.id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(listProjectBilling(null, reviewer, project.id, { status: 'INVALID' }), { code: 'PROJECT_BILLING_INVALID_STATUS' });
  for (const period of ['2027-1', '2027-13', '0000-01', '2027-10\n', null]) {
    await assert.rejects(listProjectBilling(null, reviewer, project.id, { period }), { code: 'PROJECT_BILLING_INVALID_PERIOD' });
  }
  await assert.rejects(listProjectBilling(db, { ...reviewer, branchId: 'other' }, project.id, { status: 'PENDING' }), { code: 'PROJECT_NOT_FOUND' });
  await transaction(db, client => reviewProjectMeasurement(client, reviewer, project.id, measurement.id, { decision: 'approve', reason: 'Aceite conferido' }));
  assert.deepEqual((await listProjectBilling(db, reviewer, project.id)).eligibleMeasurements,
    [{ id: measurement.id, reference: measurement.reference, currency: 'EUR', amountMinor }]);

  const proposals = await Promise.allSettled([prepare('FAT-01'), prepare('FAT-02')]);
  const pending = proposals.find(result => result.status === 'fulfilled').value;
  assert.equal(proposals.find(result => result.status === 'rejected').reason.code, 'PROJECT_BILLING_CONFLICT');
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.amountMinor, amountMinor);
  await assert.rejects(getProjectBillingReadiness(db, manager, project.id, pending.id), { code: 'PROJECT_BILLING_NOT_APPROVED' });
  assert.deepEqual((await listProjectBilling(db, manager, project.id)).eligibleMeasurements, []);
  assert.deepEqual((await listProjectBilling(db, manager, project.id, { status: 'PENDING' })).drafts.map(row => row.id), [pending.id]);
  assert.deepEqual(await listProjectBilling(db, manager, project.id, { status: 'APPROVED' }), {
    drafts: [], eligibleMeasurements: [], truncated: false,
  });
  await assert.rejects(decide(pending, 'approve', { ...reviewer, id: manager.id }), { code: 'PROJECT_BILLING_SEGREGATION' });
  assert.equal((await decide(pending, 'reject')).status, 'REJECTED');
  await assert.rejects(getProjectBillingReadiness(db, manager, project.id, pending.id), { code: 'PROJECT_BILLING_NOT_APPROVED' });
  assert.deepEqual((await listProjectBilling(db, manager, project.id, { status: 'APPROVED', period: '2027-11' })).eligibleMeasurements,
    [{ id: measurement.id, reference: measurement.reference, currency: 'EUR', amountMinor }]);
  await assert.rejects(prepare(pending.reference.toLowerCase()), { code: 'PROJECT_BILLING_CONFLICT' });

  const replacement = await prepare('FAT-03');
  const reviews = await Promise.allSettled([decide(replacement, 'approve'), decide(replacement, 'approve')]);
  assert.equal(reviews.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
  assert.equal(reviews.find(result => result.status === 'rejected').reason.code, 'PROJECT_BILLING_ALREADY_REVIEWED');
  const readiness = await transaction(db, client => getProjectBillingReadiness(client, manager, project.id, replacement.id),
    { consistentSnapshot: true });
  assert.equal(readiness.schemaVersion, 1);
  assert.deepEqual(readiness.draft, reviews.find(result => result.status === 'fulfilled').value);
  assert.equal(readiness.contract.reference, 'CONTRATO-01');
  assert.equal(readiness.contract.currency, 'EUR');
  assert.equal(readiness.contract.agreedMinor, amountMinor);
  assert.deepEqual(readiness.contract.customer, customer);
  assert.equal(readiness.measurement.id, measurement.id);
  assert.equal(readiness.measurement.milestoneId, milestone.id);
  assert.equal(readiness.measurement.measuredOn, '2027-10-30');
  assert.equal(readiness.measurement.amountMinor, amountMinor);
  assert.equal(readiness.measurement.evidenceReference, 'ACEITE-01');
  assert.equal(readiness.measurement.reviewedBy, reviewer.id);
  assert.equal(readiness.measurement.reviewReason, 'Aceite conferido');
  assert.equal(readiness.readiness.fiscal.status, 'BLOCKED');
  assert.equal(readiness.fiscalReference, null);
  assert.deepEqual(readiness.readiness.fiscal.blockers.map(row => row.code), ['FISCAL_OPERATION_NOT_LINKED']);
  assert.equal(readiness.readiness.accounting.status, 'BLOCKED');
  assert.deepEqual(readiness.readiness.accounting.blockers.map(row => row.code), ['ACCOUNTING_SOURCE_NOT_INTEGRATED']);
  const accountingInput = { period: '2027-10', debitAccount: 'ACCOUNTS_RECEIVABLE', creditAccount: 'SALES' };
  const preview = (input = accountingInput, actor = reviewer) => transaction(db,
    client => previewProjectBillingPosting(client, actor, project.id, replacement.id, input), { consistentSnapshot: true });
  await assert.rejects(preview(accountingInput, manager), { code: 'PROJECT_BILLING_ACCESS_DENIED' });
  await assert.rejects(preview(accountingInput, { ...reviewer, branchId: 'other' }), { code: 'PROJECT_BILLING_NOT_FOUND' });
  await assert.rejects(preview({ ...accountingInput, period: '2027-10-30' }), { code: 'PROJECT_BILLING_INVALID_PERIOD' });
  await assert.rejects(preview(), { code: 'PROJECT_BILLING_PERIOD_NOT_OPEN' });
  await db.query(`INSERT INTO erp_accounting_period (company_id, period, status)
    VALUES ('co','2027-10-01','OPEN'), ('co','2027-11-01','CLOSED'), ('other','2027-12-01','OPEN')`);
  await assert.rejects(preview({ ...accountingInput, period: '2027-11' }), { code: 'PROJECT_BILLING_PERIOD_NOT_OPEN' });
  await assert.rejects(preview({ ...accountingInput, period: '2027-12' }), { code: 'PROJECT_BILLING_PERIOD_NOT_OPEN' });
  await assert.rejects(preview({ ...accountingInput, debitAccount: '1' }), { code: 'PROJECT_BILLING_POSTING_ACCOUNTS_UNAVAILABLE' });
  await assert.rejects(preview({ ...accountingInput, creditAccount: 'ACCOUNTS_PAYABLE' }), { code: 'PROJECT_BILLING_POSTING_ACCOUNTS_UNAVAILABLE' });
  const scenario = await preview();
  assert.deepEqual(scenario, { ...readiness, mode: 'SCENARIO', status: 'BLOCKED', period: '2027-10', currency: 'EUR', amountMinor, lines: [
    { account: 'ACCOUNTS_RECEIVABLE', debitMinor: amountMinor, creditMinor: '0' },
    { account: 'SALES', debitMinor: '0', creditMinor: amountMinor },
  ] });
  assert.equal((await db.query('SELECT id FROM erp_ledger_entry')).rowCount, 0);
  await db.query("UPDATE erp_partner SET active = false, name = 'Tomador revisado', version = 8 WHERE id = $1", [customerId]);
  await assert.rejects(preview(), { code: 'PROJECT_BILLING_CUSTOMER_REQUIRED' });
  const unavailable = await getProjectBillingReadiness(db, manager, project.id, replacement.id);
  assert.deepEqual(unavailable.contract.customer, customer);
  assert.deepEqual(unavailable.readiness.fiscal.blockers.map(row => row.code), ['CUSTOMER_INACTIVE', 'FISCAL_OPERATION_NOT_LINKED']);
  await assert.rejects(getProjectBillingReadiness(db, { ...reviewer, branchId: 'other' }, project.id, replacement.id),
    { code: 'PROJECT_BILLING_NOT_FOUND' });
  await assert.rejects(getProjectBillingReadiness(db, { ...reviewer, companyId: 'other' }, project.id, replacement.id),
    { code: 'PROJECT_BILLING_NOT_FOUND' });
  await assert.rejects(getProjectBillingReadiness(db, reviewer, randomUUID(), replacement.id), { code: 'PROJECT_BILLING_NOT_FOUND' });
  await assert.rejects(getProjectBillingReadiness(db, { ...reviewer, role: 'sales' }, project.id, replacement.id),
    { code: 'PROJECT_BILLING_ACCESS_DENIED' });
  await assert.rejects(prepare('FAT-04'), { code: 'PROJECT_BILLING_CONFLICT' });
  assert.deepEqual((await listProjectBilling(db, reviewer, project.id)).drafts.map(row => row.status), ['APPROVED', 'REJECTED']);
  assert.deepEqual((await listProjectBilling(db, reviewer, project.id, { status: 'APPROVED' })).drafts.map(row => row.id), [replacement.id]);
  assert.deepEqual((await listProjectBilling(db, reviewer, project.id, { status: 'REJECTED' })).drafts.map(row => row.id), [pending.id]);
  assert.deepEqual((await listProjectBilling(db, reviewer, project.id, { period: '2027-10' })).drafts.map(row => row.id), [replacement.id, pending.id]);
  assert.deepEqual((await listProjectBilling(db, reviewer, project.id, { period: '2027-11' })).drafts, []);
  const pageSelection = { period: '2027-10', measurementId: measurement.id.toUpperCase(), reference: ' fat- ', limit: '1' };
  const firstPage = await listProjectBilling(db, reviewer, project.id, pageSelection);
  assert.deepEqual(firstPage.drafts.map(row => row.id), [replacement.id]);
  assert.equal(firstPage.draftCount, '2');
  assert.equal(firstPage.nextCursor, replacement.id);
  assert.equal(firstPage.measurementsTruncated, false);
  const nextSelection = { ...pageSelection, cursor: firstPage.nextCursor.toUpperCase() };
  const secondPage = await listProjectBilling(db, reviewer, project.id, nextSelection);
  assert.deepEqual(secondPage.drafts.map(row => row.id), [pending.id]);
  assert.equal(secondPage.draftCount, '2');
  assert.equal(secondPage.nextCursor, null);
  assert.deepEqual(secondPage.eligibleMeasurements, firstPage.eligibleMeasurements);
  assert.deepEqual(await exportProjectBilling(db, reviewer, project.id, nextSelection), {
    schemaVersion: 1, projectId: project.id, filters: { status: null, period: '2027-10', measurementId: measurement.id,
      reference: 'fat-', limit: 1, cursor: replacement.id }, ...secondPage,
  });
  const exactReference = await listProjectBilling(db, reviewer, project.id, { ...pageSelection, reference: 'fat-03' });
  assert.deepEqual(exactReference.drafts.map(row => row.id), [replacement.id]);
  assert.equal(exactReference.draftCount, '1');
  assert.equal(exactReference.nextCursor, null);
  assert.deepEqual((await listProjectBilling(db, reviewer, project.id, { ...pageSelection, reference: '%' })).drafts, []);
  assert.deepEqual((await listProjectBilling(db, reviewer, project.id, { ...pageSelection, measurementId: randomUUID() })).drafts, []);
  await assert.rejects(listProjectBilling(null, reviewer, project.id, { measurementId: 'invalid' }), { code: 'PROJECT_BILLING_INVALID_MEASUREMENT' });
  assert.equal((await listProjectBilling(db, reviewer, project.id, { ...nextSelection, status: 'REJECTED' })).draftCount, '1');
  await assert.rejects(listProjectBilling(db, reviewer, project.id, { cursor: randomUUID() }), { code: 'PROJECT_BILLING_INVALID_CURSOR' });
  await assert.rejects(listProjectBilling(null, reviewer, project.id, { limit: '101' }), { code: 'PROJECT_BILLING_INVALID_LIMIT' });
  const filters = { status: 'APPROVED', period: '2027-10' };
  const report = await exportProjectBilling(db, reviewer, project.id.toUpperCase(), filters);
  assert.deepEqual(report, {
    schemaVersion: 1, projectId: project.id, filters, ...await listProjectBilling(db, reviewer, project.id, filters),
  });
  assert.deepEqual(report.drafts.map(row => row.id), [replacement.id]);
  assert.equal(report.drafts[0].amountMinor, amountMinor);
  assert.deepEqual((await exportProjectBilling(db, manager, project.id)).filters, { status: null });
  await assert.rejects(exportProjectBilling(db, { ...reviewer, branchId: 'other' }, project.id, filters), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(exportProjectBilling(db, { ...reviewer, role: 'sales' }, project.id, filters), { code: 'PROJECT_BILLING_ACCESS_DENIED' });
  await assert.rejects(exportProjectBilling(db, reviewer, project.id, { status: 'INVALID' }), { code: 'PROJECT_BILLING_INVALID_STATUS' });
  await assert.rejects(exportProjectBilling(db, reviewer, project.id, { period: '2027-10-30' }), { code: 'PROJECT_BILLING_INVALID_PERIOD' });
  await assert.rejects(db.query('UPDATE erp_project_billing SET reference = $1 WHERE id = $2', ['OUTRA', replacement.id]), { code: '55000' });
  await assert.rejects(db.query('DELETE FROM erp_project_billing WHERE id = $1', [pending.id]), { code: '55000' });

  await t.test('aditamento único conserva o contrato legado e atualiza o dossiê da preparação já aprovada', async () => {
    const legacy = await transaction(db, client => createProject(client, manager,
      { name: 'Projeto legado', budgetMinor: 100, currency: 'EUR', dueDate: '2027-12-31' }));
    const legacyMilestone = await transaction(db, client => addProjectMilestone(client, manager, legacy.id,
      { name: 'Marco legado', dueDate: '2027-10-31' }));
    const legacyContract = await transaction(db, client => createProjectContract(client, manager, legacy.id,
      { reference: 'CONTRATO-LEGADO', agreedMinor: '100', reason: 'Valor original' }));
    const legacyMeasurement = await transaction(db, client => createProjectMeasurement(client, manager, legacy.id, {
      milestoneId: legacyMilestone.id, reference: 'MED-LEGADA', measuredOn: '2027-10-30', amountMinor: '100',
      evidenceReference: 'ACEITE-LEGADO', reason: 'Entrega indicada',
    }));
    await transaction(db, client => reviewProjectMeasurement(client, reviewer, legacy.id, legacyMeasurement.id,
      { decision: 'approve', reason: 'Aceite conferido' }));
    const legacyDraft = await transaction(db, client => createProjectBilling(client, manager, legacy.id,
      { measurementId: legacyMeasurement.id, reference: 'COBRANCA-LEGADA', reason: 'Preparação interna' }));
    await transaction(db, client => reviewProjectBilling(client, reviewer, legacy.id, legacyDraft.id,
      { decision: 'approve', reason: 'Valor conferido' }));
    const before = await getProjectBillingReadiness(db, manager, legacy.id, legacyDraft.id);
    assert.equal(before.contract.customer, null);
    assert.deepEqual(before.readiness.fiscal.blockers.map(row => row.code), ['CUSTOMER_NOT_LINKED', 'FISCAL_OPERATION_NOT_LINKED']);
    const fiscalQueue = filters => listProjectBillingFiscalQueue(db, reviewer, filters);
    const period = '2027-10';
    const missing = { id: legacyDraft.id, projectId: legacy.id, reference: legacyDraft.reference, period, customerStatus: 'MISSING',
      fiscalReferenceStatus: 'MISSING', fiscalReferenceDeclaredOn: null, fiscalBlockerCodes: before.readiness.fiscal.blockers.map(row => row.code) };
    const inactive = { id: replacement.id, projectId: project.id, reference: replacement.reference, period, customerStatus: 'INACTIVE',
      fiscalReferenceStatus: 'MISSING', fiscalReferenceDeclaredOn: null, fiscalBlockerCodes: unavailable.readiness.fiscal.blockers.map(row => row.code) };
    const firstPage = await fiscalQueue({ period, fiscalReferenceStatus: 'MISSING', limit: '1' });
    assert.equal(firstPage.truncated, true);
    assert.equal(firstPage.nextCursor, firstPage.rows[0].id);
    const secondPage = await fiscalQueue({ period, fiscalReferenceStatus: 'MISSING', limit: 1, cursor: firstPage.nextCursor });
    assert.deepEqual([...firstPage.rows, ...secondPage.rows], [missing, inactive].sort((left, right) => left.id.localeCompare(right.id)));
    assert.deepEqual(firstPage.summary, {
      total: '2',
      groups: [
        { customerStatus: 'INACTIVE', fiscalReferenceStatus: 'MISSING', count: '1' },
        { customerStatus: 'MISSING', fiscalReferenceStatus: 'MISSING', count: '1' },
      ],
    });
    assert.deepEqual(secondPage.summary, firstPage.summary);
    const pastEnd = await fiscalQueue({ period, cursor: 'ffffffff-ffff-ffff-ffff-ffffffffffff' });
    assert.deepEqual(pastEnd.rows, []);
    assert.deepEqual(pastEnd.summary, firstPage.summary);
    assert.equal(secondPage.truncated, false);
    assert.equal(secondPage.nextCursor, null);
    assert.deepEqual((await fiscalQueue({ period, customerStatus: 'MISSING', limit: 1 })).rows, [missing]);
    assert.deepEqual((await fiscalQueue({ period, customerStatus: 'INACTIVE' })).rows, [inactive]);
    const byProject = { period, projectId: legacy.id.toUpperCase(), fiscalReferenceStatus: 'MISSING', limit: 1 };
    const projectPage = await fiscalQueue(byProject);
    assert.deepEqual(projectPage.rows, [missing]);
    assert.equal(projectPage.filters.projectId, legacy.id);
    assert.equal(projectPage.nextCursor, null);
    assert.deepEqual(projectPage.summary, {
      total: '1',
      groups: [{ customerStatus: 'MISSING', fiscalReferenceStatus: 'MISSING', count: '1' }],
    });
    const afterProject = await fiscalQueue({ ...byProject, cursor: legacyDraft.id });
    assert.deepEqual(afterProject.rows, []);
    assert.deepEqual(afterProject.summary, projectPage.summary);
    assert.deepEqual(await exportProjectBillingFiscalQueue(db, reviewer, byProject), { schemaVersion: 1, ...projectPage });
    const byBilling = { period, billingId: legacyDraft.id.toUpperCase(), reference: ` ${legacyDraft.reference.toLowerCase()} `, limit: 1 };
    const billingPage = await fiscalQueue(byBilling);
    assert.deepEqual(billingPage.rows, [missing]);
    assert.deepEqual(billingPage.summary, projectPage.summary);
    assert.equal(billingPage.filters.billingId, legacyDraft.id);
    assert.equal(billingPage.filters.reference, legacyDraft.reference.toLowerCase());
    assert.deepEqual(await exportProjectBillingFiscalQueue(db, reviewer, byBilling), { schemaVersion: 1, ...billingPage });
    assert.deepEqual((await listProjectBillingFiscalQueue(db, { ...reviewer, branchId: 'other' }, byBilling)).rows, []);
    assert.deepEqual((await fiscalQueue({ ...byBilling, reference: '%' })).rows, []);
    const outsideProjectScope = await listProjectBillingFiscalQueue(db, { ...reviewer, branchId: 'other' }, byProject);
    assert.deepEqual(outsideProjectScope.rows, []);
    assert.deepEqual(outsideProjectScope.summary, { total: '0', groups: [] });
    const empty = await fiscalQueue({ period, customerStatus: 'ACTIVE' });
    assert.deepEqual(empty.rows, []);
    assert.deepEqual(empty.summary, { total: '0', groups: [] });
    assert.deepEqual((await fiscalQueue({ period: '2027-11' })).rows, []);
    assert.deepEqual((await listProjectBillingFiscalQueue(db, { ...reviewer, branchId: 'other' })).rows, []);
    assert.deepEqual((await listProjectBillingFiscalQueue(db, { ...reviewer, companyId: 'other' })).rows, []);
    const fiscalFilters = { period, customerStatus: 'MISSING', fiscalReferenceStatus: 'MISSING', limit: 1 };
    assert.deepEqual(await exportProjectBillingFiscalQueue(db, reviewer, fiscalFilters),
      { schemaVersion: 1, ...await fiscalQueue(fiscalFilters) });
    await assert.rejects(listProjectBillingFiscalQueue(null, manager), { code: 'PROJECT_BILLING_ACCESS_DENIED' });
    await assert.rejects(fiscalQueue({ period: '2027-11-01' }), { code: 'PROJECT_BILLING_INVALID_PERIOD' });
    await assert.rejects(fiscalQueue({ customerStatus: 'PENDING' }), { code: 'PROJECT_BILLING_INVALID_CUSTOMER_STATUS' });
    await assert.rejects(fiscalQueue({ fiscalReferenceStatus: 'ACTIVE' }), { code: 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_STATUS' });
    for (const dates of [{ fiscalReferenceFrom: '2027-02-29' }, { fiscalReferenceTo: '' },
      { fiscalReferenceFrom: '2027-11-02', fiscalReferenceTo: '2027-11-01' }]) {
      await assert.rejects(fiscalQueue(dates), { code: 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_RANGE' });
    }
    await assert.rejects(fiscalQueue({ projectId: '0' }), { code: 'PROJECT_BILLING_INVALID_QUEUE_PROJECT' });
    await assert.rejects(fiscalQueue({ billingId: `${legacyDraft.id}\n` }), { code: 'PROJECT_BILLING_INVALID_QUEUE_BILLING' });
    await assert.rejects(fiscalQueue({ reference: ' ' }), { code: 'INVALID_PROJECT_BILLING_INPUT' });
    await assert.rejects(fiscalQueue({ cursor: '0' }), { code: 'PROJECT_BILLING_INVALID_QUEUE_CURSOR' });
    await assert.rejects(fiscalQueue({ limit: '101' }), { code: 'PROJECT_BILLING_INVALID_QUEUE_LIMIT' });

    const link = (id, actor = manager, projectId = legacy.id) => transaction(db, client =>
      linkProjectContractCustomer(client, actor, projectId, { customerId: id, reason: 'Tomador confirmado no instrumento' }));
    await assert.rejects(link(outsideId), { code: 'CUSTOMER_NOT_FOUND' });
    await assert.rejects(link(customerId), { code: 'INVALID_CUSTOMER' });
    await assert.rejects(link(customerId, reviewer), { code: 'PROJECT_CONTRACT_ACCESS_DENIED' });
    await assert.rejects(link(customerId, { ...manager, branchId: 'other' }), { code: 'PROJECT_NOT_FOUND' });
    await assert.rejects(link(customerId, manager, project.id), { code: 'PROJECT_CONTRACT_CUSTOMER_ALREADY_LINKED' });
    await db.query("UPDATE erp_partner SET active = true, version = 9 WHERE id = $1", [customerId]);

    const links = await Promise.allSettled([link(customerId), link(customerId)]);
    const amended = links.find(result => result.status === 'fulfilled').value;
    assert.equal(links.find(result => result.status === 'rejected').reason.code, 'PROJECT_CONTRACT_CUSTOMER_ALREADY_LINKED');
    assert.equal(amended.id, legacyContract.id);
    assert.equal(amended.reference, legacyContract.reference);
    assert.equal(amended.agreedMinor, legacyContract.agreedMinor);
    assert.deepEqual(amended.customer, { id: customerId, name: 'Tomador revisado', version: 9 });
    assert.equal(amended.customerAmendment.createdBy, manager.id);
    assert.match(amended.customerAmendment.createdAt, /^\d{4}-\d\d-\d\dT/);
    assert.equal(amended.customerAmendment.reason, 'Tomador confirmado no instrumento');
    assert.deepEqual((await exportProjectContract(db, reviewer, legacy.id)).contract, amended);
    const after = await getProjectBillingReadiness(db, reviewer, legacy.id, legacyDraft.id);
    assert.deepEqual(after.contract.customerAmendment, amended.customerAmendment);
    assert.deepEqual(after.contract.customer, amended.customer);
    assert.deepEqual(after.draft, before.draft);
    assert.deepEqual(after.readiness.fiscal.blockers.map(row => row.code), ['FISCAL_OPERATION_NOT_LINKED']);
    assert.deepEqual((await fiscalQueue({ customerStatus: 'MISSING' })).rows, []);
    assert.deepEqual((await fiscalQueue({ period, customerStatus: 'ACTIVE' })).rows.find(row => row.id === legacyDraft.id),
      { ...missing, customerStatus: 'ACTIVE', fiscalBlockerCodes: after.readiness.fiscal.blockers.map(row => row.code) });
    const { rows: [original] } = await db.query('SELECT customer_id FROM erp_project_contract WHERE id = $1', [legacyContract.id]);
    assert.equal(original.customer_id, null);
    await assert.rejects(db.query("UPDATE erp_project_contract_customer_amendment SET reason = 'Alteração' WHERE contract_id = $1",
      [legacyContract.id]), { code: '55000' });
    await assert.rejects(db.query('DELETE FROM erp_project_contract_customer_amendment WHERE contract_id = $1',
      [legacyContract.id]), { code: '55000' });
  });

  await t.test('referência fiscal revisada muda a pendência da fila sem liberar emissão nem contabilização', async () => {
    const declare = (actor = manager, billingId = replacement.id) => transaction(db, client =>
      createProjectBillingFiscalReference(client, actor, project.id, billingId, { reference: 'OPERACAO-01', reason: 'Referência interna conferida' }));
    const decideFiscal = (id, decision, actor = reviewer) => transaction(db, client =>
      reviewProjectBillingFiscalReference(client, actor, project.id, replacement.id, id, { decision, reason: 'Verificação interna' }));
    const fiscalQueue = (fiscalReferenceStatus, dates) =>
      listProjectBillingFiscalQueue(db, reviewer, { period: '2027-10', fiscalReferenceStatus, limit: 1, ...dates });
    const history = (filters, actor = reviewer, projectId = project.id, billingId = replacement.id) =>
      listProjectBillingFiscalReferences(db, actor, projectId, billingId, filters);
    assert.deepEqual((await history()).references, []);
    await assert.rejects(history({}, { ...manager, role: 'project_member' }), { code: 'PROJECT_BILLING_ACCESS_DENIED' });
    await assert.rejects(history({}, { ...reviewer, branchId: 'other' }), { code: 'PROJECT_BILLING_NOT_FOUND' });
    await assert.rejects(history({}, { ...reviewer, companyId: 'other' }), { code: 'PROJECT_BILLING_NOT_FOUND' });
    await assert.rejects(history({}, reviewer, project.id, pending.id), { code: 'PROJECT_BILLING_NOT_APPROVED' });
    await assert.rejects(history({}, reviewer, randomUUID()), { code: 'PROJECT_BILLING_NOT_FOUND' });
    await assert.rejects(history({}, reviewer, project.id, replacement.id.slice(0, -1)), { code: 'PROJECT_BILLING_NOT_FOUND' });
    await assert.rejects(history({ status: 'MISSING' }), { code: 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_STATUS' });
    for (const cursor of [0, '0', '09007199254740993', '9223372036854775808']) {
      await assert.rejects(history({ cursor }), { code: 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_CURSOR' });
    }
    await assert.rejects(history({ limit: 101 }), { code: 'PROJECT_BILLING_INVALID_FISCAL_REFERENCE_LIMIT' });
    await db.query('ALTER TABLE erp_project_billing_fiscal_reference ALTER COLUMN sequence RESTART WITH 9007199254740993');
    await assert.rejects(declare(reviewer), { code: 'PROJECT_BILLING_ACCESS_DENIED' });
    await assert.rejects(declare({ ...manager, branchId: 'other' }), { code: 'PROJECT_BILLING_NOT_FOUND' });
    await assert.rejects(declare(manager, pending.id), { code: 'PROJECT_BILLING_NOT_APPROVED' });
    await db.query("ALTER TABLE erp_project_billing_fiscal_reference ALTER COLUMN created_at SET DEFAULT '2021-04-05T21:30:00-03:00'");
    const declarations = await Promise.allSettled([declare(), declare()]);
    const first = declarations.find(result => result.status === 'fulfilled').value;
    assert.equal(declarations.find(result => result.status === 'rejected').reason.code, 'PROJECT_BILLING_FISCAL_REFERENCE_CONFLICT');
    assert.equal((await getProjectBillingReadiness(db, manager, project.id, replacement.id)).fiscalReference.status, 'PENDING');
    const pendingFiscal = await fiscalQueue('PENDING');
    assert.deepEqual(pendingFiscal.rows.map(row => [row.id, row.fiscalReferenceStatus]), [[replacement.id, 'PENDING']]);
    assert.equal(pendingFiscal.rows[0].fiscalReferenceDeclaredOn, '2021-04-06');
    assert.equal(Object.hasOwn(pendingFiscal.rows[0], 'pendingReviewDays'), false);
    const elapsedDays = (from, to) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
    const aged = await fiscalQueue('PENDING', { minPendingReviewDays: '1' });
    const pendingDays = elapsedDays('2021-04-06', aged.reviewReferenceDate);
    assert.equal(aged.filters.minPendingReviewDays, 1);
    assert.equal(aged.filters.reviewTiming, '1');
    assert.deepEqual(aged.rows, [{ ...pendingFiscal.rows[0], pendingReviewDays: pendingDays, reviewDurationDays: null }]);
    assert.deepEqual(aged.summary, { ...pendingFiscal.summary, maxPendingReviewDays: pendingDays });
    const afterCursor = await fiscalQueue('PENDING', { reviewTiming: '1', cursor: replacement.id });
    assert.deepEqual(afterCursor.rows, []);
    assert.equal(afterCursor.summary.total, '1');
    assert.equal(afterCursor.summary.maxPendingReviewDays, elapsedDays('2021-04-06', afterCursor.reviewReferenceDate));
    const tooRecent = await fiscalQueue(undefined, { minPendingReviewDays: 100000 });
    assert.deepEqual(tooRecent.rows, []);
    assert.equal(tooRecent.summary.maxPendingReviewDays, null);
    for (const minPendingReviewDays of ['-1', '1.5', ' 1', '2147483648', null]) {
      await assert.rejects(fiscalQueue(undefined, { minPendingReviewDays }), { code: 'PROJECT_BILLING_INVALID_MIN_PENDING_REVIEW_DAYS' });
    }
    await assert.rejects(fiscalQueue(undefined, { reviewTiming: '0' }), { code: 'PROJECT_BILLING_INVALID_REVIEW_TIMING' });
    assert.deepEqual((await fiscalQueue('PENDING', { fiscalReferenceFrom: '2021-04-06' })).rows, pendingFiscal.rows);
    assert.deepEqual((await fiscalQueue(undefined, { fiscalReferenceTo: '2021-04-05' })).rows, []);
    assert.deepEqual((await fiscalQueue('MISSING', { fiscalReferenceTo: '2021-04-06' })).rows, []);
    assert.equal(pendingFiscal.truncated, false);
    assert.equal((await fiscalQueue('REJECTED')).rows.length, 0);
    await assert.rejects(decideFiscal(first.id, 'approve', { ...reviewer, id: manager.id }),
      { code: 'PROJECT_BILLING_FISCAL_REFERENCE_SEGREGATION' });
    await assert.rejects(decideFiscal(first.id, 'approve', { ...reviewer, branchId: 'other' }),
      { code: 'PROJECT_BILLING_NOT_FOUND' });
    assert.equal((await decideFiscal(first.id, 'reject')).status, 'REJECTED');
    assert.deepEqual((await fiscalQueue('REJECTED')).rows.map(row => [row.id, row.fiscalReferenceStatus]), [[replacement.id, 'REJECTED']]);
    await db.query("ALTER TABLE erp_project_billing_fiscal_reference ALTER COLUMN created_at SET DEFAULT '2021-04-07T23:59:59.999999Z'");
    const second = await declare();
    assert.equal((await fiscalQueue('REJECTED')).rows.length, 0);
    assert.deepEqual((await fiscalQueue('PENDING')).rows.map(row => row.id), [replacement.id]);
    assert.deepEqual((await fiscalQueue(undefined, { fiscalReferenceTo: '2021-04-06' })).summary, { total: '0', groups: [] });
    const currentDates = { fiscalReferenceFrom: '2021-04-07', fiscalReferenceTo: '2021-04-07' };
    const byDeclaration = await fiscalQueue('PENDING', currentDates);
    assert.deepEqual(byDeclaration.rows.map(row => [row.id, row.fiscalReferenceDeclaredOn]), [[replacement.id, '2021-04-07']]);
    assert.equal(byDeclaration.filters.fiscalReferenceFrom, currentDates.fiscalReferenceFrom);
    assert.equal(byDeclaration.filters.fiscalReferenceTo, currentDates.fiscalReferenceTo);
    assert.equal(byDeclaration.summary.total, '1');
    assert.deepEqual(await exportProjectBillingFiscalQueue(db, reviewer, {
      period: '2027-10', fiscalReferenceStatus: 'PENDING', limit: 1, ...currentDates,
    }), { schemaVersion: 1, ...byDeclaration });
    const decisions = await Promise.allSettled([decideFiscal(second.id, 'approve'), decideFiscal(second.id, 'approve')]);
    assert.equal(decisions.find(result => result.status === 'fulfilled').value.status, 'APPROVED');
    assert.equal(decisions.find(result => result.status === 'rejected').reason.code, 'PROJECT_BILLING_FISCAL_REFERENCE_REVIEWED');
    await assert.rejects(declare(), { code: 'PROJECT_BILLING_FISCAL_REFERENCE_CONFLICT' });
    const documented = await getProjectBillingReadiness(db, manager, project.id, replacement.id);
    const { fiscalReference } = documented;
    assert.deepEqual([fiscalReference.id, fiscalReference.reference, fiscalReference.createdBy, fiscalReference.reviewedBy, fiscalReference.reviewReason],
      [second.id, 'OPERACAO-01', manager.id, reviewer.id, 'Verificação interna']);
    assert.equal(documented.readiness.fiscal.status, 'BLOCKED');
    assert.equal(documented.readiness.accounting.status, 'BLOCKED');
    assert.deepEqual(documented.readiness.fiscal.blockers.map(blocker => blocker.code), ['FISCAL_OPERATION_INTEGRATION_REQUIRED']);
    assert.equal((await preview()).status, 'BLOCKED');
    const newest = await history({ limit: '1' }, manager, project.id.toUpperCase(), replacement.id.toUpperCase());
    const { rows: [cursorRow] } = await db.query('SELECT sequence::text FROM erp_project_billing_fiscal_reference WHERE id = $1', [second.id]);
    assert.deepEqual(newest, {
      projectId: project.id, billingId: replacement.id, filters: { status: null, cursor: null, limit: 1 },
      references: [{ ...fiscalReference, createdAt: new Date(fiscalReference.createdAt), reviewedAt: new Date(fiscalReference.reviewedAt) }],
      truncated: true, nextCursor: cursorRow.sequence,
    });
    assert.ok(BigInt(newest.nextCursor) > BigInt(Number.MAX_SAFE_INTEGER));
    const oldest = await history({ limit: 1, cursor: newest.nextCursor });
    assert.deepEqual(oldest.references.map(({ id, status, reviewReason }) => [id, status, reviewReason]),
      [[first.id, 'REJECTED', 'Verificação interna']]);
    assert.equal(oldest.nextCursor, null);
    assert.equal(oldest.truncated, false);
    const rejectedOnly = await history({ status: 'REJECTED', limit: 1 });
    assert.deepEqual(rejectedOnly.references, oldest.references);
    assert.deepEqual((await history({ status: 'PENDING' })).references, []);
    assert.deepEqual(await exportProjectBillingFiscalReferences(db, reviewer, project.id, replacement.id, { status: 'REJECTED', limit: 1 }),
      { schemaVersion: 1, ...rejectedOnly });
    const approvedFilters = { period: '2027-10', fiscalReferenceStatus: 'APPROVED', limit: 1 };
    const queue = await exportProjectBillingFiscalQueue(db, reviewer, approvedFilters);
    assert.deepEqual(queue, { schemaVersion: 1, ...await fiscalQueue('APPROVED') });
    assert.equal(queue.filters.fiscalReferenceStatus, 'APPROVED');
    assert.deepEqual(queue.rows.map(row => [row.id, row.fiscalReferenceStatus]), [[replacement.id, 'APPROVED']]);
    assert.deepEqual(queue.summary, { total: '1', groups: [{ customerStatus: 'ACTIVE', fiscalReferenceStatus: 'APPROVED', count: '1' }] });
    const approvedTiming = await exportProjectBillingFiscalQueue(db, reviewer, { ...approvedFilters, reviewTiming: '1' });
    assert.deepEqual(approvedTiming.rows.map(row => [row.id, row.pendingReviewDays, row.reviewDurationDays]), [
      [replacement.id, null, elapsedDays('2021-04-07', fiscalReference.reviewedAt.slice(0, 10))],
    ]);
    assert.equal(approvedTiming.summary.maxPendingReviewDays, null);
    assert.deepEqual((await fiscalQueue('APPROVED', { minPendingReviewDays: 0 })).rows, []);
    const [row] = queue.rows;
    assert.deepEqual(row.fiscalBlockerCodes, ['FISCAL_OPERATION_INTEGRATION_REQUIRED']);
    assert.equal(Object.hasOwn(row, 'fiscalReference'), false);
    assert.doesNotMatch(JSON.stringify(queue), /OPERACAO-01|Referência interna conferida|Verificação interna/);
    await assert.rejects(db.query('DELETE FROM erp_project_billing_fiscal_reference WHERE id = $1', [first.id]), { code: '55000' });
    await assert.rejects(db.query("UPDATE erp_project_billing_fiscal_reference SET reference = 'ALTERADA' WHERE id = $1", [second.id]),
      { code: '55000' });
  });

  await t.test('rastreia a preparação de serviços pela referência aprovada e aponta divergências', async () => {
    const serviceProject = await transaction(db, client => createProject(client, manager,
      { name: 'Projeto de serviços', budgetMinor: 1000, currency: 'BRL', dueDate: '2028-12-31' }));
    const id = serviceProject.id;
    const { id: milestoneId } = await transaction(db, client => addProjectMilestone(client, manager, id,
      { name: 'Entrega de serviços', dueDate: '2028-11-30' }));
    await transaction(db, client => createProjectContract(client, manager, id,
      { customerId, reference: 'SERVICO', agreedMinor: '1000', reason: 'Escopo aprovado' }));
    const prepare = async number => {
      const { id: measurementId } = await transaction(db, client => createProjectMeasurement(client, manager, id,
        { milestoneId, reference: `MED-${number}`, measuredOn: '2028-10-30', amountMinor: '100', evidenceReference: `ACEITE-${number}`,
          reason: 'Entrega indicada' }));
      await transaction(db, client => reviewProjectMeasurement(client, reviewer, id, measurementId,
        { decision: 'approve', reason: 'Aceite conferido' }));
      const { id: billingId } = await transaction(db, client => createProjectBilling(client, manager, id,
        { measurementId, reference: `COBRANCA-${number}`, reason: 'Preparação interna' }));
      await transaction(db, client => reviewProjectBilling(client, reviewer, id, billingId,
        { decision: 'approve', reason: 'Valor conferido' }));
      return billingId;
    };
    const approveReference = async billingId => {
      const { id: referenceId } = await createProjectBillingFiscalReference(db, manager, id, billingId,
        { reference: 'OPERACAO-SERVICO', reason: 'Referência do sandbox' });
      await transaction(db, client => reviewProjectBillingFiscalReference(client, reviewer, id, billingId, referenceId,
        { decision: 'approve', reason: 'Conferência interna' }));
    };
    const billingId = await prepare(1);
    const inspect = (actor = reviewer) => inspectProjectBillingServiceEvidence(db, actor, id, billingId);
    assert.equal((await inspect()).status, 'REFERENCE_REQUIRED');
    await assert.rejects(inspect(manager), { code: 'PROJECT_BILLING_ACCESS_DENIED' });
    await assert.rejects(inspect({ ...reviewer, branchId: 'other' }), { code: 'PROJECT_BILLING_NOT_FOUND' });
    await approveReference(billingId);
    const seedService = async (branch, snapshot, amount) => {
      const profileId = randomUUID();
      const serviceId = randomUUID();
      await db.query(`INSERT INTO erp_service_fiscal_profile
        (id,company_id,branch_id,municipality_code,municipality_name,authority_label,integration_model,version,created_by)
        VALUES ($1,'co',$2,'3550308','São Paulo','Teste','NATIONAL_SANDBOX',1,'billing')`, [profileId, branch]);
      await db.query(`INSERT INTO erp_service_fiscal_draft
        (id,company_id,branch_id,profile_id,customer_snapshot,reference,description,performed_on,amount_minor,currency,
          environment,verification,status,created_by)
        VALUES ($1,'co',$2,$3,$4,'operacao-servico','Descrição reservada','2028-10-27',$5,'BRL','sandbox','unverified','DRAFT','billing')`,
      [serviceId, branch, profileId, snapshot, amount]);
      return serviceId;
    };
    await seedService('other', { id: customerId }, 100);
    assert.equal((await inspect()).status, 'SERVICE_DRAFT_NOT_FOUND');
    const serviceId = await seedService('main', { id: inactiveId }, 101);
    assert.deepEqual((await inspect()).differences, ['CUSTOMER', 'AMOUNT', 'SERVICE_STATUS']);
    await db.query(`UPDATE erp_service_fiscal_draft SET customer_snapshot = $2, amount_minor = 100,
      status = 'READY', reviewed_by = 'fiscal', reviewed_at = now(), review_reason = 'OK' WHERE id = $1`, [serviceId, { id: customerId }]);
    const matched = await inspect();
    assert.deepEqual(matched, { schemaVersion: 1, billingId, reference: 'OPERACAO-SERVICO', status: 'MATCHED',
      expected: { customerId, currency: 'BRL', amountMinor: '100', measuredOn: '2028-10-30' },
      serviceDraft: { id: serviceId, status: 'READY', currency: 'BRL', amountMinor: '100', performedOn: '2028-10-27',
        environment: 'sandbox', verification: 'unverified' }, differences: [] });
    await approveReference(await prepare(2));
    assert.deepEqual((await inspect()).differences, ['REFERENCE_REUSED']);
    const readiness = await getProjectBillingReadiness(db, reviewer, id, billingId);
    assert.equal(readiness.readiness.fiscal.status, 'BLOCKED');
    assert.equal(readiness.readiness.accounting.status, 'BLOCKED');
  });
});
