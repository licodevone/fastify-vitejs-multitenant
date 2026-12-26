import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { createProject } from './index.mjs';
import { createProjectIndirectCost, exportProjectIndirectCosts, listProjectIndirectCosts, previewProjectIndirectCostPosting,
  reviewProjectIndirectCost } from './indirect-costs.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('custo indireto preserva evidência, segregação e somas exatas por moeda e competência', { skip: !url }, async t => {
  const schema = `erp_indirect_cost_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', './014-projects.sql',
    './113-project-indirect-costs.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Outra filial','BR-MG');`);
  for (const file of ['../accounting/004-accounting.sql', '../accounting/009-chart-of-accounts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'project_manager' };
  const reviewer = { ...manager, id: 'reviewer', role: 'controller' };
  const project = await transaction(db, client => createProject(client, manager,
    { name: 'Projeto', budgetMinor: 100, currency: 'BRL', dueDate: '2027-12-31' }));
  const period = '2027-04';
  const largeAmount = '90071992547409999999999999';
  const input = { period, currency: 'brl', amountMinor: largeAmount, evidenceReference: 'DOC-001:1', reason: 'Uso de instalações' };
  const submit = (overrides = {}, actor = manager) => transaction(db, client => createProjectIndirectCost(client, actor, project.id, { ...input, ...overrides }));
  const review = (cost, decision, actor = reviewer) => transaction(db, client => reviewProjectIndirectCost(client, actor, project.id, cost.id,
    { decision, reason: 'Evidência conferida pela controladoria' }));
  await assert.rejects(submit({}, reviewer), { code: 'PROJECT_INDIRECT_COST_ACCESS_DENIED' });
  await assert.rejects(submit({ amountMinor: 9007199254740992 }), { code: 'PROJECT_INDIRECT_COST_INVALID_AMOUNT' });
  await assert.rejects(submit({ period: '2027-13' }), { code: 'PROJECT_INDIRECT_COST_INVALID_PERIOD' });
  await assert.rejects(listProjectIndirectCosts(db, { ...reviewer, branchId: 'other' }, project.id), { code: 'PROJECT_NOT_FOUND' });

  const attempts = await Promise.allSettled([submit(), submit({ evidenceReference: 'doc-001:1', period: '2027-05' })]);
  const initial = attempts.find(attempt => attempt.status === 'fulfilled').value;
  assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.code, 'PROJECT_INDIRECT_COST_CONFLICT');
  assert.deepEqual((await listProjectIndirectCosts(db, manager, project.id)).approvedTotals, []);
  await assert.rejects(review(initial, 'approve', { ...reviewer, id: manager.id }), { code: 'PROJECT_INDIRECT_COST_SEGREGATION' });
  assert.equal((await review(initial, 'reject')).status, 'REJECTED');
  const replacement = await submit();
  const reviews = await Promise.allSettled([review(replacement, 'approve'), review(replacement, 'approve')]);
  assert.equal(reviews.find(attempt => attempt.status === 'fulfilled').value.amountMinor, largeAmount);
  assert.equal(reviews.find(attempt => attempt.status === 'rejected').reason.code, 'PROJECT_INDIRECT_COST_ALREADY_REVIEWED');

  const pending = await submit({ evidenceReference: 'DOC-001:2', amountMinor: 2 });
  await t.test('simula a apropriação do custo aprovado no cenário contábil sem gravar partidas', async () => {
    const accounts = { debitAccount: 'PURCHASE_PRICE_VARIANCE', creditAccount: 'ACCOUNTS_PAYABLE' };
    const preview = (cost, actor = reviewer, input = accounts) => transaction(db, client =>
      previewProjectIndirectCostPosting(client, actor, project.id, cost.id, input), { consistentSnapshot: true });
    await assert.rejects(preview(replacement, manager), { code: 'PROJECT_INDIRECT_COST_ACCESS_DENIED' });
    await assert.rejects(preview(replacement, { ...reviewer, branchId: 'other' }), { code: 'PROJECT_INDIRECT_COST_NOT_FOUND' });
    await assert.rejects(preview(pending), { code: 'PROJECT_INDIRECT_COST_NOT_APPROVED' });
    await assert.rejects(preview(initial), { code: 'PROJECT_INDIRECT_COST_NOT_APPROVED' });
    await assert.rejects(preview(replacement), { code: 'PROJECT_INDIRECT_COST_PERIOD_NOT_OPEN' });
    await db.query("INSERT INTO erp_accounting_period (company_id, period, status) VALUES ('co', $1, 'CLOSED')", [`${period}-01`]);
    await assert.rejects(preview(replacement), { code: 'PROJECT_INDIRECT_COST_PERIOD_NOT_OPEN' });
    await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'co'");
    await assert.rejects(preview(replacement, reviewer, { ...accounts, debitAccount: '5' }),
      { code: 'PROJECT_INDIRECT_COST_POSTING_ACCOUNTS_UNAVAILABLE' });
    await assert.rejects(preview(replacement, reviewer, { ...accounts, creditAccount: 'SALES' }),
      { code: 'PROJECT_INDIRECT_COST_POSTING_ACCOUNTS_UNAVAILABLE' });
    await assert.rejects(preview(replacement, reviewer, { ...accounts, creditAccount: accounts.debitAccount }),
      { code: 'PROJECT_INDIRECT_COST_INVALID_POSTING_ACCOUNTS' });
    const report = await preview(replacement);
    assert.equal(report.period, period);
    assert.equal(report.mode, 'SCENARIO');
    assert.equal(report.status, 'BLOCKED');
    assert.equal(report.currency, 'BRL');
    assert.equal(report.cost.evidenceReference, input.evidenceReference);
    assert.equal(report.cost.reviewedBy, reviewer.id);
    assert.deepEqual(report.blockers, ['ACCOUNTING_SOURCE_NOT_INTEGRATED', 'LEDGER_AMOUNT_OUT_OF_RANGE']);
    assert.deepEqual(report.lines, [
      { account: accounts.debitAccount, debitMinor: largeAmount, creditMinor: '0' },
      { account: accounts.creditAccount, debitMinor: '0', creditMinor: largeAmount },
    ]);
    assert.equal((await db.query('SELECT id FROM erp_ledger_entry')).rowCount, 0);
  });
  await review(await submit({ evidenceReference: 'DOC-001:3', amountMinor: largeAmount }), 'approve');
  await review(await submit({ evidenceReference: 'DOC-002', currency: 'EUR', amountMinor: 35 }), 'approve');
  await review(await submit({ evidenceReference: 'DOC-003', period: '2027-06', amountMinor: 1 }), 'approve');
  const filtered = await listProjectIndirectCosts(db, reviewer, project.id, { period });
  const total = BigInt(largeAmount) * 2n;
  assert.deepEqual(filtered.approvedTotals, [{ currency: 'BRL', amountMinor: total.toString() }, { currency: 'EUR', amountMinor: '35' }]);
  assert.ok(filtered.costs.some(row => row.id === pending.id && row.status === 'PENDING'));
  assert.deepEqual((await listProjectIndirectCosts(db, reviewer, project.id)).approvedTotals,
    [{ currency: 'BRL', amountMinor: (total + 1n).toString() }, { currency: 'EUR', amountMinor: '35' }]);

  await assert.rejects(listProjectIndirectCosts(db, reviewer, project.id, { status: 'OPEN' }),
    { code: 'PROJECT_INDIRECT_COST_INVALID_STATUS' });
  const pendingOnly = await listProjectIndirectCosts(db, reviewer, project.id, { period, status: 'PENDING' });
  assert.deepEqual(pendingOnly.costs.map(row => row.id), [pending.id]);
  assert.deepEqual(pendingOnly.approvedTotals, filtered.approvedTotals);
  const rejectedOnly = await listProjectIndirectCosts(db, reviewer, project.id, { status: 'REJECTED' });
  assert.deepEqual(rejectedOnly.costs.map(row => row.id), [initial.id]);

  await db.query(`INSERT INTO erp_project_indirect_cost
    (id, company_id, branch_id, project_id, period, currency, amount_minor, evidence_reference, reason, created_by)
    SELECT gen_random_uuid(), 'co', 'main', $1, $2, 'BRL', 1, 'PEND-' || item, 'Conferência do limite', 'manager'
    FROM generate_series(1, 100) AS item`, [project.id, `${period}-01`]);
  const pendingPage = await listProjectIndirectCosts(db, reviewer, project.id, { period, status: 'PENDING' });
  assert.equal(pendingPage.truncated, true);
  assert.equal(pendingPage.costs.length, 100);
  assert.ok(pendingPage.costs.every(row => row.status === 'PENDING'));
  const approvedPage = await listProjectIndirectCosts(db, reviewer, project.id, { period, status: 'APPROVED' });
  assert.equal(approvedPage.truncated, false);
  assert.equal(approvedPage.costs.length, 3);
  assert.deepEqual(approvedPage.approvedTotals, filtered.approvedTotals);
  const range = { period, toPeriod: '2027-06', status: 'APPROVED' };
  const rangePage = await listProjectIndirectCosts(db, reviewer, project.id, range);
  assert.deepEqual(rangePage.costs.map(row => row.period), ['2027-06', period, period, period]);
  assert.deepEqual(rangePage.approvedTotals, [{ currency: 'BRL', amountMinor: (total + 1n).toString() },
    { currency: 'EUR', amountMinor: '35' }]);
  assert.deepEqual(await exportProjectIndirectCosts(db, reviewer, project.id, range), {
    schemaVersion: 1, projectId: project.id, ...rangePage, filters: { ...range, limit: 100 },
  });
  assert.deepEqual(await listProjectIndirectCosts(db, reviewer, project.id, { toPeriod: period, status: 'APPROVED' }), approvedPage);
  for (const toPeriod of ['2027-03', '2027-13']) {
    await assert.rejects(listProjectIndirectCosts(db, reviewer, project.id, { period, toPeriod }),
      { code: 'PROJECT_INDIRECT_COST_INVALID_PERIOD' });
  }
  const exported = await exportProjectIndirectCosts(db, reviewer, project.id.toUpperCase(), { period, status: 'PENDING' });
  assert.deepEqual(JSON.parse(JSON.stringify(exported)), {
    schemaVersion: 1, projectId: project.id, ...pendingPage, filters: { period, status: 'PENDING', limit: 100 },
  });
  const allExported = await exportProjectIndirectCosts(db, manager, project.id);
  assert.deepEqual(allExported.filters, { period: null, status: null, limit: 100 });
  await assert.rejects(exportProjectIndirectCosts(db, { ...reviewer, role: 'warehouse' }, project.id),
    { code: 'PROJECT_INDIRECT_COST_ACCESS_DENIED' });
  await assert.rejects(exportProjectIndirectCosts(db, { ...reviewer, branchId: 'other' }, project.id), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(exportProjectIndirectCosts(db, reviewer, project.id, { status: 'OPEN' }),
    { code: 'PROJECT_INDIRECT_COST_INVALID_STATUS' });

  await assert.rejects(db.query('UPDATE erp_project_indirect_cost SET amount_minor = 1 WHERE id = $1', [pending.id]), { code: '55000' });
  await assert.rejects(db.query('DELETE FROM erp_project_indirect_cost WHERE id = $1', [initial.id]), { code: '55000' });
});
