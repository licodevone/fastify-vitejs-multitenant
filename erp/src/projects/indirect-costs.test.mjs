import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { listLedger } from '../accounting/index.mjs';
import { reconcileLedger } from '../accounting/reconcile.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { readProjectIndirectPostingCoverage } from './financial-overview.mjs';
import { createProject } from './index.mjs';
import { createProjectIndirectCost, createProjectIndirectCostPosting, exportProjectIndirectCosts, listProjectIndirectCosts,
  listProjectIndirectCostPostings, previewProjectIndirectCostPosting, reviewProjectIndirectCost,
  reviewProjectIndirectCostPosting } from './indirect-costs.mjs';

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
  await migrate(db);
  const manager = { companyId: 'horizonte', branchId: 'horizonte-sp', id: 'manager', role: 'project_manager' };
  const reviewer = { ...manager, id: 'reviewer', role: 'controller' };
  const project = await transaction(db, client => createProject(client, manager,
    { name: 'Projeto', budgetMinor: 100, currency: 'BRL', dueDate: '2027-12-31' }));
  const period = '2027-04';
  const largeAmount = '90071992547409999999999999';
  await t.test('reconstitui custos e aprovações registrados até o fim do dia UTC', async () => {
    const historicalProject = await transaction(db, client => createProject(client, manager,
      { name: 'Projeto histórico', budgetMinor: 100, currency: 'BRL', dueDate: '2027-12-31' }));
    const [prior, laterReview, laterCost] = [randomUUID(), randomUUID(), randomUUID()];
    const asOf = '2000-01-01';
    for (const [id, date] of [[prior, '2000-01-01T10:00:00Z'], [laterReview, '2000-01-01T23:59:59.999999Z'],
      [laterCost, '2000-01-02T00:00:00Z']]) {
      await db.query(`INSERT INTO erp_project_indirect_cost
        (id, company_id, branch_id, project_id, period, currency, amount_minor, evidence_reference, reason, created_by, created_at)
        VALUES ($1::uuid, 'horizonte', 'horizonte-sp', $2, $3, 'BRL', $4, $1::uuid::text, 'Evidência histórica', 'manager', $5)`,
      [id, historicalProject.id, `${period}-01`, largeAmount, date]);
    }
    for (const [id, date] of [[prior, '2000-01-01T23:59:59.999999Z'], [laterReview, '2000-01-02T00:00:00Z']]) {
      await db.query(`UPDATE erp_project_indirect_cost SET status = 'APPROVED', reviewed_by = 'reviewer',
        reviewed_at = $2, review_reason = 'Parecer histórico' WHERE id = $1`, [id, date]);
    }
    const selection = { asOf, period, limit: 1 };
    const page = await listProjectIndirectCosts(db, reviewer, historicalProject.id, selection);
    assert.equal(page.asOf, asOf);
    assert.equal(page.total, '2');
    assert.equal(page.nextCursor, laterReview);
    assert.deepEqual(page.costs.map(row => [row.id, row.status, row.reviewedBy, row.reviewedAt, row.reviewReason]),
      [[laterReview, 'PENDING', null, null, null]]);
    assert.deepEqual(page.approvedTotals, [{ currency: 'BRL', amountMinor: largeAmount }]);
    const next = await listProjectIndirectCosts(db, reviewer, historicalProject.id, { ...selection, cursor: laterReview });
    assert.deepEqual(next.costs.map(row => [row.id, row.status, row.reviewedBy]), [[prior, 'APPROVED', 'reviewer']]);
    assert.deepEqual(next.approvedTotals, page.approvedTotals);
    const approved = await listProjectIndirectCosts(db, reviewer, historicalProject.id, { ...selection, status: 'APPROVED' });
    assert.deepEqual(approved.costs, next.costs);
    assert.deepEqual(await exportProjectIndirectCosts(db, reviewer, historicalProject.id, selection),
      { schemaVersion: 1, projectId: historicalProject.id, ...page, filters: { ...selection, status: null } });
    await assert.rejects(listProjectIndirectCosts(db, reviewer, historicalProject.id, { ...selection, cursor: laterCost }),
      { code: 'PROJECT_INDIRECT_COST_INVALID_CURSOR' });
    await assert.rejects(listProjectIndirectCosts(null, reviewer, historicalProject.id, { asOf: '2000-02-30' }),
      { code: 'PROJECT_INDIRECT_COST_INVALID_CUTOFF' });
  });
  const input = { period, currency: 'brl', amountMinor: largeAmount, evidenceReference: 'DOC-001:1', reason: 'Uso de instalações' };
  const submit = (overrides = {}, actor = manager) => transaction(db, client => createProjectIndirectCost(client, actor, project.id, { ...input, ...overrides }));
  const review = (cost, decision, actor = reviewer) => transaction(db, client => reviewProjectIndirectCost(client, actor, project.id, cost.id,
    { decision, reason: 'Evidência conferida pela controladoria' }));
  await assert.rejects(submit({}, reviewer), { code: 'PROJECT_INDIRECT_COST_ACCESS_DENIED' });
  await assert.rejects(submit({ amountMinor: 9007199254740992 }), { code: 'PROJECT_INDIRECT_COST_INVALID_AMOUNT' });
  await assert.rejects(submit({ period: '2027-13' }), { code: 'PROJECT_INDIRECT_COST_INVALID_PERIOD' });
  await assert.rejects(listProjectIndirectCosts(db, { ...reviewer, branchId: 'horizonte-mg' }, project.id), { code: 'PROJECT_NOT_FOUND' });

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
    await assert.rejects(preview(replacement, { ...reviewer, branchId: 'horizonte-mg' }), { code: 'PROJECT_INDIRECT_COST_NOT_FOUND' });
    await assert.rejects(preview(pending), { code: 'PROJECT_INDIRECT_COST_NOT_APPROVED' });
    await assert.rejects(preview(initial), { code: 'PROJECT_INDIRECT_COST_NOT_APPROVED' });
    await assert.rejects(preview(replacement), { code: 'PROJECT_INDIRECT_COST_PERIOD_NOT_OPEN' });
    await db.query("INSERT INTO erp_accounting_period (company_id, period, status) VALUES ('horizonte', $1, 'CLOSED')", [`${period}-01`]);
    await assert.rejects(preview(replacement), { code: 'PROJECT_INDIRECT_COST_PERIOD_NOT_OPEN' });
    await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'horizonte'");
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
    assert.deepEqual(report.blockers, ['LEDGER_AMOUNT_OUT_OF_RANGE']);
    assert.deepEqual(report.lines, [
      { account: accounts.debitAccount, debitMinor: largeAmount, creditMinor: '0' },
      { account: accounts.creditAccount, debitMinor: '0', creditMinor: largeAmount },
    ]);
    assert.equal((await db.query('SELECT id FROM erp_ledger_entry')).rowCount, 0);
  });
  await review(await submit({ evidenceReference: 'DOC-001:3', amountMinor: largeAmount }), 'approve');
  const bookable = await review(await submit({ evidenceReference: 'DOC-002', currency: 'EUR', amountMinor: 35 }), 'approve');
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
    SELECT gen_random_uuid(), 'horizonte', 'horizonte-sp', $1, $2, 'BRL', 1, 'PEND-' || item, 'Conferência do limite', 'manager'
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
  const firstRangePage = await listProjectIndirectCosts(db, reviewer, project.id, { ...range, limit: '2' });
  assert.deepEqual(firstRangePage, { ...rangePage, costs: rangePage.costs.slice(0, 2), truncated: true,
    total: '4', nextCursor: rangePage.costs[1].id });
  const cursor = firstRangePage.nextCursor;
  const secondRangePage = await listProjectIndirectCosts(db, reviewer, project.id, { ...range, limit: 2, cursor });
  assert.deepEqual(secondRangePage, { ...rangePage, costs: rangePage.costs.slice(2), total: '4', nextCursor: null });
  assert.deepEqual(await exportProjectIndirectCosts(db, reviewer, project.id, { ...range, limit: 2, cursor }), {
    schemaVersion: 1, projectId: project.id, ...secondRangePage, filters: { ...range, limit: 2, cursor },
  });
  await assert.rejects(listProjectIndirectCosts(db, reviewer, project.id, { cursor: '00000000-0000-0000-0000-000000000000' }),
    { code: 'PROJECT_INDIRECT_COST_INVALID_CURSOR' });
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

  await t.test('contabiliza uma única proposta válida com aprovação independente e reconciliação do razão', async () => {
    const accounts = { debitAccount: 'PURCHASE_PRICE_VARIANCE', creditAccount: 'ACCOUNTS_PAYABLE' };
    const approver = { ...reviewer, id: 'posting-reviewer' };
    const propose = (cost, actor = reviewer) => transaction(db, client => createProjectIndirectCostPosting(
      client, actor, project.id, cost.id, { ...accounts, reason: 'Apropriação do serviço' }));
    const decide = (posting, decision = 'approve', actor = approver) => transaction(db, client => reviewProjectIndirectCostPosting(
      client, actor, project.id, bookable.id, posting.id, { decision, reason: 'Conferência da apropriação' }));
    const postings = (actor = reviewer) => listProjectIndirectCostPostings(db, actor, project.id, bookable.id);
    const coverage = status => readProjectIndirectPostingCoverage(db, manager, project.id, { period, status });
    assert.ok((await coverage('NO_PROPOSAL')).costs.some(row => row.costId === bookable.id));
    await assert.rejects(readProjectIndirectPostingCoverage(db, { ...manager, branchId: 'horizonte-mg' }, project.id),
      { code: 'PROJECT_NOT_FOUND' });
    assert.equal((await previewProjectIndirectCostPosting(db, reviewer, project.id, bookable.id, accounts)).status, 'READY');
    await assert.rejects(propose(replacement), { code: 'PROJECT_INDIRECT_COST_LEDGER_AMOUNT_OUT_OF_RANGE' });
    await assert.rejects(propose(pending), { code: 'PROJECT_INDIRECT_COST_NOT_APPROVED' });
    await assert.rejects(propose(bookable, manager), { code: 'PROJECT_INDIRECT_COST_ACCESS_DENIED' });
    await assert.rejects(postings({ ...reviewer, branchId: 'horizonte-mg' }), { code: 'PROJECT_INDIRECT_COST_NOT_FOUND' });
    const rejected = await propose(bookable);
    await assert.rejects(decide(rejected, 'approve', reviewer), { code: 'PROJECT_INDIRECT_COST_POSTING_SEGREGATION' });
    assert.equal((await decide(rejected, 'reject')).status, 'REJECTED');
    assert.deepEqual((await coverage('REJECTED')).costs.map(row => row.postingId), [rejected.id]);
    const attempts = await Promise.allSettled([propose(bookable), propose(bookable)]);
    const proposal = attempts.find(attempt => attempt.status === 'fulfilled').value;
    assert.deepEqual((await coverage('PENDING')).costs.map(row => row.postingId), [proposal.id]);
    assert.deepEqual((await coverage('REJECTED')).costs, []);
    assert.equal(attempts.find(attempt => attempt.status === 'rejected').reason.code, 'PROJECT_INDIRECT_COST_POSTING_CONFLICT');
    await db.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'horizonte' AND period = $1", [`${period}-01`]);
    await assert.rejects(decide(proposal), { code: 'PROJECT_INDIRECT_COST_PERIOD_NOT_OPEN' });
    assert.equal((await db.query('SELECT id FROM erp_ledger_entry')).rowCount, 0);
    await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'horizonte' AND period = $1", [`${period}-01`]);
    const decisions = await Promise.allSettled([decide(proposal), decide(proposal)]);
    const booked = decisions.find(attempt => attempt.status === 'fulfilled').value;
    assert.equal(decisions.find(attempt => attempt.status === 'rejected').reason.code, 'PROJECT_INDIRECT_COST_POSTING_ALREADY_REVIEWED');
    assert.equal(booked.status, 'APPROVED');
    assert.ok(booked.postedEntryId);
    assert.deepEqual((await postings(manager)).postings.map(row => row.status), ['APPROVED', 'REJECTED']);
    await assert.rejects(propose(bookable), { code: 'PROJECT_INDIRECT_COST_POSTING_CONFLICT' });
    const ledger = await listLedger(db, approver, { period, module: 'project_indirect_cost' });
    assert.equal(ledger.entries.length, 1);
    assert.equal(String(ledger.entries[0].id), booked.postedEntryId);
    assert.equal((await reconcileLedger(db, approver, { period })).balanced, true);
    const postedCoverage = await coverage('POSTED');
    assert.deepEqual(postedCoverage.costs, [{ costId: bookable.id, period, currency: 'EUR', amountMinor: '35',
      evidenceReference: bookable.evidenceReference, postingId: proposal.id, ledgerEntryId: booked.postedEntryId, status: 'POSTED' }]);
    assert.ok(postedCoverage.summary.some(row => row.status === 'NO_PROPOSAL' && row.currency === 'BRL'));
    assert.ok((await coverage('UNRESOLVED')).costs.every(row => row.costId !== bookable.id));
    await assert.rejects(db.query('DELETE FROM erp_project_indirect_cost_posting WHERE id = $1', [proposal.id]), { code: '55000' });
    await db.query(`INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
      VALUES ($1,3,'PURCHASE_PRICE_VARIANCE',1,0)`, [booked.postedEntryId]);
    assert.deepEqual((await coverage('LEDGER_MISMATCH')).costs.map(row => row.costId), [bookable.id]);
    assert.deepEqual((await coverage('POSTED')).costs, []);
    assert.ok((await coverage('UNRESOLVED')).costs.some(row => row.costId === bookable.id && row.status === 'LEDGER_MISMATCH'));
  });

  await t.test('pagina a fila de custos indiretos sem alterar os totais do recorte', async () => {
    await db.query(`UPDATE erp_project_indirect_cost SET status = 'APPROVED', reviewed_by = 'reviewer',
      reviewed_at = clock_timestamp(), review_reason = 'Conferido'
      WHERE project_id = $1 AND left(evidence_reference, 5) = 'PEND-'`, [project.id]);
    const selection = { period, toPeriod: '2027-06', status: 'UNRESOLVED' };
    const report = query => readProjectIndirectPostingCoverage(db, manager, project.id, query);
    const first = await report(selection);
    assert.equal(first.costs.length, 50);
    assert.equal(first.costs[0].period, '2027-06');
    const second = await report({ ...selection, cursor: first.nextCursor });
    assert.equal(second.costs.length, 50);
    const last = await report({ ...selection, cursor: second.nextCursor });
    assert.equal(last.costs.length, 4);
    assert.equal(last.nextCursor, null);
    assert.equal(new Set([...first.costs, ...second.costs, ...last.costs].map(row => row.costId)).size, 104);
    assert.deepEqual(second.summary, first.summary);
    assert.deepEqual(last.summary, first.summary);
    const exact = await report({ ...selection, evidenceReference: ' doc-001:1 ' });
    assert.deepEqual(exact.costs.map(row => row.costId), [replacement.id]);
    assert.equal(exact.summary[0].amountMinor, largeAmount);
    assert.equal((await report({ ...selection, evidenceReference: 'doc-001' })).costs.length, 0);
    assert.equal((await report({ toPeriod: period })).summary.reduce((count, row) => count + Number(row.count), 0), 103);
    await assert.rejects(report({ period, toPeriod: '2027-03' }), { code: 'INVALID_PROJECT_FINANCIAL_PERIOD' });
    await assert.rejects(report({ evidenceReference: '\0' }), { code: 'INVALID_PROJECT_INDIRECT_COVERAGE_EVIDENCE' });
    await assert.rejects(report({ cursor: `2027-13/${bookable.id}` }), { code: 'INVALID_PROJECT_INDIRECT_COVERAGE_CURSOR' });
  });
});
