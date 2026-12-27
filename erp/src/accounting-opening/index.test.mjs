import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { changePeriod, listLedger } from '../accounting/index.mjs';
import { reconcileLedger } from '../accounting/reconcile.mjs';
import { createAccountingCorrection, reviewAccountingCorrection } from '../accounting/corrections.mjs';
import { migrate, transaction } from '../platform/store.mjs';
import { actOnOpeningBalance, createOpeningBalance, exportOpeningBalanceDossier, exportOpeningBalances, listOpeningBalancePage,
  listOpeningBalances, readOpeningBalanceCoverage, reconcileOpeningBalance } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const controller = { id: 'operator', role: 'controller', companyId: 'horizonte', branchId: 'horizonte-sp' };
const manager = { ...controller, id: 'reviewer', role: 'accounting_manager' };
const draft = { reference: 'APER-1', period: '2026-05', currency: 'BRL', lines: [
  { account: 'BANK', debitMinor: 9007199254740991, creditMinor: 0 },
  { account: 'INVENTORY', debitMinor: 2, creditMinor: 0 },
  { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: 9007199254740990 },
  { account: 'RECEIPT_CLEARING', debitMinor: 0, creditMinor: 3 },
] };

test('saldo de abertura rejeita perfis, duplicidade de conta e desequilíbrio antes do banco', async () => {
  await assert.rejects(createOpeningBalance(null, manager, draft), { code: 'ACCOUNTING_OPENING_ACCESS_DENIED' });
  await assert.rejects(createOpeningBalance(null, controller, { ...draft, lines: draft.lines.slice(0, 2) }),
    { code: 'UNBALANCED_ACCOUNTING_OPENING' });
  await assert.rejects(createOpeningBalance(null, controller, { ...draft, lines: [...draft.lines, draft.lines[0]] }),
    { code: 'INVALID_ACCOUNTING_OPENING_LINE' });
});

