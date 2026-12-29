import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate, transaction } from '../platform/store.mjs';
import { changePeriod, postJournalDelta } from './index.mjs';
import { compareCompanyPeriodClosing, exportCompanyPeriodClosing, inspectBranchClosingReconciliation, inspectCompanyPeriodClosing,
  requirePeriodClosingChecks }
  from './result-closing-readiness.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const manager = { id: 'manager', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'accounting_manager' };
const period = '2035-02';

test('diagnóstico empresarial valida acesso e competência antes da leitura', async () => {
  await assert.rejects(inspectCompanyPeriodClosing(null, { ...manager, role: 'controller' }, { period }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(exportCompanyPeriodClosing(null, manager, { period: '2035-13' }),
    { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(inspectCompanyPeriodClosing(null, manager, { period, branchStatus: 'UNKNOWN' }),
    { code: 'INVALID_ACCOUNTING_CLOSING_BRANCH_STATUS' });
  await assert.rejects(inspectCompanyPeriodClosing(null, manager, { period, branchId: [] }),
    { code: 'INVALID_ACCOUNTING_CLOSING_BRANCH' });
  await assert.rejects(inspectCompanyPeriodClosing(null, manager, { period, blocker: 'UNKNOWN' }),
    { code: 'INVALID_ACCOUNTING_CLOSING_BLOCKER' });
  await assert.rejects(inspectCompanyPeriodClosing(null, manager, { period, proposalStage: ['POSTED'] }),
    { code: 'INVALID_ACCOUNTING_CLOSING_PROPOSAL_STAGE' });
  await assert.rejects(inspectCompanyPeriodClosing(null, manager, { period, proposalCoverage: '0' }),
    { code: 'INVALID_ACCOUNTING_CLOSING_PROPOSAL_COVERAGE' });
  await assert.rejects(inspectCompanyPeriodClosing(null, manager, { period, resultCoverage: '0' }),
    { code: 'INVALID_ACCOUNTING_CLOSING_RESULT_COVERAGE' });
  await assert.rejects(inspectCompanyPeriodClosing(null, manager, { period, ledgerModuleCoverage: '0' }),
    { code: 'INVALID_ACCOUNTING_CLOSING_LEDGER_COVERAGE' });
  await assert.rejects(inspectCompanyPeriodClosing(null, manager, { period, closureAction: '0' }),
    { code: 'INVALID_ACCOUNTING_CLOSURE_ACTION' });
  assert.throws(() => requirePeriodClosingChecks({ ledgerBalanced: false, resultClosingReady: false }),
    { code: 'ACCOUNTING_RECONCILIATION_REQUIRED' });
  assert.throws(() => requirePeriodClosingChecks({ ledgerBalanced: true, resultClosingReady: false }),
    { code: 'ACCOUNTING_RESULT_CLOSING_REQUIRED' });
  assert.doesNotThrow(() => requirePeriodClosingChecks({ ledgerBalanced: true, resultClosingReady: true }));
  await assert.rejects(compareCompanyPeriodClosing(null, manager, { from: period, to: period }),
    { code: 'INVALID_ACCOUNTING_CLOSING_COMPARISON_RANGE' });
  await assert.rejects(compareCompanyPeriodClosing(null, { ...manager, role: 'controller' }, { from: '2035-01', to: period }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
});

test('diagnóstico reúne conciliação de todas as filiais da empresa e situação da competência', { skip: !testUrl }, async t => {
  const schema = `erp_period_closing_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);

  const inspect = branchStatus => transaction(db, client => inspectCompanyPeriodClosing(client, manager, { period, branchStatus }),
    { consistentSnapshot: true });
  const initial = await inspect();
  assert.equal(initial.periodStatus, 'UNREGISTERED');
  assert.equal(initial.ready, true);
  assert.deepEqual(initial.branches.map(branch => branch.branchId), ['horizonte-mg', 'horizonte-sp']);
  assert.ok(initial.branches.every(branch => branch.resultClosingStatus === 'NOT_PARTICIPATING'));
  assert.ok(initial.branches.every(branch => !branch.blockers.length && !branch.ledgerDifferences.length
    && !branch.ledgerDifferencesTruncated));
  assert.deepEqual(await exportCompanyPeriodClosing(db, manager, { period, closureAction: '1' }),
    { schemaVersion: 1, ...initial, closureAction: { allowed: true, blocker: null } });

  const journal = [{
    id: 'J-COMPANY-CHECK', currency: 'BRL', sourceType: 'receipt', sourceId: 'R-COMPANY-CHECK',
    occurredAt: '2035-02-03T12:00:00.000Z',
    lines: [{ account: 'A', debitMinor: 20, creditMinor: 0 }, { account: 'B', debitMinor: 0, creditMinor: 20 }],
  }];
  const branch = { ...manager, branchId: 'horizonte-mg' };
  const documentId = randomUUID();
  await db.query(`INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
    VALUES ($1, $2, $3, $4), ($5, 'vertice', 'vertice-pr', $4)`,
  [documentId, branch.companyId, branch.branchId, { journal }, randomUUID()]);
  const pending = await inspect();
  assert.equal(pending.ready, false);
  assert.equal(pending.ledgerBalanced, false);
  assert.equal(pending.resultClosingReady, true);
  assert.equal(pending.branches[0].ledgerSummary.missing, 1);
  assert.deepEqual(pending.branches[0].blockers, ['LEDGER_RECONCILIATION_REQUIRED']);
  assert.deepEqual(pending.branches[0].ledgerDifferences, [{
    module: 'purchase', documentId, sourceEntryId: 'J-COMPANY-CHECK', status: 'MISSING', fields: [], fieldDifferences: [],
    lineDifferences: [
      { number: 1, status: 'MISSING', fields: [],
        source: { account: 'A', currency: 'BRL', debitMinor: '20', creditMinor: '0' }, ledger: null },
      { number: 2, status: 'MISSING', fields: [],
        source: { account: 'B', currency: 'BRL', debitMinor: '0', creditMinor: '20' }, ledger: null },
    ],
  }]);
  assert.equal(pending.branches[0].ledgerDifferencesTruncated, false);
  assert.equal(pending.branches[1].ledgerBalanced, true);
  assert.deepEqual(pending.branches[1].ledgerDifferences, []);
  assert.deepEqual(await transaction(db, client => exportCompanyPeriodClosing(client, manager, { period }),
    { consistentSnapshot: true }), { schemaVersion: 1, ...pending });
  const withBlocked = await inspect('BLOCKED');
  const branchSummary = { total: 2, blocked: 1, clear: 1, byBlocker: {
    LEDGER_RECONCILIATION_REQUIRED: 1, RESULT_CLOSING_POSTING_REQUIRED: 0, RESULT_CLOSING_RESIDUAL_BALANCES: 0,
  } };
  assert.deepEqual(withBlocked, { ...pending, branches: [pending.branches[0]],
    filters: { branchStatus: 'BLOCKED' }, filteredCount: 1, branchSummary });
  assert.deepEqual(await inspect('CLEAR'), { ...withBlocked, branches: [pending.branches[1]], filters: { branchStatus: 'CLEAR' } });
  assert.deepEqual(await inspect('ALL'), { ...withBlocked, branches: pending.branches, filters: { branchStatus: 'ALL' }, filteredCount: 2 });
  assert.deepEqual(await transaction(db, client => exportCompanyPeriodClosing(client, manager, { period, branchStatus: 'BLOCKED' }),
    { consistentSnapshot: true }), { schemaVersion: 1, ...withBlocked });
  const triage = selection => transaction(db, client => inspectCompanyPeriodClosing(client, manager, { period, ...selection }),
    { consistentSnapshot: true });
  const blocker = 'LEDGER_RECONCILIATION_REQUIRED';
  assert.deepEqual(await triage({ blocker }), { ...withBlocked, filters: { blocker } });
  const clearBranchSelection = { branchId: 'horizonte-sp', branchStatus: 'CLEAR' };
  assert.deepEqual(await triage(clearBranchSelection), { ...withBlocked, branches: [pending.branches[1]],
    filteredCount: 1, filters: clearBranchSelection });
  const withClosureAction = await triage({ ...clearBranchSelection, closureAction: '1' });
  assert.deepEqual(withClosureAction.closureAction, { allowed: false, blocker: 'ACCOUNTING_RECONCILIATION_REQUIRED' });
  assert.deepEqual(withClosureAction.branches, [pending.branches[1]]);
  assert.deepEqual(await exportCompanyPeriodClosing(db, manager, { period, ...clearBranchSelection, closureAction: '1' }),
    { schemaVersion: 1, ...withClosureAction });
  await assert.rejects(triage({ branchId: 'vertice-pr' }), { code: 'ACCOUNTING_BRANCH_NOT_FOUND' });
  const stageSelection = { blocker, proposalStage: 'NO_PROPOSAL' };
  const noProposal = await triage(stageSelection);
  assert.deepEqual(noProposal.filters, stageSelection);
  assert.deepEqual(noProposal.branches, [{ ...pending.branches[0], latestProposal: null }]);
  assert.deepEqual(noProposal.branchSummary, branchSummary);
  assert.equal(noProposal.proposalSummary.byStage.NO_PROPOSAL, 2);
  assert.deepEqual(await triage({ ...stageSelection, branchStatus: 'CLEAR' }), {
    ...noProposal, branches: [], filteredCount: 0, filters: { ...stageSelection, branchStatus: 'CLEAR' },
  });
  const compare = (from, to) => transaction(db, client => compareCompanyPeriodClosing(client, manager, { from, to }),
    { consistentSnapshot: true });
  const added = await compare('2035-01', period);
  assert.deepEqual(added.from, { period: '2035-01', periodStatus: 'UNREGISTERED', ready: true, blockedBranches: 0 });
  assert.deepEqual(added.to, { period, periodStatus: 'UNREGISTERED', ready: false, blockedBranches: 1 });
  assert.deepEqual(added.byBlocker[blocker], { added: 1, resolved: 0, retained: 0 });
  assert.deepEqual(added.branches.map(row => [row.branchId, row.added]), [['horizonte-mg', [blocker]], ['horizonte-sp', []]]);
  const later = await compare(period, '2035-03');
  assert.deepEqual(later.byBlocker[blocker], { added: 0, resolved: 1, retained: 0 });
  assert.deepEqual(later.branches[0].resolved, [blocker]);
  const compareModules = (from, to) => transaction(db, client =>
    compareCompanyPeriodClosing(client, manager, { from, to, ledgerModuleCoverage: '1' }), { consistentSnapshot: true });
  const zeroModuleCounts = { branches: 0, missing: 0, extra: 0, mismatched: 0 };
  const missingModuleCounts = { ...zeroModuleCounts, branches: 1, missing: 1 };
  const addedModules = await compareModules('2035-01', period);
  const resolvedModules = await compareModules(period, '2035-03');
  assert.deepEqual(addedModules, { ...added, ledgerModuleComparison: [
    { module: 'purchase', from: zeroModuleCounts, to: missingModuleCounts, delta: missingModuleCounts },
  ] });
  assert.deepEqual(resolvedModules, { ...later, ledgerModuleComparison: [
    { module: 'purchase', from: missingModuleCounts, to: zeroModuleCounts, delta: { ...zeroModuleCounts, branches: -1, missing: -1 } },
  ] });
  const compareFiltered = selection => transaction(db, client => compareCompanyPeriodClosing(client, manager,
    { from: '2035-01', to: period, ...selection }), { consistentSnapshot: true });
  const addedFilter = { change: 'ADDED', blocker };
  const exactBranch = { branchId: 'horizonte-sp' };
  assert.deepEqual(await compareFiltered(exactBranch), {
    ...added, branches: [added.branches[1]], filteredCount: 1, totalBranches: 2, filters: exactBranch,
  });
  assert.deepEqual(await compareFiltered({ ...exactBranch, ...addedFilter }), {
    ...added, branches: [], filteredCount: 0, totalBranches: 2, filters: { ...exactBranch, ...addedFilter },
  });
  await assert.rejects(compareFiltered({ branchId: 'vertice-pr' }), { code: 'ACCOUNTING_BRANCH_NOT_FOUND' });
  assert.deepEqual(await compareFiltered({ ...addedFilter, ledgerModuleCoverage: '1' }),
    { ...addedModules, branches: [added.branches[0]], filteredCount: 1, totalBranches: 2, filters: addedFilter });
  const clearFilter = { change: 'CLEAR' };
  assert.deepEqual(await compareFiltered(clearFilter),
    { ...added, branches: [added.branches[1]], filteredCount: 1, totalBranches: 2, filters: clearFilter });
  for (const filters of [{ change: 'CLEAR', blocker }, { change: 'RESOLVED', blocker }, { change: 'RETAINED', blocker }]) {
    assert.deepEqual(await compareFiltered(filters), { ...added, branches: [], filteredCount: 0, totalBranches: 2, filters });
  }
  assert.deepEqual((await compareFiltered({ blocker })).branches, [added.branches[0]]);

  await db.query("INSERT INTO erp_chart_account (company_id, code, name, type, postable) VALUES ($1, 'B', 'Receita sintética', 'REVENUE', true)", [manager.companyId]);
  await transaction(db, client => postJournalDelta(client, branch, { module: 'purchase', documentId, entries: journal }));
  const reconciled = await inspect();
  assert.equal(reconciled.periodStatus, 'OPEN');
  assert.equal(reconciled.ready, true);
  assert.deepEqual(reconciled.branches[0].blockers, []);
  assert.deepEqual(reconciled.branches[0].ledgerDifferences, []);
  const withoutBlocked = await inspect('BLOCKED');
  assert.equal(withoutBlocked.filteredCount, 0);
  assert.equal(withoutBlocked.ready, true);
  assert.deepEqual(withoutBlocked.branches, []);
  const resultCoverage = await transaction(db, client => inspectCompanyPeriodClosing(client, manager, { period, resultCoverage: '1' }),
    { consistentSnapshot: true });
  assert.equal(resultCoverage.ready, reconciled.ready);
  assert.deepEqual(resultCoverage.resultCoverageSummary,
    { withoutPosting: 2, withResultBalances: 1, withUnclassifiedBalances: 1 });
  assert.deepEqual(resultCoverage.branches.map(row => row.unpostedResult), [
    { currencies: [{ currency: 'BRL', resultMinor: '20', accounts: 1 }],
      unclassifiedAccounts: [{ account: 'A', currency: 'BRL', closingMinor: '20' }] },
    { currencies: [], unclassifiedAccounts: [] },
  ]);
  const filteredResultCoverage = await transaction(db,
    client => exportCompanyPeriodClosing(client, manager, { period, branchStatus: 'BLOCKED', resultCoverage: '1' }),
    { consistentSnapshot: true });
  assert.deepEqual(filteredResultCoverage.branches, []);
  assert.deepEqual(filteredResultCoverage.resultCoverageSummary, resultCoverage.resultCoverageSummary);
  await transaction(db, client => changePeriod(client, manager, { period, action: 'close', reason: 'Conferência sintética' }));
  const closed = await inspect();
  assert.equal(closed.periodStatus, 'CLOSED');
  assert.equal(closed.ready, false);
  assert.equal(closed.ledgerBalanced, true);
  assert.deepEqual((await triage({ closureAction: '1' })).closureAction,
    { allowed: false, blocker: 'ACCOUNTING_PERIOD_UNCHANGED' });

  const manyEntries = Array.from({ length: 101 }, (_, index) => ({
    ...journal[0], id: `J-MISSING-${String(index).padStart(3, '0')}`,
  }));
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1',
    [documentId, { journal: [...journal, ...manyEntries] }]);
  const limited = (await inspect()).branches[0];
  assert.equal(limited.ledgerSummary.missing, 101);
  assert.equal(limited.ledgerDifferences.length, 100);
  assert.equal(limited.ledgerDifferences[0].sourceEntryId, 'J-MISSING-000');
  assert.equal(limited.ledgerDifferencesTruncated, true);
  const additionalDocument = randomUUID();
  await db.query(`INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
    VALUES ($1, 'horizonte', 'horizonte-sp', $2)`, [additionalDocument, { journal }]);
  const ledgerCoverage = branchStatus => transaction(db,
    client => inspectCompanyPeriodClosing(client, manager, { period, branchStatus, ledgerModuleCoverage: '1' }),
    { consistentSnapshot: true });
  const companyModuleTotals = [{ module: 'purchase', branches: 2, missing: 102, extra: 0, mismatched: 0 }];
  const covered = await ledgerCoverage('ALL');
  assert.deepEqual(covered.ledgerModuleSummary, companyModuleTotals);
  assert.deepEqual(covered.branches[0].ledgerModuleSummary, [{ module: 'purchase', missing: 101, extra: 0, mismatched: 0 }]);
  assert.deepEqual(covered.branches[1].ledgerModuleSummary, [{ module: 'purchase', missing: 1, extra: 0, mismatched: 0 }]);
  const clearWithModules = await ledgerCoverage('CLEAR');
  assert.deepEqual(clearWithModules.branches, []);
  assert.deepEqual(clearWithModules.ledgerModuleSummary, companyModuleTotals);
  await db.query('DELETE FROM erp_purchase WHERE id = $1', [additionalDocument]);
  const branchReport = (branchId, offset, status, documentId, sourceEntryId) => transaction(db,
    client => inspectBranchClosingReconciliation(client, manager, { period, branchId, offset, status, documentId, sourceEntryId }), { consistentSnapshot: true });
  const first = await branchReport(branch.branchId);
  assert.deepEqual(first.differences, limited.ledgerDifferences);
  assert.equal(first.nextOffset, 100);
  const second = await branchReport(branch.branchId, String(first.nextOffset));
  assert.equal(second.offset, 100);
  assert.equal(second.nextOffset, null);
  assert.equal(second.truncated, false);
  assert.deepEqual(second.summary, first.summary);
  assert.deepEqual(second.differences.map(item => item.sourceEntryId), ['J-MISSING-100']);
  const withAmounts = await transaction(db, client => inspectBranchClosingReconciliation(client, manager,
    { period, branchId: branch.branchId, offset: 100, amountSummary: '1' }), { consistentSnapshot: true });
  assert.deepEqual(withAmounts.differences, second.differences);
  assert.deepEqual(withAmounts.summary, second.summary);
  const firstEntryAmount = journal[0].lines.reduce((total, line) => total + BigInt(line.debitMinor), 0n);
  const fullAmount = String(firstEntryAmount * 101n);
  assert.deepEqual(withAmounts.amountSummary, [{ currency: journal[0].currency,
    sourceDebitMinor: fullAmount, sourceCreditMinor: fullAmount, ledgerDebitMinor: '0', ledgerCreditMinor: '0',
    incompleteSourceLines: '0', incompleteLedgerLines: '0' }]);
  assert.deepEqual(withAmounts.filters, { amountSummary: '1' });
  await assert.rejects(inspectBranchClosingReconciliation(null, manager, { period, branchId: branch.branchId, amountSummary: '0' }),
    { code: 'INVALID_LEDGER_DIFFERENCE_AMOUNT_SUMMARY' });
  const bySource = await branchReport(branch.branchId, 0, 'MISSING', documentId, ' J-MISSING-100 ');
  assert.deepEqual(bySource.differences, second.differences);
  assert.deepEqual(bySource.summary, first.summary);
  assert.deepEqual(bySource.filters, { status: 'MISSING', documentId, sourceEntryId: 'J-MISSING-100' });
  assert.equal(bySource.filteredCount, 1);
  assert.equal(bySource.nextOffset, null);
  assert.equal((await branchReport(branch.branchId, 0, undefined, undefined, 'J-MISSING-%')).filteredCount, 0);
  await assert.rejects(branchReport(branch.branchId, 0, undefined, undefined, '  '), { code: 'INVALID_LEDGER_DIFFERENCE_SOURCE_ENTRY' });
  const missing = await branchReport(branch.branchId, 100, 'MISSING');
  assert.deepEqual(missing, { ...second, filteredCount: 101, filters: { status: 'MISSING' } });
  const extra = await branchReport(branch.branchId, 0, 'EXTRA');
  assert.equal(extra.filteredCount, 0);
  assert.equal(extra.balanced, false);
  assert.deepEqual(extra.summary, first.summary);
  assert.deepEqual(extra.differences, []);
  assert.equal(extra.nextOffset, null);
  assert.deepEqual((await branchReport('horizonte-sp')).differences, []);
  await assert.rejects(branchReport('vertice-pr'), { code: 'ACCOUNTING_BRANCH_NOT_FOUND' });
  await assert.rejects(branchReport(branch.branchId, '-1'), { code: 'INVALID_LEDGER_DIFFERENCE_OFFSET' });

  const laterDocumentId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
    [laterDocumentId, branch.companyId, branch.branchId, { journal: [{ ...journal[0], id: 'J-LATER-DOCUMENT' }] }]);
  const unfiltered = await branchReport(branch.branchId);
  assert.ok(unfiltered.differences.every(item => item.documentId !== laterDocumentId));
  const located = await branchReport(branch.branchId, 0, 'MISSING', laterDocumentId.toUpperCase());
  assert.deepEqual(located.summary, unfiltered.summary);
  assert.equal(located.filteredCount, 1);
  assert.deepEqual(located.filters, { status: 'MISSING', documentId: laterDocumentId });
  assert.deepEqual(located.differences.map(item => item.sourceEntryId), ['J-LATER-DOCUMENT']);
  assert.equal(located.nextOffset, null);
  assert.equal((await branchReport(branch.branchId, 0, 'EXTRA', laterDocumentId)).filteredCount, 0);
  assert.deepEqual((await branchReport('horizonte-sp', 0, undefined, laterDocumentId)).differences, []);
  await assert.rejects(branchReport(branch.branchId, 0, undefined, 'not-a-document'), { code: 'INVALID_LEDGER_DIFFERENCE_DOCUMENT' });

  const [olderProposal, latestProposalId] = [randomUUID(), randomUUID()];
  const insertProposal = (id, createdAt) => db.query(`
    INSERT INTO erp_result_closing_proposal (id, company_id, branch_id, period, equity_account, snapshot, created_by, created_at, reason)
    VALUES ($1, $2, $3, $4, '3', '{}', 'controller', $5, 'Proposta sintética')`,
  [id, branch.companyId, branch.branchId, `${period}-01`, createdAt]);
  await insertProposal(olderProposal, '2035-02-04T12:00:00Z');
  await db.query(`UPDATE erp_result_closing_proposal SET status = 'REJECTED', reviewed_by = 'manager',
    reviewed_at = '2035-02-04T13:00:00Z', review_reason = 'Revisão sintética' WHERE id = $1`, [olderProposal]);
  await insertProposal(latestProposalId, '2035-02-05T12:00:00Z');
  const proposalFilters = { period, proposalCoverage: '1' };
  const coverage = await transaction(db, client => inspectCompanyPeriodClosing(client, manager, proposalFilters), { consistentSnapshot: true });
  assert.deepEqual(coverage.filters, { proposalCoverage: '1' });
  assert.deepEqual(coverage.proposalSummary, {
    total: 2, byStage: { NO_PROPOSAL: 1, PENDING: 1, REJECTED: 0, AWAITING_POSTING: 0, POSTED: 0, REVERSED: 0 },
  });
  assert.deepEqual(coverage.branches.map(row => [row.branchId, row.latestProposal?.id ?? null, row.latestProposal?.stage ?? null]),
    [[branch.branchId, latestProposalId, 'PENDING'], ['horizonte-sp', null, null]]);
  assert.deepEqual(coverage.branches.map(({ latestProposal, ...row }) => row), (await inspect()).branches);
  const clearCoverage = await transaction(db, client => exportCompanyPeriodClosing(client, manager,
    { ...proposalFilters, branchStatus: 'CLEAR' }), { consistentSnapshot: true });
  assert.deepEqual(clearCoverage.proposalSummary, coverage.proposalSummary);
  assert.deepEqual(clearCoverage.branches.map(row => row.branchId), ['horizonte-sp']);
});
