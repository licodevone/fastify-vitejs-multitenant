import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { listPeriodBalances, lockBranchLedger, postJournalDelta } from './index.mjs';
import { auditResultClosingPosting, compareResultClosingProposal, createResultClosingProposal, exportResultClosingProposals, listResultClosingProposals, postResultClosingProposal, reviewResultClosingProposal,
  reverseResultClosingPosting, reviewResultClosingLaterMovements } from './result-closing-proposals.mjs';
import { exportCompanyResultClosingReadiness, inspectCompanyResultClosing } from './result-closing-readiness.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const controller = { id: 'controller', companyId: 'demo', branchId: 'sp', role: 'controller' };
const manager = { ...controller, id: 'manager', role: 'accounting_manager' };

test('congela proposta de resultado por filial e exige período aberto e revisão independente', { skip: !testUrl }, async t => {
  const schema = `erp_close_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query("INSERT INTO erp_company VALUES ('demo','Demo'), ('other','Outra empresa')");
  await db.query("INSERT INTO erp_branch VALUES ('demo','sp','São Paulo','BR-SP'), ('demo','mg','Minas Gerais','BR-MG'), ('other','sp','Outra São Paulo','BR-SP')");
  for (const file of ['./004-accounting.sql', './009-chart-of-accounts.sql', './135-result-closing-proposals.sql',
    './136-result-closing-postings.sql', './137-result-closing-reversals.sql', './139-result-closing-reapplications.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable)
    VALUES ('demo','RESULT','Resultado acumulado','EQUITY',true)`);
  const period = '2026-12';
  const date = `${period}-01`;
  const input = { period, equityAccount: 'RESULT', reason: 'Preparação interna conferida' };
  const create = (actor = controller) => transaction(db, client => createResultClosingProposal(client, actor, input));
  const review = (id, decision = 'approve', actor = manager) => transaction(db,
    client => reviewResultClosingProposal(client, actor, id, { decision, reason: 'Revisão do encerramento' }));
  const post = (id, amountMinor, actor = controller, occurredAt = '2026-12-20T12:00:00.000Z', credit = 'SALES', currency = 'BRL') =>
    transaction(db, client => postJournalDelta(client, actor, {
    module: 'sales', documentId: randomUUID(), entries: [{ id, currency, kind: 'invoice', reference: 'FAT-001',
      occurredAt,
      lines: [{ account: 'BANK', debitMinor: amountMinor, creditMinor: 0 },
        { account: credit, debitMinor: 0, creditMinor: amountMinor }] }],
  }));
  const readiness = (options = {}, actor = manager) => transaction(db,
    client => inspectCompanyResultClosing(client, actor, { period, ...options }), { consistentSnapshot: !options.lockBranches });
  const exportReadiness = (options = {}, actor = manager) => transaction(db,
    client => exportCompanyResultClosingReadiness(client, actor, { period, ...options }), { consistentSnapshot: true });
  const emptyReadiness = { period, ready: true, branches: [] };
  await assert.rejects(readiness({}, controller), { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(readiness({ period: '0000-12' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(exportReadiness({}, controller), { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(exportReadiness({ period: '0000-12' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(create(manager), { code: 'RESULT_CLOSING_ACCESS_DENIED' });
  await assert.rejects(create(), { code: 'RESULT_CLOSING_PERIOD_NOT_OPEN' });
  await post('J-1', Number.MAX_SAFE_INTEGER);
  await post('J-2', 9);
  assert.deepEqual(await readiness(), emptyReadiness);
  const race = await Promise.allSettled([create(), create()]);
  const first = race.find(item => item.status === 'fulfilled').value;
  assert.equal(race.find(item => item.status === 'rejected').reason.code, 'RESULT_CLOSING_PROPOSAL_CONFLICT');
  assert.equal(first.snapshot.currencies[0].resultMinor, '9007199254741000');
  assert.equal(first.snapshot.currencies[0].counterpart.creditMinor, '9007199254741000');
  assert.deepEqual((await listResultClosingProposals(db, { ...controller, branchId: 'mg' }, { period })).proposals, []);
  const compare = (id, actor = controller) => transaction(db, client => compareResultClosingProposal(client, actor, id),
    { consistentSnapshot: true });
  assert.deepEqual(await compare(first.id), { schemaVersion: 1, proposalId: first.id, period, equityAccount: 'RESULT',
    status: 'CURRENT', differences: [] });
  await assert.rejects(compare(first.id, { ...controller, branchId: 'mg' }), { code: 'RESULT_CLOSING_PROPOSAL_NOT_FOUND' });
  await assert.rejects(compare(first.id, { ...controller, role: 'warehouse' }), { code: 'RESULT_CLOSING_ACCESS_DENIED' });
  await assert.rejects(review(first.id, 'approve', { ...manager, branchId: 'mg' }), { code: 'RESULT_CLOSING_PROPOSAL_NOT_FOUND' });
  await assert.rejects(review(first.id, 'approve', { ...manager, id: controller.id }), { code: 'RESULT_CLOSING_PROPOSAL_SEGREGATION' });
  await assert.rejects(db.query(`UPDATE erp_result_closing_proposal SET reason = 'Mutação' WHERE id = $1`, [first.id]), { code: '55000' });
  await post('J-3', 25);
  const comparison = await compare(first.id, manager);
  assert.equal(comparison.status, 'CHANGED');
  assert.deepEqual(comparison.differences.map(({ proposed, current }) =>
    [proposed.kind, proposed.debitMinor, proposed.creditMinor, current.debitMinor, current.creditMinor]), [
    ['COUNTERPART', '0', '9007199254741000', '0', '9007199254741025'],
    ['RESULT', '9007199254741000', '0', '9007199254741025', '0'],
  ]);
  await assert.rejects(review(first.id), { code: 'RESULT_CLOSING_PROPOSAL_STALE' });
  await db.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'demo' AND period = $1", [date]);
  await assert.rejects(review(first.id), { code: 'RESULT_CLOSING_PERIOD_NOT_OPEN' });
  assert.equal((await review(first.id, 'reject')).status, 'REJECTED');
  assert.equal((await compare(first.id)).status, 'REJECTED');
  await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'demo' AND period = $1", [date]);
  const current = await create();
  await db.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'demo' AND code = 'RESULT'");
  assert.equal((await compare(current.id)).status, 'COUNTERPART_UNAVAILABLE');
  await assert.rejects(review(current.id), { code: 'RESULT_CLOSING_PROPOSAL_STALE' });
  await db.query("UPDATE erp_chart_account SET active = true WHERE company_id = 'demo' AND code = 'RESULT'");
  const decisions = await Promise.allSettled([review(current.id), review(current.id)]);
  const approved = decisions.find(item => item.status === 'fulfilled').value;
  assert.equal(decisions.find(item => item.status === 'rejected').reason.code, 'RESULT_CLOSING_PROPOSAL_REVIEWED');
  assert.equal(approved.status, 'APPROVED');
  assert.deepEqual(approved.snapshot, current.snapshot);
  assert.equal(approved.reviewedBy, manager.id);
  await assert.rejects(db.query('DELETE FROM erp_result_closing_proposal WHERE id = $1', [approved.id]), { code: '55000' });
  assert.equal((await db.query('SELECT count(*)::text AS count FROM erp_ledger_entry')).rows[0].count, '3');

  const effect = (proposal, actor = manager) => transaction(db,
    client => postResultClosingProposal(client, actor, proposal.id, { reason: 'Efetivação conferida' }));
  const secondApproved = await review((await create()).id);
  await assert.rejects(effect(approved, controller), { code: 'RESULT_CLOSING_ACCESS_DENIED' });
  await assert.rejects(effect(approved, { ...manager, id: controller.id }), { code: 'RESULT_CLOSING_PROPOSAL_SEGREGATION' });
  await assert.rejects(effect(approved, { ...manager, branchId: 'mg' }), { code: 'RESULT_CLOSING_PROPOSAL_NOT_FOUND' });
  await db.query("UPDATE erp_chart_account SET active = false WHERE company_id = 'demo' AND code = 'RESULT'");
  await assert.rejects(effect(approved), { code: 'RESULT_CLOSING_PROPOSAL_STALE' });
  await db.query("UPDATE erp_chart_account SET active = true WHERE company_id = 'demo' AND code = 'RESULT'");
  await db.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'demo' AND period = $1", [date]);
  await assert.rejects(effect(approved), { code: 'RESULT_CLOSING_PERIOD_NOT_OPEN' });
  await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'demo' AND period = $1", [date]);
  const effects = await Promise.allSettled([effect(approved), effect(secondApproved)]);
  assert.equal(effects.filter(item => item.status === 'fulfilled').length, 1, effects.map(item => item.reason?.stack).join('\n'));
  const posting = effects.find(item => item.status === 'fulfilled').value;
  assert.equal(posting.supersedesPostingId, null);
  assert.equal(effects.find(item => item.status === 'rejected').reason.code, 'RESULT_CLOSING_ALREADY_POSTED');
  assert.equal(posting.accountingDate, '2026-12-31');
  assert.equal(posting.postedBy, manager.id);
  const { rows: [entry] } = await db.query("SELECT document_id, period::text, currency FROM erp_ledger_entry WHERE module = 'result_closing'");
  assert.deepEqual(entry, { document_id: posting.id, period: date, currency: 'BRL' });
  const { balances } = await listPeriodBalances(db, controller, { period });
  const result = approved.snapshot.currencies[0].resultMinor;
  assert.equal(balances.find(row => row.account === 'SALES').closingMinor, '0');
  assert.equal(balances.find(row => row.account === 'RESULT').closingMinor, `-${result}`);
  assert.equal((await db.query("SELECT status FROM erp_accounting_period WHERE company_id = 'demo' AND period = $1", [date])).rows[0].status, 'OPEN');
  const { proposals } = await listResultClosingProposals(db, manager, { period });
  const postedProposal = proposals.find(row => row.posting);
  assert.equal((await compare(postedProposal.id)).status, 'POSTED');
  assert.equal(postedProposal?.posting.id, posting.id);
  assert.equal(postedProposal.posting.reversal, null);
  const audit = (id = postedProposal.id, actor = controller) => transaction(db,
    client => auditResultClosingPosting(client, actor, id), { consistentSnapshot: true });
  await assert.rejects(audit(first.id), { code: 'RESULT_CLOSING_NOT_POSTED' });
  await assert.rejects(audit(postedProposal.id, { ...controller, branchId: 'mg' }), { code: 'RESULT_CLOSING_PROPOSAL_NOT_FOUND' });
  await assert.rejects(audit(postedProposal.id, { ...controller, role: 'warehouse' }), { code: 'RESULT_CLOSING_ACCESS_DENIED' });
  const checkedPosting = await audit();
  assert.equal(checkedPosting.status, 'CONSISTENT');
  assert.deepEqual(checkedPosting.summary, { matched: 1, missing: 0, extra: 0, mismatched: 0 });
  assert.equal(checkedPosting.entries[0].actual.lines.length, 4);
  const forceRollback = new Error('rollback synthetic journal difference');
  await assert.rejects(transaction(db, async client => {
    await client.query('ALTER TABLE erp_ledger_entry DISABLE TRIGGER erp_ledger_entry_append_only');
    await client.query("UPDATE erp_ledger_entry SET source_entry_id = 'EXTRA' WHERE document_id = $1", [posting.id]);
    const changed = await auditResultClosingPosting(client, controller, postedProposal.id);
    assert.equal(changed.status, 'DIVERGENT');
    assert.deepEqual(changed.summary, { matched: 0, missing: 1, extra: 1, mismatched: 0 });
    await client.query('UPDATE erp_ledger_entry SET source_entry_id = $2, source_reference = $3 WHERE document_id = $1',
      [posting.id, checkedPosting.entries[0].expected.id, 'OUTRA-REFERENCIA']);
    const mismatch = await auditResultClosingPosting(client, controller, postedProposal.id);
    assert.deepEqual(mismatch.summary, { matched: 0, missing: 0, extra: 0, mismatched: 1 });
    assert.deepEqual(mismatch.entries[0].changedFields, ['sourceReference']);
    throw forceRollback;
  }), error => error === forceRollback);
  assert.deepEqual((await listResultClosingProposals(db, manager, { period, postingStatus: 'POSTED' })).proposals, [postedProposal]);
  assert.deepEqual((await listResultClosingProposals(db, manager, { period, postingStatus: 'REVERSED' })).proposals, []);
  const readLater = (id = postedProposal.id, actor = controller, options) => transaction(db,
    client => reviewResultClosingLaterMovements(client, actor, id, options), { consistentSnapshot: true });
  await assert.rejects(readLater(postedProposal.id, { ...controller, branchId: 'mg' }), { code: 'RESULT_CLOSING_PROPOSAL_NOT_FOUND' });
  await assert.rejects(readLater(first.id), { code: 'RESULT_CLOSING_NOT_POSTED' });
  await assert.rejects(readLater(postedProposal.id, { ...controller, role: 'warehouse' }), { code: 'RESULT_CLOSING_ACCESS_DENIED' });
  const beforeReversal = await readLater();
  assert.equal(beforeReversal.status, 'POSTED');
  assert.equal(beforeReversal.summary.entryCount, '0');
  assert.equal(beforeReversal.resultBalances.find(row => row.account === 'SALES').closingMinor, '0');
  const readyBranch = { branchId: 'sp', branchName: 'São Paulo', status: 'READY', postingId: posting.id, residualAccounts: [] };
  assert.deepEqual(await readiness({}, { ...manager, branchId: 'mg' }), { period, ready: true, branches: [readyBranch] });
  assert.deepEqual(await readiness({}, { ...manager, companyId: 'other' }), emptyReadiness);
  assert.deepEqual(await exportReadiness({}, { ...manager, companyId: 'other' }), { schemaVersion: 1, ...emptyReadiness });
  await assert.rejects(db.query('DELETE FROM erp_result_closing_posting WHERE id = $1', [posting.id]), /history is append-only/);

  const reverse = (actor = manager) => transaction(db, client => reverseResultClosingPosting(client, actor,
    postedProposal.id, { reason: 'Revisar lançamentos de resultado' }));
  await assert.rejects(reverse(controller), { code: 'RESULT_CLOSING_ACCESS_DENIED' });
  await assert.rejects(reverse({ ...manager, id: controller.id }), { code: 'RESULT_CLOSING_PROPOSAL_SEGREGATION' });
  await assert.rejects(reverse({ ...manager, branchId: 'mg' }), { code: 'RESULT_CLOSING_PROPOSAL_NOT_FOUND' });
  await db.query("UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'demo' AND period = $1", [date]);
  await assert.rejects(reverse(), { code: 'RESULT_CLOSING_PERIOD_NOT_OPEN' });
  await db.query("UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'demo' AND period = $1", [date]);
  const reversals = await Promise.allSettled([reverse(), reverse()]);
  const successes = reversals.filter(item => item.status === 'fulfilled');
  assert.equal(successes.length, 1, reversals.map(item => item.reason?.stack).join('\n'));
  const reversal = successes[0].value;
  assert.equal(reversals.find(item => item.status === 'rejected').reason.code, 'RESULT_CLOSING_ALREADY_REVERSED');
  assert.equal(reversal.accountingDate, posting.accountingDate);
  assert.equal(reversal.reversedBy, manager.id);
  const checkedReversal = await audit();
  assert.equal(checkedReversal.reversalId, reversal.id);
  assert.deepEqual(checkedReversal.summary, { matched: 2, missing: 0, extra: 0, mismatched: 0 });
  assert.equal(checkedReversal.entries[1].actual.reversalOf, checkedReversal.entries[0].expected.id);
  const { rows: [originalLine, inverseLine] } = await db.query(`SELECT source_entry_id, reversal_of, debit_minor::text, credit_minor::text
    FROM erp_ledger_entry entry JOIN erp_ledger_line line ON line.entry_id = entry.id
    WHERE document_id = $1 AND line_number = 1 ORDER BY reversal_of NULLS FIRST`, [posting.id]);
  assert.equal(inverseLine.reversal_of, originalLine.source_entry_id);
  assert.equal(inverseLine.credit_minor, originalLine.debit_minor);
  assert.equal(inverseLine.debit_minor, originalLine.credit_minor);
  const restored = await listPeriodBalances(db, controller, { period });
  assert.equal(restored.balances.find(row => row.account === 'SALES').closingMinor, `-${result}`);
  assert.equal(restored.balances.find(row => row.account === 'RESULT').closingMinor, '0');
  const blockedReadiness = { period, ready: false, branches: [{ ...readyBranch, status: 'POSTING_REQUIRED',
    postingId: null, residualAccounts: [{ currency: 'BRL', account: 'SALES', type: 'REVENUE', closingMinor: `-${result}` }] }] };
  assert.deepEqual(await readiness(), blockedReadiness);
  assert.deepEqual(await exportReadiness({}, { ...manager, branchId: 'mg' }), { schemaVersion: 1, ...blockedReadiness });
  const listed = await listResultClosingProposals(db, manager, { period });
  assert.equal(listed.proposals.find(row => row.id === postedProposal.id).posting.reversal.id, reversal.id);
  const dossier = await exportResultClosingProposals(db, controller, { period });
  assert.deepEqual(dossier, { schemaVersion: 1, filters: { period }, ...listed });
  const approvedFilters = { period, status: 'APPROVED' };
  const approvedRegistry = await listResultClosingProposals(db, manager, approvedFilters);
  assert.deepEqual(approvedRegistry.proposals, listed.proposals.filter(row => row.status === 'APPROVED'));
  assert.equal(approvedRegistry.proposals.find(row => row.id === postedProposal.id).posting.reversal.id, reversal.id);
  assert.deepEqual(await exportResultClosingProposals(db, controller, approvedFilters),
    { schemaVersion: 1, filters: approvedFilters, ...approvedRegistry });
  const reversedFilters = { ...approvedFilters, postingStatus: 'REVERSED' };
  assert.deepEqual(await listResultClosingProposals(db, manager, reversedFilters),
    { proposals: [listed.proposals.find(row => row.id === postedProposal.id)], truncated: false });
  assert.deepEqual(await exportResultClosingProposals(db, controller, reversedFilters),
    { schemaVersion: 1, filters: reversedFilters, proposals: [listed.proposals.find(row => row.id === postedProposal.id)], truncated: false });
  const firstRegistryPage = await listResultClosingProposals(db, manager, { period, limit: '1' });
  assert.deepEqual(firstRegistryPage.proposals, listed.proposals.slice(0, 1));
  assert.equal(firstRegistryPage.total, String(listed.proposals.length));
  const pagedFilters = { period, limit: '1', cursor: firstRegistryPage.nextCursor };
  const secondRegistryPage = await listResultClosingProposals(db, manager, pagedFilters);
  assert.deepEqual(secondRegistryPage.proposals, listed.proposals.slice(1, 2));
  assert.equal(secondRegistryPage.total, firstRegistryPage.total);
  assert.deepEqual(await exportResultClosingProposals(db, manager, pagedFilters), {
    schemaVersion: 1, filters: { ...pagedFilters, limit: 1 }, ...secondRegistryPage,
  });
  await assert.rejects(listResultClosingProposals(db, { ...manager, branchId: 'mg' }, pagedFilters),
    { code: 'INVALID_RESULT_CLOSING_PROPOSAL_CURSOR' });
  const reviewDay = new Date(approvedRegistry.proposals[0].reviewedAt).toISOString().slice(0, 10);
  const reviewedFilters = { ...approvedFilters, reviewedFrom: reviewDay, reviewedTo: reviewDay };
  assert.deepEqual((await listResultClosingProposals(db, manager, reviewedFilters)).proposals,
    approvedRegistry.proposals.filter(row => new Date(row.reviewedAt).toISOString().startsWith(reviewDay)));
  assert.deepEqual((await listResultClosingProposals(db, manager, { period, status: 'PENDING', reviewedFrom: reviewDay })).proposals, []);
  const unpostedApproved = await listResultClosingProposals(db, manager, { ...approvedFilters, postingStatus: 'UNPOSTED' });
  assert.deepEqual(unpostedApproved.proposals, approvedRegistry.proposals.filter(row => !row.posting));
  assert.deepEqual(await listResultClosingProposals(db, { ...manager, branchId: 'mg' }, reversedFilters),
    { proposals: [], truncated: false });
  await assert.rejects(listResultClosingProposals(db, manager, { period, postingStatus: 'UNKNOWN' }),
    { code: 'INVALID_RESULT_CLOSING_POSTING_STATUS' });
  const rejectedRegistry = await listResultClosingProposals(db, manager, { period, status: 'REJECTED' });
  assert.ok(rejectedRegistry.proposals.some(row => row.id === first.id));
  assert.ok(rejectedRegistry.proposals.every(row => row.status === 'REJECTED'));
  assert.deepEqual((await listResultClosingProposals(db, manager, { ...approvedFilters, period: '2027-01' })).proposals, []);
  assert.deepEqual((await exportResultClosingProposals(db, { ...controller, branchId: 'mg' }, approvedFilters)).proposals, []);
  await assert.rejects(exportResultClosingProposals(db, controller, { period, status: 'INVALID' }),
    { code: 'INVALID_RESULT_CLOSING_PROPOSAL_STATUS' });
  const saved = dossier.proposals.find(row => row.id === first.id);
  assert.equal(saved.snapshot.currencies[0].resultMinor, '9007199254741000');
  assert.equal(saved.reviewedBy, manager.id);
  assert.equal(dossier.proposals.find(row => row.id === postedProposal.id).posting.reversal.reversedBy, manager.id);
  assert.deepEqual(await exportResultClosingProposals(db, { ...controller, branchId: 'mg' }), {
    schemaVersion: 1, filters: { period: null }, proposals: [], truncated: false,
  });
  assert.deepEqual((await exportResultClosingProposals(db, controller, { period: '2027-01' })).proposals, []);
  await assert.rejects(exportResultClosingProposals(db, { ...controller, role: 'warehouse' }, { period }),
    { code: 'RESULT_CLOSING_ACCESS_DENIED' });
  await assert.rejects(exportResultClosingProposals(db, controller, { period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(db.query('DELETE FROM erp_result_closing_reversal WHERE id = $1', [reversal.id]), /history is append-only/);

  await post('OTHER-BRANCH', 4, { ...controller, branchId: 'mg' });
  await post('OTHER-PERIOD', 5, controller, '2027-01-01T12:00:00.000Z');
  await post('LATE-RESULT', 3, controller, '2026-12-01T12:00:00.000Z');
  await post('LATE-UNCLASSIFIED', 2, controller, '2026-12-02T12:00:00.000Z', 'LEGACY');
  const afterReversal = await readLater();
  assert.equal(afterReversal.status, 'REVERSED');
  assert.equal(afterReversal.ledgerBoundaryId, beforeReversal.ledgerBoundaryId);
  assert.deepEqual(afterReversal.summary, { entryCount: '2', resultEntryCount: '1', unclassifiedEntryCount: '1' });
  assert.deepEqual(afterReversal.entries.map(row => [row.resultLineCount, row.unclassifiedLineCount]), [['0', '1'], ['1', '0']]);
  assert.ok(afterReversal.entries.every(row => BigInt(row.id) > BigInt(afterReversal.ledgerBoundaryId)));
  assert.equal(afterReversal.resultBalances.find(row => row.account === 'SALES').closingMinor, String(-BigInt(result) - 3n));
  assert.equal(afterReversal.truncated, false);
  const latestPage = await readLater(postedProposal.id, controller, { limit: '1' });
  assert.deepEqual(latestPage.entries, afterReversal.entries.slice(0, 1));
  assert.equal(latestPage.nextCursor, latestPage.entries[0].id);
  assert.equal(latestPage.truncated, true);
  const olderPage = await readLater(postedProposal.id, controller, { limit: '1', cursor: latestPage.nextCursor });
  assert.deepEqual(olderPage, { ...afterReversal, entries: afterReversal.entries.slice(1) });
  await assert.rejects(readLater(postedProposal.id, controller, { cursor: '9223372036854775808' }),
    { code: 'INVALID_RESULT_CLOSING_MOVEMENT_CURSOR' });
  await assert.rejects(readLater(postedProposal.id, controller, { limit: 101 }),
    { code: 'INVALID_RESULT_CLOSING_MOVEMENT_LIMIT' });
  const resultMovements = await readLater(postedProposal.id, controller, { impact: 'RESULT' });
  assert.deepEqual(resultMovements.summary, { entryCount: '1', resultEntryCount: '1', unclassifiedEntryCount: '0' });
  assert.deepEqual(resultMovements.entries, [afterReversal.entries[1]]);
  assert.deepEqual(resultMovements.resultBalances, afterReversal.resultBalances);
  const unclassifiedMovements = await readLater(postedProposal.id, controller, { impact: 'UNCLASSIFIED' });
  assert.deepEqual(unclassifiedMovements.entries, [afterReversal.entries[0]]);
  assert.deepEqual((await readLater(postedProposal.id, controller, { impact: 'OTHER' })).entries, []);
  await assert.rejects(readLater(postedProposal.id, controller, { impact: 'UNKNOWN' }), { code: 'INVALID_RESULT_CLOSING_MOVEMENT_IMPACT' });

  await assert.rejects(effect(postedProposal), { code: 'RESULT_CLOSING_ALREADY_POSTED' });
  const unused = [approved, secondApproved].find(proposal => proposal.id !== postedProposal.id);
  await assert.rejects(effect(unused), { code: 'RESULT_CLOSING_REAPPLICATION_REQUIRES_NEW_PROPOSAL' });
  await db.query(`INSERT INTO erp_chart_account (company_id, code, name, type, postable)
    VALUES ('demo','LEGACY','Conta recuperada do cadastro','ASSET',true)`);
  const replacement = await review((await create()).id);
  const alternative = await review((await create()).id);
  const replacements = await Promise.allSettled([effect(replacement), effect(alternative)]);
  const renewedPosting = replacements.find(item => item.status === 'fulfilled').value;
  assert.equal(replacements.find(item => item.status === 'rejected').reason.code, 'RESULT_CLOSING_ALREADY_POSTED');
  assert.equal(renewedPosting.supersedesPostingId, posting.id);
  assert.notEqual(renewedPosting.id, posting.id);
  const reapplied = await listResultClosingProposals(db, manager, { period });
  const renewedProposal = reapplied.proposals.find(row => row.posting?.id === renewedPosting.id);
  assert.notEqual(renewedProposal.id, postedProposal.id);
  assert.equal(renewedProposal.posting.supersedesPostingId, posting.id);
  assert.equal(renewedProposal.posting.reversal, null);
  assert.equal(reapplied.proposals.find(row => row.id === postedProposal.id).posting.reversal.id, reversal.id);
  assert.equal((await listPeriodBalances(db, controller, { period })).balances.find(row => row.account === 'SALES').closingMinor, '0');
  assert.equal((await readLater(renewedProposal.id)).summary.entryCount, '0');
  assert.equal((await readLater()).summary.entryCount, '3');
  const newReadyBranch = { ...readyBranch, postingId: renewedPosting.id };
  assert.deepEqual(await readiness({ lockBranches: true }), { period, ready: true, branches: [newReadyBranch] });
  assert.deepEqual(await readiness({ period: '2027-01' }), { ...emptyReadiness, period: '2027-01' });

  await transaction(db, async closer => {
    await inspectCompanyResultClosing(closer, manager, { period, lockBranches: true });
    const lockInAnotherTransaction = actor => transaction(db, async writer => {
      await writer.query("SET LOCAL lock_timeout = '100ms'");
      await lockBranchLedger(writer, actor);
    });
    await assert.rejects(lockInAnotherTransaction({ ...controller, branchId: 'mg' }), { code: '55P03' });
    await assert.rejects(lockInAnotherTransaction(controller), { code: '55P03' });
    await lockInAnotherTransaction({ ...controller, companyId: 'other' });
  });

  await post('BACKDATED-RESULT', 11, controller, '2026-11-12T12:00:00.000Z');
  await post('RESULT-USD', 7, controller, '2026-12-26T12:00:00.000Z', 'SALES', 'USD');
  assert.deepEqual(await readiness(), { period, ready: false, branches: [{ ...newReadyBranch, status: 'RESIDUAL_BALANCES',
    residualAccounts: [
      { currency: 'BRL', account: 'SALES', type: 'REVENUE', closingMinor: '-11' },
      { currency: 'USD', account: 'SALES', type: 'REVENUE', closingMinor: '-7' },
    ] }] });

  // The chain cannot fork even if a caller bypasses the application-level branch lock.
  await assert.rejects(db.query(`INSERT INTO erp_result_closing_posting
      (company_id, branch_id, period, proposal_id, id, accounting_date, posted_by, reason, journal, supersedes_posting_id)
    SELECT company_id, branch_id, period, $2, $3, accounting_date, posted_by, reason, journal, id
    FROM erp_result_closing_posting WHERE id = $1`, [posting.id, unused.id, randomUUID()]), { code: '23505' });

  await t.test('reconstitui parecer, efetivação e estorno no fim do dia UTC', async () => {
    const [proposalId, postingId, reversalId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.query("INSERT INTO erp_accounting_period (company_id, period) VALUES ('demo', '2000-01-01')");
    await db.query(`INSERT INTO erp_result_closing_proposal
      (id, company_id, branch_id, period, equity_account, snapshot, created_by, reason, created_at)
      VALUES ($1, 'demo', 'sp', '2000-01-01', 'RESULT', '{}', 'controller', 'Registro', '2000-01-01T23:59:59.999999Z')`, [proposalId]);
    await db.query(`UPDATE erp_result_closing_proposal SET status = 'APPROVED', reviewed_by = 'manager',
      review_reason = 'Parecer', reviewed_at = '2000-01-02T00:00:00Z' WHERE id = $1`, [proposalId]);
    await db.query(`INSERT INTO erp_result_closing_posting
      (id, company_id, branch_id, period, proposal_id, accounting_date, journal, posted_by, posted_at, reason)
      VALUES ($1, 'demo', 'sp', '2000-01-01', $2, '2000-01-31', '[{}]', 'manager', '2000-01-03T00:00:00Z', 'Efetivação')`,
    [postingId, proposalId]);
    await db.query(`INSERT INTO erp_result_closing_reversal (id, posting_id, journal, reversed_by, reversed_at, reason)
      VALUES ($1, $2, '[{}]', 'manager', '2000-01-04T00:00:00Z', 'Estorno')`, [reversalId, postingId]);
    const key = { period: '2000-01', limit: '1' };
    const pendingSelection = { ...key, asOf: '2000-01-01', status: 'PENDING' };
    const pendingReport = await listResultClosingProposals(db, manager, pendingSelection);
    const [pending] = pendingReport.proposals;
    assert.deepEqual([pending.id, pending.status, pending.reviewedAt, pending.reviewReason, pending.posting],
      [proposalId, 'PENDING', null, null, null]);
    assert.deepEqual(await exportResultClosingProposals(db, manager, pendingSelection),
      { schemaVersion: 1, filters: { ...pendingSelection, limit: 1 }, ...pendingReport });
    assert.equal((await listResultClosingProposals(db, manager, { ...pendingSelection, reviewedFrom: '2000-01-02' })).total, '0');
    const approved = await listResultClosingProposals(db, manager, { ...key, asOf: '2000-01-02', postingStatus: 'UNPOSTED' });
    assert.equal(approved.proposals[0].reviewReason, 'Parecer');
    const posted = await listResultClosingProposals(db, manager, { ...key, asOf: '2000-01-03', postingStatus: 'POSTED' });
    assert.equal(posted.proposals[0].posting.id, postingId);
    assert.equal(posted.proposals[0].posting.reversal, null);
    const reversed = await listResultClosingProposals(db, manager, { ...key, asOf: '2000-01-04', postingStatus: 'REVERSED' });
    assert.equal(reversed.proposals[0].posting.reversal.id, reversalId);
    await assert.rejects(listResultClosingProposals(db, manager, { ...key, asOf: '1999-12-31', cursor: proposalId }),
      { code: 'INVALID_RESULT_CLOSING_PROPOSAL_CURSOR' });
  });
});