test('abertura grava partidas exatas, revisa o lote em separado e reconcilia sob concorrência', { skip: !testUrl }, async t => {
  const schema = `erp_opening_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const pool = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);

  const create = (input, actor = controller) => transaction(pool, client => createOpeningBalance(client, actor, input));
  const act = (batch, action, actor = manager) => transaction(pool,
    client => actOnOpeningBalance(client, actor, batch.id, action, { reason: 'Conferência de migração' }));
  const ledger = (period = draft.period) => listLedger(pool, controller, { period });
  const first = await create(draft);
  const second = await create({ ...draft, reference: 'APER-2' });
  const draftDossier = await exportOpeningBalanceDossier(pool, controller, first.id);
  assert.deepEqual(draftDossier, { schemaVersion: 1, batch: { ...first, effectiveAt: null },
    totals: { debitMinor: '9007199254740993', creditMinor: '9007199254740993' }, ledgerEntry: null });
  assert.deepEqual(await reconcileOpeningBalance(pool, manager, first.id), {
    ...draftDossier, reversal: null, status: 'NOT_APPLIED', metadataDifferences: [], lines: [],
  });
  assert.deepEqual((await ledger()).entries, []);
  assert.deepEqual(await listOpeningBalances(pool, { ...manager, branchId: 'horizonte-mg' }), []);
  await assert.rejects(act(first, 'apply', { ...manager, branchId: 'horizonte-mg' }), { code: 'ACCOUNTING_OPENING_NOT_FOUND' });
  await assert.rejects(act(first, 'apply', { ...manager, id: controller.id }), { code: 'ACCOUNTING_OPENING_SEGREGATION' });
  await assert.rejects(create({ ...draft, reference: 'aper-1' }), { code: 'ACCOUNTING_OPENING_REFERENCE_EXISTS' });
  await assert.rejects(create({ ...draft, reference: 'CONTA-PAI',
    lines: [{ ...draft.lines[0], account: '1' }, ...draft.lines.slice(1)] }), { code: 'UNAVAILABLE_POSTING_ACCOUNT' });

  const change = action => transaction(pool, client => changePeriod(client, manager,
    { period: draft.period, action, reason: 'Teste de acesso à abertura' }));
  await change('close');
  await assert.rejects(act(first, 'apply'), { code: 'ACCOUNTING_PERIOD_CLOSED' });
  assert.deepEqual((await ledger()).entries, []);
  await change('reopen');

  const concurrent = await Promise.allSettled([act(first, 'apply'), act(second, 'apply')]);
  const [accepted] = concurrent.filter(result => result.status === 'fulfilled');
  const [rejected] = concurrent.filter(result => result.status === 'rejected');
  assert.equal(accepted.value.status, 'APPLIED');
  assert.equal(rejected.reason.code, 'ACCOUNTING_OPENING_ALREADY_APPLIED');
  const rejectedDraft = accepted.value.id === first.id ? second : first;
  assert.equal((await act(rejectedDraft, 'reject')).status, 'REJECTED');
  const report = await exportOpeningBalances(pool, manager);
  assert.deepEqual(report, { schemaVersion: 1, batches: await listOpeningBalances(pool, manager) });
  const appliedBatch = report.batches.find(batch => batch.id === accepted.value.id);
  assert.equal(appliedBatch.createdBy, controller.id);
  assert.equal(appliedBatch.decidedBy, manager.id);
  assert.equal(appliedBatch.status, 'APPLIED');
  assert.deepEqual(appliedBatch.lines, draft.lines);
  assert.equal(report.batches.find(batch => batch.id === rejectedDraft.id).status, 'REJECTED');
  assert.deepEqual(await exportOpeningBalances(pool, { ...manager, branchId: 'horizonte-mg' }), { schemaVersion: 1, batches: [] });
  await assert.rejects(exportOpeningBalances(pool, { ...manager, role: 'requester' }), { code: 'ACCOUNTING_OPENING_ACCESS_DENIED' });
  const { entries } = await ledger();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].module, 'opening_balance');
  assert.equal(entries[0].occurredAt, '2026-05-01T03:00:00.000Z');
  assert.equal(entries[0].lines[0].debitMinor, '9007199254740991');
  const appliedDossier = await exportOpeningBalanceDossier(pool, manager, appliedBatch.id.toUpperCase());
  assert.deepEqual(appliedDossier.batch, { ...appliedBatch, effectiveAt: new Date(entries[0].occurredAt) });
  assert.deepEqual(appliedDossier.totals, draftDossier.totals);
  assert.deepEqual(appliedDossier.ledgerEntry, { id: String(entries[0].id), sourceEntryId: appliedBatch.id,
    sourceReference: appliedBatch.reference, period: appliedBatch.period, currency: appliedBatch.currency,
    occurredAt: entries[0].occurredAt });
  const reconciled = await reconcileOpeningBalance(pool, manager, appliedBatch.id);
  assert.equal(reconciled.status, 'MATCHED');
  assert.equal(reconciled.reversal, null);
  assert.deepEqual(reconciled.metadataDifferences, []);
  assert.deepEqual(reconciled.lines.find(line => line.account === 'BANK'), {
    account: 'BANK', status: 'MATCHED', expectedDebitMinor: '9007199254740991', expectedCreditMinor: '0',
    postedDebitMinor: '9007199254740991', postedCreditMinor: '0', postedLineCount: 1, debitDeltaMinor: '0', creditDeltaMinor: '0',
  });
  await assert.rejects(reconcileOpeningBalance(pool, { ...manager, branchId: 'horizonte-mg' }, appliedBatch.id),
    { code: 'ACCOUNTING_OPENING_NOT_FOUND' });
  await assert.rejects(reconcileOpeningBalance(pool, { ...manager, role: 'requester' }, appliedBatch.id),
    { code: 'ACCOUNTING_OPENING_ACCESS_DENIED' });
  assert.equal((await exportOpeningBalanceDossier(pool, manager, rejectedDraft.id)).ledgerEntry, null);
  await assert.rejects(exportOpeningBalanceDossier(pool, { ...manager, branchId: 'horizonte-mg' }, appliedBatch.id), { code: 'ACCOUNTING_OPENING_NOT_FOUND' });
  await assert.rejects(exportOpeningBalanceDossier(pool, { ...manager, role: 'requester' }, appliedBatch.id), { code: 'ACCOUNTING_OPENING_ACCESS_DENIED' });
  const reconciliation = await reconcileLedger(pool, manager, { period: draft.period });
  assert.equal(reconciliation.balanced, true);
  assert.equal(reconciliation.summary.matched, 1);
  await assert.rejects(act(accepted.value, 'apply'), { code: 'ACCOUNTING_OPENING_INVALID_STATE' });
  await assert.rejects(pool.query('UPDATE erp_accounting_opening SET reference = $1 WHERE id = $2',
    ['PERDA-DA-REFERENCIA', accepted.value.id]), /snapshot is immutable/);

  await pool.query(`INSERT INTO erp_accounting_opening (id, company_id, branch_id, reference, period, currency, lines, created_by)
    SELECT id, $1, $2, 'NOVO-' || ordinal, $3, $4, $5, $6
    FROM unnest($7::uuid[]) WITH ORDINALITY AS drafts(id, ordinal)`,
  [controller.companyId, controller.branchId, `${draft.period}-01`, draft.currency, JSON.stringify(draft.lines), controller.id,
    Array.from({ length: 101 }, () => randomUUID())]);
  const latestBatches = await listOpeningBalances(pool, manager);
  assert.equal(latestBatches.length, 100);
  assert.ok(latestBatches.every(batch => batch.status === 'DRAFT'));
  assert.deepEqual(await listOpeningBalances(pool, manager, { status: 'DRAFT' }), latestBatches);
  assert.deepEqual(await listOpeningBalances(pool, manager, { status: 'APPLIED' }), [appliedBatch]);
  const coverageFilters = { periodFrom: draft.period, periodTo: draft.period, currency: 'BRL' };
  const coverage = filters => readOpeningBalanceCoverage(pool, manager, filters);
  assert.deepEqual(await coverage(coverageFilters), { schemaVersion: 1, filters: coverageFilters,
    groups: [{ period: draft.period, currency: 'BRL', total: '103', pending: '101', rejected: '1',
      matched: '1', divergent: '0', missingEntry: '0', reversed: '0' }],
    issues: [], issuesTruncated: false });
  const amountFilters = { ...coverageFilters, amounts: '1' };
  const fullAmount = '9007199254740993';
  const balancedAmounts = { expectedDebitMinor: fullAmount, expectedCreditMinor: fullAmount,
    postedDebitMinor: fullAmount, postedCreditMinor: fullAmount, debitDeltaMinor: '0', creditDeltaMinor: '0' };
  const monetaryCoverage = await coverage(amountFilters);
  assert.deepEqual(monetaryCoverage.filters, amountFilters);
  assert.deepEqual(monetaryCoverage.groups[0].amounts, balancedAmounts);
  await assert.rejects(coverage({ amounts: '0' }), { code: 'INVALID_ACCOUNTING_OPENING_COVERAGE_AMOUNTS' });
  assert.deepEqual((await coverage({ ...coverageFilters, periodFrom: '2026-06', periodTo: undefined })).groups, []);
  assert.deepEqual((await coverage({ ...coverageFilters, currency: 'XTS' })).groups, []);
  assert.deepEqual((await readOpeningBalanceCoverage(pool, { ...manager, branchId: 'horizonte-mg' }, coverageFilters)).groups, []);
  await assert.rejects(readOpeningBalanceCoverage(null, { ...manager, role: 'requester' }), { code: 'ACCOUNTING_OPENING_ACCESS_DENIED' });
  const pageFilters = { status: 'DRAFT', q: 'NOVO-', periodFrom: draft.period, periodTo: draft.period, currency: draft.currency, limit: '2' };
  const firstPage = await listOpeningBalancePage(pool, manager, pageFilters);
  assert.equal(firstPage.total, '101');
  assert.deepEqual(firstPage.batches, latestBatches.slice(0, 2));
  assert.equal(firstPage.nextCursor, firstPage.batches[1].id);
  const secondPage = await listOpeningBalancePage(pool, manager, { ...pageFilters, cursor: firstPage.nextCursor });
  assert.equal(secondPage.total, firstPage.total);
  assert.deepEqual(secondPage.batches, latestBatches.slice(2, 4));
  assert.deepEqual(await exportOpeningBalances(pool, manager, { ...pageFilters, cursor: firstPage.nextCursor }), {
    schemaVersion: 1, filters: { ...pageFilters, limit: 2, cursor: firstPage.nextCursor }, ...secondPage,
  });
  assert.deepEqual(await listOpeningBalancePage(pool, manager, { ...pageFilters, periodFrom: '2100-01', periodTo: '2100-02' }),
    { batches: [], total: '0', nextCursor: null });
  assert.deepEqual(await listOpeningBalancePage(pool, manager, { ...pageFilters, currency: 'XTS' }), { batches: [], total: '0', nextCursor: null });
  const accountFilter = draft.lines[0].account;
  const initialAccountFilters = { ...pageFilters, account: accountFilter.toLowerCase(), origin: 'INITIAL' };
  assert.deepEqual(await listOpeningBalancePage(pool, manager, initialAccountFilters), firstPage);
  assert.deepEqual(await exportOpeningBalances(pool, manager, initialAccountFilters), {
    schemaVersion: 1, filters: { ...initialAccountFilters, account: accountFilter, limit: 2 }, ...firstPage,
  });
  assert.deepEqual(await listOpeningBalancePage(pool, manager, { ...initialAccountFilters, origin: 'CORRECTED' }),
    { batches: [], total: '0', nextCursor: null });
  await assert.rejects(listOpeningBalancePage(null, manager, { origin: 'OTHER' }), { code: 'INVALID_ACCOUNTING_OPENING_ORIGIN' });
  await assert.rejects(listOpeningBalancePage(pool, { ...manager, branchId: 'horizonte-mg' }, { ...pageFilters, cursor: firstPage.nextCursor }),
    { code: 'INVALID_ACCOUNTING_OPENING_CURSOR' });
  await assert.rejects(listOpeningBalancePage(null, manager, { periodFrom: '2026-02', periodTo: '2026-01' }),
    { code: 'INVALID_ACCOUNTING_OPENING_PERIOD_WINDOW' });
  assert.deepEqual((await listOpeningBalances(pool, manager, { q: ' Aper- ' })).map(batch => batch.id).sort(),
    [first.id, second.id].sort());
  const search = { q: ' Aper- ', status: 'APPLIED' };
  assert.deepEqual(await listOpeningBalances(pool, manager, search), [appliedBatch]);
  assert.deepEqual(await exportOpeningBalances(pool, manager, search), {
    schemaVersion: 1, filters: { q: 'Aper-', status: 'APPLIED' }, batches: [appliedBatch],
  });
  assert.deepEqual(await listOpeningBalances(pool, manager, { q: 'APER%' }), []);
  assert.deepEqual(await listOpeningBalances(pool, { ...manager, branchId: 'horizonte-mg' }, search), []);
  await assert.rejects(exportOpeningBalances(pool, manager, { q: 'a'.repeat(121) }), { code: 'INVALID_ACCOUNTING_OPENING_SEARCH' });
  assert.deepEqual(await exportOpeningBalances(pool, manager, { status: 'REJECTED' }), {
    schemaVersion: 1, batches: report.batches.filter(batch => batch.status === 'REJECTED'),
  });
  assert.deepEqual(await exportOpeningBalances(pool, { ...manager, branchId: 'horizonte-mg' }, { status: 'APPLIED' }),
    { schemaVersion: 1, batches: [] });
  await assert.rejects(listOpeningBalances(pool, manager, { status: '' }), { code: 'INVALID_ACCOUNTING_OPENING_STATUS' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE erp_ledger_line DISABLE TRIGGER erp_ledger_line_append_only');
    await client.query('ALTER TABLE erp_ledger_entry DISABLE TRIGGER erp_ledger_entry_append_only');
    await client.query("UPDATE erp_ledger_line SET account = 'UNEXPECTED' WHERE entry_id = $1 AND account = 'BANK'", [entries[0].id]);
    await client.query("UPDATE erp_ledger_entry SET source_reference = 'REMAPPED' WHERE id = $1", [entries[0].id]);
    const mismatched = await reconcileOpeningBalance(client, manager, appliedBatch.id);
    assert.equal(mismatched.status, 'DIVERGENT');
    const divergentCoverage = await readOpeningBalanceCoverage(client, manager, coverageFilters);
    assert.equal(divergentCoverage.groups[0].divergent, '1');
    assert.equal(divergentCoverage.groups[0].matched, '0');
    assert.deepEqual(divergentCoverage.issues, [{ id: appliedBatch.id, reference: appliedBatch.reference,
      period: draft.period, currency: draft.currency, status: 'DIVERGENT' }]);
    assert.deepEqual(mismatched.metadataDifferences, [
      { field: 'sourceReference', expected: appliedBatch.reference, posted: 'REMAPPED' },
    ]);
    assert.deepEqual(mismatched.lines.filter(line => line.status !== 'MATCHED')
      .map(line => [line.account, line.status, line.debitDeltaMinor]), [
      ['BANK', 'MISSING', '-9007199254740991'], ['UNEXPECTED', 'UNEXPECTED', '9007199254740991'],
    ]);
    assert.deepEqual((await readOpeningBalanceCoverage(client, manager, amountFilters)).issues[0].amounts, balancedAmounts);
    await client.query("UPDATE erp_ledger_line SET debit_minor = debit_minor - 1 WHERE entry_id = $1 AND account = 'UNEXPECTED'", [entries[0].id]);
    const monetaryMismatch = await readOpeningBalanceCoverage(client, manager, amountFilters);
    assert.deepEqual(monetaryMismatch.groups[0].amounts, { ...balancedAmounts, postedDebitMinor: '9007199254740992', debitDeltaMinor: '-1' });
    assert.deepEqual(monetaryMismatch.issues[0].amounts, monetaryMismatch.groups[0].amounts);
    await client.query("UPDATE erp_ledger_entry SET source_entry_id = 'WRONG-ID' WHERE id = $1", [entries[0].id]);
    assert.equal((await reconcileOpeningBalance(client, manager, appliedBatch.id)).status, 'MISSING_ENTRY');
    const missingCoverage = await readOpeningBalanceCoverage(client, manager, coverageFilters);
    assert.equal(missingCoverage.groups[0].missingEntry, '1');
    assert.equal(missingCoverage.issues[0].status, 'MISSING_ENTRY');
    const missingAmounts = (await readOpeningBalanceCoverage(client, manager, amountFilters)).issues[0].amounts;
    assert.deepEqual(missingAmounts, { ...balancedAmounts, postedDebitMinor: '0', postedCreditMinor: '0',
      debitDeltaMinor: `-${fullAmount}`, creditDeltaMinor: `-${fullAmount}` });
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }

  const correction = await transaction(pool, client => createAccountingCorrection(client, controller,
    { entryId: String(entries[0].id), period: draft.period, reason: 'Substituição de saldos migrados' }));
  const approved = await transaction(pool, client => reviewAccountingCorrection(client, manager, correction.id,
    { decision: 'approve', reason: 'Estorno conferido' }));
  const reversed = await reconcileOpeningBalance(pool, manager, appliedBatch.id);
  assert.equal(reversed.status, 'MATCHED');
  assert.deepEqual(reversed.reversal, { id: approved.id, ledgerEntryId: String(approved.postedEntryId), period: draft.period });
  assert.equal(reversed.reversalReconciliation.status, 'MATCHED');
  assert.equal(reversed.reversalReconciliation.approvalMatchesOriginal, true);
  const reversalFilters = { ...coverageFilters, reversals: '1' };
  const reversalCoverage = await coverage(reversalFilters);
  assert.deepEqual(reversalCoverage.reversalGroups, [
    { period: draft.period, currency: draft.currency, total: '1', matched: '1', divergent: '0', missingEntry: '0' },
  ]);
  assert.deepEqual(reversalCoverage.reversalIssues, []);
  assert.deepEqual((await readOpeningBalanceCoverage(pool, { ...manager, branchId: 'horizonte-mg' }, reversalFilters)).reversalGroups, []);
  await assert.rejects(coverage({ ...coverageFilters, reversals: '0' }), { code: 'INVALID_ACCOUNTING_OPENING_COVERAGE_REVERSALS' });
  assert.deepEqual(reversed.reversalReconciliation.metadataDifferences, []);
  assert.deepEqual(reversed.reversalReconciliation.lines.map(line => [line.account, line.postedDebitMinor, line.postedCreditMinor, line.status]),
    reconciled.lines.map(line => [line.account, line.postedCreditMinor, line.postedDebitMinor, 'MATCHED']));
  const reversalClient = await pool.connect();
  try {
    await reversalClient.query('BEGIN');
    await reversalClient.query('ALTER TABLE erp_ledger_entry DISABLE TRIGGER erp_ledger_entry_append_only');
    await reversalClient.query('ALTER TABLE erp_ledger_line DISABLE TRIGGER erp_ledger_line_append_only');
    await reversalClient.query("UPDATE erp_ledger_entry SET source_reference = 'REFERENCIA-INCORRETA' WHERE id = $1", [approved.postedEntryId]);
    await reversalClient.query("UPDATE erp_ledger_line SET credit_minor = credit_minor - 1 WHERE entry_id = $1 AND account = 'BANK'",
      [approved.postedEntryId]);
    const mismatchedReversal = await reconcileOpeningBalance(reversalClient, manager, appliedBatch.id);
    assert.equal(mismatchedReversal.status, 'MATCHED');
    assert.equal(mismatchedReversal.reversalReconciliation.status, 'DIVERGENT');
    assert.deepEqual(mismatchedReversal.reversalReconciliation.metadataDifferences,
      [{ field: 'sourceReference', expected: appliedBatch.reference, posted: 'REFERENCIA-INCORRETA' }]);
    assert.equal(mismatchedReversal.reversalReconciliation.lines.find(line => line.account === 'BANK').creditDeltaMinor, '-1');
    const coverageMismatch = await readOpeningBalanceCoverage(reversalClient, manager, reversalFilters);
    assert.deepEqual(coverageMismatch.reversalGroups, [
      { period: draft.period, currency: draft.currency, total: '1', matched: '0', divergent: '1', missingEntry: '0' },
    ]);
    assert.deepEqual(coverageMismatch.reversalIssues.map(({ id, correctionId, status }) => [id, correctionId, status]),
      [[appliedBatch.id, approved.id, 'DIVERGENT']]);
    await reversalClient.query("UPDATE erp_ledger_line SET account = 'UNEXPECTED' WHERE entry_id = $1 AND account = 'BANK'", [entries[0].id]);
    const mismatchedOriginal = await reconcileOpeningBalance(reversalClient, manager, appliedBatch.id);
    assert.equal(mismatchedOriginal.reversalReconciliation.approvalMatchesOriginal, false);
  } finally {
    await reversalClient.query('ROLLBACK');
    reversalClient.release();
  }
  assert.equal((await coverage(coverageFilters)).groups[0].reversed, '1');
});
