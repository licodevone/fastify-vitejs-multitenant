import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createProjectBilling, reviewProjectBilling } from './billing.mjs';
import { createProjectBudgetRevision } from './budget-revisions.mjs';
import { createProjectContract, createProjectMeasurement, reviewProjectMeasurement } from './contracts.mjs';
import { createProjectLaborCost, reviewProjectLaborCost } from './costs.mjs';
import { exportProjectFinancialOverview, projectFinancialOverview } from './financial-overview.mjs';
import { createProjectIndirectCost, reviewProjectIndirectCost } from './indirect-costs.mjs';
import { addProjectMilestone, createProject, reviewProjectTime, submitProjectTime } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('execução financeira separa competência, moeda, custos aprovados e estados de cobrança', { skip: !url }, async t => {
  const schema = `erp_project_financial_qa_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  for (const file of ['../platform/001-initial.sql', './014-projects.sql', './101-project-labor-costs.sql',
    '../master-data/005-master-data.sql', './104-project-contracts.sql', './177-project-contract-customer.sql', './178-project-contract-customer-amendments.sql', './106-project-billing.sql', './113-project-indirect-costs.sql', './122-project-budget-revisions.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','BR-MG');`);
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };
  const member = { ...manager, id: 'member', role: 'project_member' };
  const reviewer = { ...manager, id: 'controller', role: 'controller' };
  const reason = 'Registro de execução';
  const period = '2027-02';
  const write = (fn, ...args) => transaction(db, client => fn(client, ...args));
  const project = await write(createProject, manager, { name: 'Obra', budgetMinor: 1000, currency: 'EUR', dueDate: '2027-12-31' });
  const milestone = await write(addProjectMilestone, manager, project.id, { name: 'Execução', dueDate: '2027-10-31' });
  const work = await write(submitProjectTime, member, project.id, { milestoneId: milestone.id, workDate: '2027-02-28', minutes: 120, description: reason });
  await write(reviewProjectTime, manager, project.id, work.id, 'approve', { reason });
  const labor = await write(createProjectLaborCost, manager, project.id, { period, hourlyRateMinor: '60', reason });
  await write(reviewProjectLaborCost, reviewer, project.id, labor.id, { decision: 'approve', reason });
  const large = '90071992547409999999999999';
  for (const [currency, costPeriod, amountMinor, evidenceReference] of [['BRL', period, large, 'BRL-APROVADO'],
    ['EUR', period, '100', 'EUR-APROVADO'], ['EUR', '2027-03', '50', 'EUR-MARÇO']]) {
    const cost = await write(createProjectIndirectCost, manager, project.id, { currency, period: costPeriod, amountMinor, evidenceReference, reason });
    await write(reviewProjectIndirectCost, reviewer, project.id, cost.id, { decision: 'approve', reason });
  }
  const pendingCost = await write(createProjectIndirectCost, manager, project.id, { currency: 'EUR', period, amountMinor: '300', evidenceReference: 'PENDENTE', reason });
  await write(createProjectContract, manager, project.id, { reference: 'CONTRATO-01', agreedMinor: '1000', reason });
  const measure = async (reference, measuredOn, amountMinor) => {
    const record = await write(createProjectMeasurement, manager, project.id,
      { milestoneId: milestone.id, reference, measuredOn, amountMinor, evidenceReference: reference, reason });
    return write(reviewProjectMeasurement, reviewer, project.id, record.id, { decision: 'approve', reason });
  };
  const february = await measure('MED-02', '2027-02-28', '400');
  const march = await measure('MED-03', '2027-03-01', '500');
  const draft = (measurement, reference) => write(createProjectBilling, manager, project.id, { measurementId: measurement.id, reference, reason });
  const review = (item, decision) => write(reviewProjectBilling, reviewer, project.id, item.id, { decision, reason });
  await review(await draft(february, 'FAT-01'), 'reject');
  await review(await draft(february, 'FAT-02'), 'approve');
  const pendingBilling = await draft(march, 'FAT-03');

  await assert.rejects(projectFinancialOverview(db, member, project.id), { code: 'PROJECT_FINANCIAL_OVERVIEW_DENIED' });
  await assert.rejects(projectFinancialOverview(db, { ...reviewer, branchId: 'other' }, project.id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(projectFinancialOverview(db, manager, project.id, { period: '2027-13' }), { code: 'INVALID_PROJECT_FINANCIAL_PERIOD' });
  const report = await projectFinancialOverview(db, reviewer, project.id, { period });
  assert.deepEqual(report.budget, { currency: 'EUR', amountMinor: '1000', approvedCostMinor: '270', remainingMinor: '730' });
  assert.deepEqual(report.currencies, [
    { currency: 'BRL', laborMinor: '0', indirectMinor: large, approvedCostMinor: large,
      billingPendingMinor: '0', billingApprovedMinor: '0', billingRejectedMinor: '0' },
    { currency: 'EUR', laborMinor: '120', indirectMinor: '100', approvedCostMinor: '220',
      billingPendingMinor: '0', billingApprovedMinor: '400', billingRejectedMinor: '400' },
  ]);
  assert.deepEqual((await projectFinancialOverview(db, reviewer, project.id, { period: '2027-03' })).currencies, [
    { currency: 'EUR', laborMinor: '0', indirectMinor: '50', approvedCostMinor: '50',
      billingPendingMinor: '500', billingApprovedMinor: '0', billingRejectedMinor: '0' },
  ]);
  const cumulative = await projectFinancialOverview(db, reviewer, project.id);
  assert.equal(cumulative.currencies[1].approvedCostMinor, '270');
  const interval = { period, toPeriod: '2027-03' };
  assert.deepEqual(await projectFinancialOverview(db, reviewer, project.id, interval), {
    ...cumulative, ...interval,
  });
  assert.deepEqual(await exportProjectFinancialOverview(db, manager, project.id, interval), {
    schemaVersion: 1, projectId: project.id, ...cumulative, ...interval,
  });
  const detail = { ...interval, byPeriod: '1' };
  const marchReport = await projectFinancialOverview(db, reviewer, project.id, { period: '2027-03' });
  const detailed = {
    ...cumulative, ...interval,
    periods: [...report.currencies.map(row => ({ ...row, period })), ...marchReport.currencies.map(row => ({ ...row, period: '2027-03' }))],
  };
  assert.deepEqual(await projectFinancialOverview(db, reviewer, project.id, detail), detailed);
  assert.deepEqual(await exportProjectFinancialOverview(db, manager, project.id, detail), {
    schemaVersion: 1, projectId: project.id, ...detailed,
  });
  assert.deepEqual((await projectFinancialOverview(db, reviewer, project.id, { period: '2027-04', byPeriod: '1' })).periods, []);
  await assert.rejects(projectFinancialOverview(db, reviewer, project.id, { byPeriod: '0' }), { code: 'INVALID_PROJECT_FINANCIAL_BREAKDOWN' });
  await assert.rejects(projectFinancialOverview(db, { ...reviewer, branchId: 'other' }, project.id, detail), { code: 'PROJECT_NOT_FOUND' });
  assert.deepEqual(await projectFinancialOverview(db, reviewer, project.id, { toPeriod: period }), {
    ...report, period: null, toPeriod: period,
  });
  assert.deepEqual(await projectFinancialOverview(db, reviewer, project.id, { period: '2027-04', toPeriod: '2027-04' }), {
    budget: cumulative.budget, period: '2027-04', toPeriod: '2027-04', currencies: [],
  });
  for (const toPeriod of ['2027-01', '2027-13']) {
    await assert.rejects(projectFinancialOverview(db, reviewer, project.id, { period, toPeriod }),
      { code: 'INVALID_PROJECT_FINANCIAL_PERIOD' });
  }
  const exported = await exportProjectFinancialOverview(db, manager, project.id, { period });
  assert.deepEqual(exported, { schemaVersion: 1, projectId: project.id, ...report });
  assert.equal(JSON.parse(JSON.stringify(exported)).currencies[0].approvedCostMinor, large);
  assert.deepEqual(await exportProjectFinancialOverview(db, reviewer, project.id),
    { schemaVersion: 1, projectId: project.id, ...cumulative });
  await assert.rejects(exportProjectFinancialOverview(db, member, project.id), { code: 'PROJECT_FINANCIAL_OVERVIEW_DENIED' });
  await assert.rejects(exportProjectFinancialOverview(db, { ...reviewer, branchId: 'other' }, project.id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(exportProjectFinancialOverview(db, manager, project.id, { period: '2027-13' }),
    { code: 'INVALID_PROJECT_FINANCIAL_PERIOD' });

  const revision = await write(createProjectBudgetRevision, manager, project.id, { amountMinor: '1500', evidenceReference: 'REV-FUTURA', reason });
  const { rows: [{ cutoffDay, followingDay }] } = await db.query(`SELECT
    to_char((now() AT TIME ZONE 'UTC')::date + 1, 'YYYY-MM-DD') AS "cutoffDay",
    to_char((now() AT TIME ZONE 'UTC')::date + 2, 'YYYY-MM-DD') AS "followingDay"`);
  const midnight = `${followingDay}T00:00:00Z`;
  for (const [table, id] of [['erp_project_budget_revision', revision.id], ['erp_project_indirect_cost', pendingCost.id],
    ['erp_project_billing', pendingBilling.id]]) {
    await db.query(`UPDATE ${table} SET status = 'APPROVED', reviewed_at = $2, reviewed_by = $3, review_reason = $4 WHERE id = $1`,
      [id, midnight, reviewer.id, reason]);
  }
  await db.query('UPDATE erp_project SET budget_minor = 1500 WHERE id = $1', [project.id]);
  const historical = { ...detail, asOf: cutoffDay };
  assert.deepEqual(await projectFinancialOverview(db, reviewer, project.id, historical), { ...detailed, asOf: cutoffDay });
  assert.deepEqual(await exportProjectFinancialOverview(db, manager, project.id, historical), {
    schemaVersion: 1, projectId: project.id, ...detailed, asOf: cutoffDay,
  });
  const after = await projectFinancialOverview(db, reviewer, project.id, { ...detail, asOf: followingDay });
  assert.deepEqual(after.budget, { currency: 'EUR', amountMinor: '1500', approvedCostMinor: '570', remainingMinor: '930' });
  assert.equal(after.currencies[1].billingPendingMinor, '0');
  assert.equal(after.currencies[1].billingApprovedMinor, '900');
  await assert.rejects(projectFinancialOverview(db, reviewer, project.id, { asOf: '2027-02-29' }),
    { code: 'INVALID_PROJECT_FINANCIAL_CUTOFF' });
  await assert.rejects(projectFinancialOverview(db, reviewer, project.id, { asOf: '2000-01-01' }), { code: 'PROJECT_NOT_FOUND' });
});
