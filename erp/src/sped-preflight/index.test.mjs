import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { changePeriod, postJournalDelta } from '../accounting/index.mjs';
import { buildCompanyEcdPreflight, buildEcdPreflight, compareBalanceContinuity, summarizeLedgerMovements } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { id: 'controlador', role: 'controller', companyId: 'a', branchId: 'sp' };
const period = '2026-04';

test('totaliza débitos e créditos por moeda com aritmética inteira', () => {
  assert.deepEqual(summarizeLedgerMovements([
    { currency: 'USD', debitMinor: '1', creditMinor: '2' },
    { currency: 'BRL', debitMinor: '9007199254740991', creditMinor: '0' },
    { currency: 'BRL', debitMinor: '10', creditMinor: '9007199254741001' },
  ]), [
    { currency: 'BRL', debitMinor: '9007199254741001', creditMinor: '9007199254741001', netMinor: '0', balanced: true },
    { currency: 'USD', debitMinor: '1', creditMinor: '2', netMinor: '-1', balanced: false },
  ]);
});

test('bloqueia acesso e mês inválido antes de consultar a base', async () => {
  await assert.rejects(buildEcdPreflight(null, { ...actor, role: 'requester' }, { period }), { code: 'ECD_PREFLIGHT_ACCESS_DENIED' });
  await assert.rejects(buildEcdPreflight(null, actor, { period: '2026-00' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  for (const filters of [{ issue: 'ANY' }, { currency: 'brl' }, { entryId: '9223372036854775808' }, { entryId: '1\n' }]) {
    await assert.rejects(buildEcdPreflight(null, actor, { period, ...filters }), { code: 'INVALID_ECD_INTEGRITY_FILTER' });
  }
  await assert.rejects(buildEcdPreflight(null, actor, { period, limit: '101' }), { code: 'INVALID_ECD_INTEGRITY_LIMIT' });
  await assert.rejects(buildEcdPreflight(null, actor, { period, cursor: '9223372036854775808' }), { code: 'INVALID_ECD_INTEGRITY_CURSOR' });
});

test('compara valores exatos por moeda e conta e limita apenas os detalhes das divergências', () => {
  const accounts = Array.from({ length: 101 }, (_, index) => `CONTA-${String(index).padStart(3, '0')}`);
  const previous = accounts.map(account => ({ account, currency: 'BRL', closingMinor: '9007199254741000' }));
  const current = [{ account: accounts[0], currency: 'BRL', previousMinor: '9007199254740999' },
    { account: accounts[0], currency: 'USD', previousMinor: '10' }];
  const report = compareBalanceContinuity('2025-12', previous, current);
  assert.equal(report.status, 'DIVERGENT');
  assert.equal(report.comparedCount, 102);
  assert.equal(report.differenceCount, 102);
  assert.equal(report.differences.length, 100);
  assert.equal(report.differences[0].differenceMinor, '-1');
  assert.equal(report.truncated, true);
});

test('conferência determinística do razão por filial inclui saldos acumulados e detecta divergências', { skip: !testUrl }, async t => {
  const schema = `erp_ecd_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql']) {
      await client.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a','Empresa A'), ('b','Empresa B')");
    await client.query("INSERT INTO erp_branch VALUES ('a','sp','São Paulo','BR-SP'), ('a','mg','Minas Gerais','BR-MG'), ('b','sp','Filial externa','BR-SP')");
    await client.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../accounting/009-chart-of-accounts.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../accounting-opening/033-accounting-opening.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../accounting/074-accounting-corrections.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../assets/021-fixed-assets.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../assets/084-asset-depreciation.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../assets/086-asset-acquisition.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../assets/088-asset-disposal.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../accounting/135-result-closing-proposals.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../accounting/136-result-closing-postings.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../accounting/137-result-closing-reversals.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../projects/014-projects.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../projects/113-project-indirect-costs.sql', import.meta.url), 'utf8'));
    await client.query(await readFile(new URL('../projects/189-project-indirect-cost-postings.sql', import.meta.url), 'utf8'));
    for (const file of ['007-inventory-counts.sql', '221-inventory-posting-evidence-records.sql',
      '227-inventory-posting-evidence-review.sql', '232-inventory-adjustment-official-valuation.sql',
      '233-inventory-adjustment-postings.sql', '234-inventory-adjustment-posting-reversals.sql']) {
      await client.query(await readFile(new URL(`../inventory/${file}`, import.meta.url), 'utf8'));
    }
  });

  async function record(scope, currency, amount, occurredAt = '2026-05-01T01:00:00.000Z') {
    const documentId = randomUUID();
    const entry = { id: 'J-1', currency, occurredAt, sourceType: 'receipt', sourceId: 'A1',
      lines: [{ account: 'INVENTORY', debitMinor: amount, creditMinor: 0 },
        { account: 'RECEIPT_CLEARING', debitMinor: 0, creditMinor: amount }] };
    await transaction(db, async client => {
      await client.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
        [documentId, scope.companyId, scope.branchId, { journal: [entry] }]);
      await postJournalDelta(client, scope, { module: 'purchase', documentId, entries: [entry] });
    });
    return documentId;
  }
  const id = await record(actor, 'BRL', Number.MAX_SAFE_INTEGER);
  await record(actor, 'BRL', 2);
  await record(actor, 'USD', 17);
  await record(actor, 'BRL', 40, '2026-05-01T12:00:00.000Z');
  await record({ ...actor, branchId: 'mg' }, 'BRL', 30);
  await record({ ...actor, companyId: 'b' }, 'BRL', 80);
  const open = await buildEcdPreflight(db, actor, { period });
  assert.equal(open.periodStatus, 'OPEN');
  assert.equal(open.status, 'BLOCKED');
  assert.equal(open.readyForSubmission, false);
  assert.equal(open.reconciliation.balanced, true);
  assert.equal(open.entries.length, 3);
  assert.deepEqual(open.ledgerIntegrity, {
    entryCount: '3', issueCount: '0', filteredIssueCount: '0', issueSummary: [], issues: [], truncated: false,
  });
  assert.equal(open.currencyTotals[0].debitMinor, '9007199254740993');
  assert.equal(open.currencyTotals[1].debitMinor, '17');
  assert.equal(open.openingBalances.status, 'AVAILABLE');
  assert.deepEqual(open.openingBalances.balances.find(row => row.currency === 'BRL' && row.account === 'INVENTORY'), {
    currency: 'BRL', account: 'INVENTORY', previousMinor: '0', openingAdjustmentMinor: '0', openingMinor: '0',
    debitMinor: '9007199254740993', creditMinor: '0', movementMinor: '9007199254740993', closingMinor: '9007199254740993',
  });
  const nextMonth = await buildEcdPreflight(db, actor, { period: '2026-05' });
  const inventoryNextMonth = nextMonth.openingBalances.balances.find(row => row.currency === 'BRL' && row.account === 'INVENTORY');
  assert.equal(inventoryNextMonth.previousMinor, '9007199254740993');
  assert.equal(inventoryNextMonth.openingMinor, '9007199254740993');
  assert.equal(inventoryNextMonth.closingMinor, '9007199254741033');
  assert.deepEqual(nextMonth.balanceContinuity, { previousPeriod: '2026-04', status: 'MATCHED', comparedCount: 4,
    differenceCount: 0, differences: [], truncated: false });
  assert.equal(nextMonth.checks.find(item => item.code === 'BALANCE_CONTINUITY').status, 'PASS');
  assert.ok(open.missingOfficialData.some(item => item.code === 'SIGNATURE_AND_OFFICIAL_VALIDATION'));
  await transaction(db, client => changePeriod(client, { ...actor, role: 'accounting_manager' },
    { period, action: 'close', reason: 'Encerramento de ensaio' }));
  const readyForReview = await buildEcdPreflight(db, actor, { period });
  assert.equal(readyForReview.status, 'INTERNAL_REVIEW');
  assert.equal(readyForReview.readyForSubmission, false);
  assert.equal(readyForReview.checks.every(item => item.status === 'PASS'), true);
  assert.deepEqual(await buildEcdPreflight(db, actor, { period }), readyForReview);
  await db.query("INSERT INTO erp_branch (company_id, id, name, jurisdiction) VALUES ('a','pr','Filial sem movimentos','BR-PR')");
  const manager = { ...actor, role: 'accounting_manager' };
  await assert.rejects(buildCompanyEcdPreflight(null, actor, { period }), { code: 'ECD_PREFLIGHT_ACCESS_DENIED' });
  const company = await transaction(db, client => buildCompanyEcdPreflight(client, manager, { period }), { consistentSnapshot: true });
  assert.equal(company.status, 'INTERNAL_REVIEW');
  assert.equal(company.readyForSubmission, false);
  assert.deepEqual(company.branches.map(row => [row.id, row.movement, row.entryCount, row.issueCount]), [
    ['mg', 'AVAILABLE', '1', '0'], ['pr', 'NO_MOVEMENTS', '0', '0'], ['sp', 'AVAILABLE', '3', '0'],
  ]);
  assert.deepEqual(company.currencyTotals, [
    { currency: 'BRL', debitMinor: '9007199254741023', creditMinor: '9007199254741023', netMinor: '0', balanced: true },
    { currency: 'USD', debitMinor: '17', creditMinor: '17', netMinor: '0', balanced: true },
  ]);
  const companyWithContinuity = await transaction(db, client => buildCompanyEcdPreflight(client, manager,
    { period, continuity: '1' }), { consistentSnapshot: true });
  assert.equal(companyWithContinuity.previousPeriod, '2026-03');
  assert.deepEqual(companyWithContinuity.branches.map(row => [row.id, row.balanceContinuity.status]),
    [['mg', 'MATCHED'], ['pr', 'NO_DATA'], ['sp', 'MATCHED']]);
  assert.deepEqual(companyWithContinuity.branches.find(row => row.id === 'sp').balanceContinuity, readyForReview.balanceContinuity);
  assert.ok(company.branches.every(row => !('balanceContinuity' in row)));
  const firstSupported = await buildCompanyEcdPreflight(db, manager, { period: '0001-01', continuity: '1' });
  assert.equal(firstSupported.previousPeriod, null);
  assert.ok(firstSupported.branches.every(row => row.balanceContinuity.status === 'FIRST_SUPPORTED_PERIOD'));
  await assert.rejects(buildCompanyEcdPreflight(null, manager, { period, continuity: '0' }), { code: 'INVALID_ECD_COMPANY_CONTINUITY' });

  await db.query(`INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
    SELECT id, 3, 'INVENTORY', 1, 0 FROM erp_ledger_entry WHERE document_id = $1`, [id]);
  const divergence = await buildEcdPreflight(db, actor, { period });
  assert.equal(divergence.status, 'BLOCKED');
  assert.equal(divergence.reconciliation.summary.mismatched, 1);
  assert.equal(divergence.checks.find(item => item.code === 'ENTRY_TOTALS').status, 'BLOCKED');
  assert.equal(divergence.checks.find(item => item.code === 'SOURCE_RECONCILIATION').status, 'BLOCKED');
  assert.equal(divergence.currencyTotals[0].netMinor, '1');
  const companyDivergence = await buildCompanyEcdPreflight(db, manager, { period });
  assert.equal(companyDivergence.status, 'BLOCKED');
  assert.deepEqual(companyDivergence.branches.find(row => row.id === 'sp').blockers, ['ENTRY_TOTALS', 'SOURCE_RECONCILIATION']);
  assert.equal(companyDivergence.currencyTotals[0].netMinor, '1');
  assert.deepEqual(divergence.ledgerIntegrity, {
    entryCount: '3', issueCount: '1', filteredIssueCount: '1', truncated: false,
    issueSummary: [{ currency: 'BRL', issue: 'UNBALANCED', count: '1' }],
    issues: [{ entryId: open.entries.find(entry => entry.documentId === id).id, module: 'purchase', documentId: id,
      sourceEntryId: 'J-1', currency: 'BRL', lineCount: '3', debitMinor: '9007199254740992',
      creditMinor: '9007199254740991', issue: 'UNBALANCED' }],
  });
  const insufficientId = randomUUID();
  await db.query(`WITH header AS (
     INSERT INTO erp_ledger_entry (company_id, branch_id, period, module, document_id, source_entry_id,
       source_type, source_reference, currency, occurred_at)
     VALUES ('a','sp','2026-04-01','purchase',$1,'J-SHORT','receipt','A1','BRL','2026-04-27T12:00:00Z') RETURNING id
    ) INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
      SELECT id, 1, 'INVENTORY', 25, 0 FROM header`, [insufficientId]);
  await db.query(`INSERT INTO erp_ledger_entry (company_id, branch_id, period, module, document_id, source_entry_id,
    source_type, source_reference, currency, occurred_at)
    SELECT 'a', branch, '2026-04-01', 'purchase', gen_random_uuid(), 'J-EMPTY', 'receipt','A1','BRL','2026-04-28T12:00:00Z'
    FROM (SELECT 'sp' AS branch FROM generate_series(1,101) UNION ALL SELECT 'mg') scoped`);
  const incomplete = await buildEcdPreflight(db, actor, { period });
  assert.equal(incomplete.ledgerIntegrity.entryCount, '105');
  assert.equal(incomplete.ledgerIntegrity.issueCount, '103');
  assert.equal(incomplete.ledgerIntegrity.issues.length, 100);
  assert.equal(incomplete.ledgerIntegrity.truncated, true);
  assert.equal(incomplete.ledgerIntegrity.issues[0].documentId, insufficientId);
  assert.equal(incomplete.ledgerIntegrity.issues[0].issue, 'INSUFFICIENT_LINES');
  assert.ok(incomplete.ledgerIntegrity.issues.slice(1).every(row => row.issue === 'NO_LINES' && row.lineCount === '0'));
  const firstPage = (await buildEcdPreflight(db, actor, { period, issue: 'NO_LINES', limit: '100' })).ledgerIntegrity;
  const cursor = firstPage.nextCursor;
  assert.equal(cursor, firstPage.issues.at(-1).entryId);
  const lastPage = (await buildEcdPreflight(db, actor, { period, issue: 'NO_LINES', limit: '100', cursor })).ledgerIntegrity;
  assert.deepEqual(lastPage.filters, { issue: 'NO_LINES', limit: 100, cursor });
  assert.equal(lastPage.issues.length, 1);
  assert.ok(BigInt(lastPage.issues[0].entryId) > BigInt(cursor));
  assert.equal(lastPage.filteredIssueCount, '101');
  assert.equal(lastPage.issueCount, '103');
  assert.deepEqual(lastPage.issueSummary, firstPage.issueSummary);
  assert.equal(lastPage.nextCursor, null);
  assert.equal(lastPage.truncated, false);
  await assert.rejects(buildEcdPreflight(db, { ...actor, branchId: 'mg' }, { period, cursor }),
    { code: 'INVALID_ECD_INTEGRITY_CURSOR' });
  const [unbalanced] = divergence.ledgerIntegrity.issues;
  const filters = { issue: 'UNBALANCED', currency: 'BRL', entryId: unbalanced.entryId };
  const selected = await buildEcdPreflight(db, actor, { period, ...filters });
  assert.deepEqual(selected.ledgerIntegrity, {
    entryCount: '105', issueCount: '103', filteredIssueCount: '1', filters, truncated: false, issues: [unbalanced],
    issueSummary: [
      { currency: 'BRL', issue: 'INSUFFICIENT_LINES', count: '1' },
      { currency: 'BRL', issue: 'NO_LINES', count: '101' },
      { currency: 'BRL', issue: 'UNBALANCED', count: '1' },
    ],
  });
  const unmatched = await buildEcdPreflight(db, actor, { period, ...filters, currency: 'USD' });
  assert.equal(unmatched.ledgerIntegrity.filteredIssueCount, '0');
  assert.equal(unmatched.checks.find(item => item.code === 'ENTRY_TOTALS').status, 'BLOCKED');
  const otherBranch = await buildEcdPreflight(db, { ...actor, branchId: 'mg' }, { period });
  assert.equal(otherBranch.ledgerIntegrity.issueCount, '1');
  assert.equal(otherBranch.ledgerIntegrity.issues[0].issue, 'NO_LINES');
  const undisclosed = await buildEcdPreflight(db, actor, { period: '2026-03' });
  assert.equal(undisclosed.periodStatus, 'UNREGISTERED');
  assert.equal(undisclosed.status, 'BLOCKED');
  assert.deepEqual(undisclosed.currencyTotals, []);
  assert.deepEqual(undisclosed.openingBalances, { status: 'NO_LEDGER_DATA', balances: [] });
  assert.equal(undisclosed.balanceContinuity.status, 'NO_DATA');
  const first = await buildEcdPreflight(db, actor, { period: '0001-01' });
  assert.equal(first.balanceContinuity.status, 'FIRST_SUPPORTED_PERIOD');
  assert.equal(first.balanceContinuity.previousPeriod, null);
});
