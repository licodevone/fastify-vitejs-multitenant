import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { registerFinancialPilotRoutes } from '../platform/financial-pilot-routes.mjs';
import { transaction } from '../platform/store.mjs';
import {
  applyPurchaseBudget, approveBudget, createBudget, createCostCenter, exportBudgetAllocationDossier,
  exportBudgetRegistry, exportBudgetUsage, getBudgetAllocationDossier, getBudgetInvoiceLedgerEvidence, getBudgetPeriodUsage, getBudgetUsage, listBudgetRegistry,
} from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('orçamento mantém a reserva e o compromisso por revisão e serializa concorrência pelo saldo', { skip: !url }, async t => {
  const schema = `erp_budget_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', './020-purchase-budgets.sql', './081-budget-usage-index.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  await db.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('../accounting/009-chart-of-accounts.sql', import.meta.url), 'utf8'));
  const manager = { companyId: 'co', branchId: 'main', id: 'manager', role: 'budget_manager' };
  const approver = { ...manager, id: 'approver', role: 'budget_approver' };
  const requester = { ...manager, id: 'requester', role: 'requester' };
  const external = { ...approver, companyId: 'other' };
  const remote = { ...manager, branchId: 'other' };
  const costCenter = actor => transaction(db, client => createCostCenter(client, actor, { code: 'OP', name: 'Operação' }));
  const limit = (actor, fields) => transaction(db, client => createBudget(client, actor, fields));
  const approve = (actor, id) => transaction(db, client => approveBudget(client, actor, id, { reason: 'Planejamento aprovado' }));
  const guard = (purchase, action, previous = purchase) => transaction(db, client =>
    applyPurchaseBudget(client, requester, { previous, purchase, action }));
  const balance = async () => (await listBudgetRegistry(db, requester)).budgets[0];

  await assert.rejects(costCenter(requester), { code: 'BUDGET_ACCESS_DENIED' });
  const center = await costCenter(manager);
  await assert.rejects(costCenter(manager), { code: 'DUPLICATE_COST_CENTER' });
  const budgetRef = { costCenterId: center.id, period: '2026-12' };
  await assert.rejects(limit(remote, { ...budgetRef, amountMinor: 100 }), { code: 'COST_CENTER_NOT_FOUND' });
  const draft = await limit(manager, { ...budgetRef, amountMinor: 100 });
  assert.equal(draft.availableMinor, 0);
  const approvalSelection = { approvalAction: '1', limit: '1' };
  const approverRegistry = await listBudgetRegistry(db, approver, approvalSelection);
  assert.deepEqual(approverRegistry.budgets[0].approvalAction, { allowed: true, blocker: null });
  const creatorAsApprover = { ...approver, id: manager.id };
  assert.deepEqual((await listBudgetRegistry(db, creatorAsApprover, approvalSelection)).budgets[0].approvalAction,
    { allowed: false, blocker: 'BUDGET_SEGREGATION' });
  assert.deepEqual((await listBudgetRegistry(db, requester, approvalSelection)).budgets[0].approvalAction,
    { allowed: false, blocker: 'BUDGET_ACCESS_DENIED' });
  assert.deepEqual((await listBudgetRegistry(db, external, approvalSelection)).budgets, []);
  assert.deepEqual(await exportBudgetRegistry(db, approver, approvalSelection), {
    schemaVersion: 1, filters: { approvalAction: '1', limit: 1 }, ...approverRegistry,
  });
  await t.test('o cadastro contextual informa a decisão e impede cache na consulta e no download', async routeTest => {
    const app = Fastify();
    routeTest.after(() => app.close());
    registerFinancialPilotRoutes(app, db, { requireActor: () => approver });
    const path = '/api/budget/registry';
    const query = '?approvalAction=1&limit=1';
    const response = await app.inject(path + query);
    assert.equal(response.statusCode, 200, response.payload);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.deepEqual(response.json(), JSON.parse(JSON.stringify(approverRegistry)));
    const download = await app.inject(path + '/export' + query);
    assert.equal(download.statusCode, 200, download.payload);
    assert.equal(download.headers['cache-control'], 'private, no-store');
    assert.deepEqual(download.json(), { schemaVersion: 1, filters: { approvalAction: '1', limit: 1 }, ...response.json() });
  });
  await assert.rejects(listBudgetRegistry(db, approver, { approvalAction: '0' }), { code: 'INVALID_BUDGET_APPROVAL_ACTION' });
  assert.deepEqual(await exportBudgetRegistry(db, requester), { schemaVersion: 1, centers: [center], budgets: [draft] });
  assert.deepEqual(await exportBudgetRegistry(db, remote), { schemaVersion: 1, centers: [], budgets: [] });
  assert.deepEqual(await exportBudgetRegistry(db, external), { schemaVersion: 1, centers: [], budgets: [] });
  await assert.rejects(exportBudgetRegistry(db, { ...manager, role: 'warehouse' }), { code: 'BUDGET_ACCESS_DENIED' });
  assert.deepEqual(await listBudgetRegistry(db, requester, { status: 'DRAFT' }), { centers: [center], budgets: [draft] });
  assert.deepEqual(await exportBudgetRegistry(db, requester, { status: 'APPROVED' }),
    { schemaVersion: 1, filters: { status: 'APPROVED' }, centers: [center], budgets: [] });
  await assert.rejects(listBudgetRegistry(db, requester, { status: 'PENDING' }), { code: 'INVALID_BUDGET_STATUS' });
  await assert.rejects(getBudgetUsage(db, manager, draft.id), { code: 'BUDGET_NOT_APPROVED' });
  await assert.rejects(getBudgetUsage(db, requester, draft.id), { code: 'BUDGET_ACCESS_DENIED' });
  await assert.rejects(getBudgetUsage(db, remote, draft.id), { code: 'BUDGET_NOT_FOUND' });
  await assert.rejects(getBudgetUsage(db, external, draft.id), { code: 'BUDGET_NOT_FOUND' });
  await assert.rejects(limit(manager, { ...budgetRef, amountMinor: 100 }), { code: 'DUPLICATE_BUDGET' });
  await assert.rejects(approve({ ...approver, id: manager.id }, draft.id), { code: 'BUDGET_SEGREGATION' });
  await assert.rejects(approve(external, draft.id), { code: 'BUDGET_NOT_FOUND' });

  async function purchase(amount) {
    const record = { id: randomUUID(), revision: 1, currency: 'BRL', budget: budgetRef, totalMinor: amount };
    await guard(record, 'create', null);
    await db.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)',
      [record.id, requester.companyId, requester.branchId, record]);
    return record;
  }

  const first = await purchase(70);
  const second = await purchase(60);
  await assert.rejects(guard(first, 'submit'), { code: 'BUDGET_NOT_APPROVED' });
  await assert.rejects(guard(first, 'approve'), { code: 'PURCHASE_BUDGET_RESERVATION_REQUIRED' });
  await assert.rejects(guard({ ...first, currency: 'USD' }, 'create', null), { code: 'BUDGET_NOT_FOUND' });
  assert.equal((await approve(approver, draft.id)).availableMinor, 100);
  assert.deepEqual((await listBudgetRegistry(db, approver, approvalSelection)).budgets[0].approvalAction,
    { allowed: false, blocker: 'BUDGET_INVALID_STATE' });
  await assert.rejects(approve(approver, draft.id), { code: 'BUDGET_INVALID_STATE' });
  assert.deepEqual(await listBudgetRegistry(db, external), { centers: [], budgets: [] });
  const attempts = await Promise.allSettled([first, second].map(record => guard(record, 'submit')));
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'BUDGET_LIMIT_EXCEEDED');
  const winningIndex = attempts.findIndex(result => result.status === 'fulfilled');
  const winner = [first, second][winningIndex];
  const other = [first, second][1 - winningIndex];
  assert.equal((await balance()).reservedMinor, winner.totalMinor);
  const dossier = (actor = manager, revision = '1') => getBudgetAllocationDossier(db, actor, draft.id, winner.id, revision);
  const reserved = await dossier();
  assert.equal(reserved.allocation.status, 'RESERVED');
  assert.equal(reserved.allocation.reservedBy, requester.id);
  assert.ok(Number.isFinite(Date.parse(reserved.allocation.reservedAt)));
  assert.equal(reserved.allocation.committedAt, null);
  assert.equal(reserved.allocation.releasedAt, null);
  await assert.rejects(dossier(requester), { code: 'BUDGET_ACCESS_DENIED' });
  await assert.rejects(dossier(remote), { code: 'BUDGET_NOT_FOUND' });
  await assert.rejects(dossier(external), { code: 'BUDGET_NOT_FOUND' });
  await assert.rejects(dossier(manager, '0'), { code: 'INVALID_BUDGET_ALLOCATION_REVISION' });
  await assert.rejects(dossier(manager, '2147483648'), { code: 'INVALID_BUDGET_ALLOCATION_REVISION' });
  await assert.rejects(dossier(manager, '2'), { code: 'BUDGET_ALLOCATION_NOT_FOUND' });
  await guard(winner, 'approve');
  await guard(winner, 'receive');
  await guard(winner, 'invoice');
  const committed = await balance();
  assert.equal(committed.reservedMinor, 0);
  assert.equal(committed.committedMinor, winner.totalMinor);
  assert.equal(committed.availableMinor, 100 - winner.totalMinor);

  const billedSnapshot = { ...winner, journal: [{ id: 'posted-journal', lines: [
    { account: 'RECEIPT_CLEARING', debitMinor: 45, creditMinor: 0 },
    { account: 'PURCHASE_PRICE_VARIANCE', debitMinor: 0, creditMinor: 5 },
    { account: 'ACCOUNTS_PAYABLE', debitMinor: 0, creditMinor: 40 },
  ] }], invoices: [
    { id: 'approved', totalMinor: 40, paidMinor: 15, status: 'PARTIALLY_PAID', journalId: 'posted-journal' },
    { id: 'blocked', totalMinor: 30, paidMinor: 0, status: 'BLOCKED' },
    { id: 'voided', totalMinor: 100, paidMinor: 0, status: 'REVERSED', journalId: 'old-journal' },
  ], payments: [
    { invoiceId: 'approved', status: 'RECORDED', amountMinor: 10 },
    { invoiceId: 'approved', status: 'RECONCILED', amountMinor: 5 },
    { invoiceId: 'approved', status: 'REVERSED', amountMinor: 8 },
    { invoiceId: 'voided', status: 'RECORDED', amountMinor: 50 },
  ] };
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [winner.id, billedSnapshot]);
  const usage = await getBudgetUsage(db, approver, draft.id);
  assert.equal(usage.budget.costCenterCode, 'OP');
  assert.deepEqual(usage.totals, { reservedMinor: '0', committedMinor: String(winner.totalMinor),
    releasedMinor: '0', availableMinor: String(100 - winner.totalMinor), invoicedMinor: '40',
    paidMinor: '15', blockedInvoiceMinor: '30', openPayableMinor: '25',
    varianceMinor: String(40 - winner.totalMinor), allocationCount: 1, mismatchCount: 0 });
  assert.equal(usage.allocations[0].sourceMatches, true);
  const missingLedger = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id);
  assert.deepEqual(missingLedger.summary, [{ status: 'MISSING', count: '1', invoiceMinor: '40' }]);
  assert.deepEqual(missingLedger.balances, []);
  assert.deepEqual(missingLedger.lineVerification, [{ status: 'NOT_POSTED', count: '1' }]);
  await db.query("INSERT INTO erp_accounting_period (company_id, period) VALUES ('co','2027-01-01')");
  const { rows: [header] } = await db.query(`INSERT INTO erp_ledger_entry (company_id, branch_id, period, module, document_id,
    source_entry_id, source_type, source_reference, currency, occurred_at)
    VALUES ('co','main','2027-01-01','purchase',$1,'posted-journal','invoice','approved','BRL','2027-01-02T12:00:00Z') RETURNING id`,
  [winner.id]);
  await db.query(`INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
    VALUES ($1,1,'RECEIPT_CLEARING',45,0), ($1,2,'PURCHASE_PRICE_VARIANCE',0,5), ($1,3,'ACCOUNTS_PAYABLE',0,40)`, [header.id]);
  const tracedLedger = await getBudgetInvoiceLedgerEvidence(db, approver, draft.id);
  assert.deepEqual(tracedLedger.summary, [{ status: 'MATCHED', count: '1', invoiceMinor: '40' }]);
  assert.deepEqual(tracedLedger.balances.map(row => [row.period, row.account, row.debitMinor, row.creditMinor]),
    [['2027-01', 'ACCOUNTS_PAYABLE', '0', '40'], ['2027-01', 'PURCHASE_PRICE_VARIANCE', '0', '5'], ['2027-01', 'RECEIPT_CLEARING', '45', '0']]);
  assert.deepEqual(tracedLedger.exceptions, []);
  assert.deepEqual(tracedLedger.lineVerification, [{ status: 'MATCHED', count: '1' }]);
  assert.equal(tracedLedger.expenseEvidence, undefined);
  const expenses = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { expenseDetails: '1', limit: '1' });
  assert.deepEqual(expenses.expenseEvidence, {
    balances: [{ period: '2027-01', account: 'PURCHASE_PRICE_VARIANCE', invoiceCount: '1', debitMinor: '0', creditMinor: '5', netMinor: '-5' }],
    unavailableSourceCount: '0',
  });
  assert.deepEqual((await getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { expenseDetails: '1', exceptionStatus: 'MISSING' })).expenseEvidence,
    expenses.expenseEvidence);
  await assert.rejects(getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { expenseDetails: '0' }), { code: 'INVALID_BUDGET_EXPENSE_DETAILS' });
  await db.query("UPDATE erp_purchase SET snapshot = jsonb_set(snapshot, '{journal,0,lines,0,account}', '\"WRONG_ACCOUNT\"') WHERE id = $1", [winner.id]);
  const swappedAccount = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id);
  assert.equal(swappedAccount.exceptions[0].lineStatus, 'MISMATCH');
  assert.equal(swappedAccount.exceptions[0].status, 'MISMATCH');
  assert.deepEqual(swappedAccount.balances, []);
  assert.deepEqual((await getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { expenseDetails: '1' })).expenseEvidence,
    { balances: [], unavailableSourceCount: '0' });
  await db.query("UPDATE erp_purchase SET snapshot = snapshot - 'journal' WHERE id = $1", [winner.id]);
  const historicalLedger = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id);
  assert.deepEqual(historicalLedger.lineVerification, [{ status: 'UNAVAILABLE', count: '1' }]);
  assert.deepEqual(historicalLedger.balances, tracedLedger.balances);
  assert.deepEqual((await getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { expenseDetails: '1' })).expenseEvidence,
    { balances: [], unavailableSourceCount: '1' });
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [winner.id, billedSnapshot]);
  await assert.rejects(getBudgetInvoiceLedgerEvidence(db, requester, draft.id), { code: 'BUDGET_ACCESS_DENIED' });
  await assert.rejects(getBudgetInvoiceLedgerEvidence(db, remote, draft.id), { code: 'BUDGET_NOT_FOUND' });
  await db.query("INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor) VALUES ($1,4,'RECEIPT_CLEARING',1,0)", [header.id]);
  const inconsistentLedger = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id);
  assert.deepEqual(inconsistentLedger.summary, [{ status: 'MISMATCH', count: '1', invoiceMinor: '40' }]);
  assert.deepEqual(inconsistentLedger.balances, []);
  const absentNote = { id: 'later/test', totalMinor: 8, status: 'OPEN', journalId: 'absent-journal' };
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [winner.id, { ...billedSnapshot, invoices: [...billedSnapshot.invoices, absentNote] }]);
  const evidencePage = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { limit: '1' });
  assert.equal(evidencePage.filteredCount, '2');
  assert.deepEqual(evidencePage.exceptions.map(row => row.invoiceId), ['approved']);
  const subsequentEvidence = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id,
    { limit: '1', cursor: evidencePage.nextCursor, exceptionStatus: 'MISSING' });
  assert.deepEqual(subsequentEvidence.exceptions.map(row => row.invoiceId), ['later/test']);
  assert.equal(subsequentEvidence.filteredCount, '1');
  assert.deepEqual(subsequentEvidence.summary, evidencePage.summary);
  assert.equal(subsequentEvidence.nextCursor, null);
  const exactInvoice = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { minInvoiceMinor: '40', maxInvoiceMinor: '40' });
  assert.deepEqual(exactInvoice.exceptions.map(row => row.invoiceId), ['approved']);
  assert.equal(exactInvoice.filteredCount, '1');
  assert.deepEqual(exactInvoice.summary, evidencePage.summary);
  assert.deepEqual(exactInvoice.filters, { exceptionStatus: null, cursor: null, limit: 100, minInvoiceMinor: '40', maxInvoiceMinor: '40' });
  await t.test('a conferência das notas usa os mesmos filtros na consulta e no download', async routeTest => {
    const app = Fastify();
    routeTest.after(() => app.close());
    registerFinancialPilotRoutes(app, db, { requireActor: () => manager });
    const path = `/api/budget/allocations/${draft.id}/invoice-ledger`;
    const filteredPath = `${path}?minInvoiceMinor=40&maxInvoiceMinor=40`;
    const response = await app.inject(filteredPath);
    assert.equal(response.statusCode, 200, response.payload);
    assert.deepEqual(response.json(), exactInvoice);
    const download = await app.inject(`${filteredPath}&download=1`);
    assert.equal(download.statusCode, 200, download.payload);
    assert.equal(download.headers['content-disposition'], 'attachment; filename="conferencia-contabil-notas-orcamento.json"');
    assert.deepEqual(download.json(), response.json());
    assert.equal((await app.inject(`${path}?minInvoiceMinor=2&maxInvoiceMinor=1`)).statusCode, 400);
  });
  const affordableInvoices = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id,
    { maxInvoiceMinor: '8', cursor: evidencePage.nextCursor, exceptionStatus: 'MISSING' });
  assert.deepEqual(affordableInvoices.exceptions.map(row => row.invoiceId), ['later/test']);
  assert.equal(affordableInvoices.filteredCount, '1');
  const noInvoices = await getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { minInvoiceMinor: '9007199254740993' });
  assert.deepEqual(noInvoices.exceptions, []);
  assert.equal(noInvoices.filteredCount, '0');
  assert.equal(noInvoices.filters.minInvoiceMinor, '9007199254740993');
  for (const invalid of [{ minInvoiceMinor: '9', maxInvoiceMinor: '8' }, { minInvoiceMinor: '9007199254740993', maxInvoiceMinor: '9007199254740992' },
    { minInvoiceMinor: '1e2' }, { maxInvoiceMinor: '-1' }, { maxInvoiceMinor: ['1', '2'] }, { minInvoiceMinor: '1\n' }]) {
    await assert.rejects(getBudgetInvoiceLedgerEvidence(db, manager, draft.id, invalid), { code: 'INVALID_BUDGET_INVOICE_EXCEPTION_AMOUNT' });
  }
  await assert.rejects(getBudgetInvoiceLedgerEvidence(db, manager, draft.id, { cursor: `${randomUUID()}/approved` }),
    { code: 'INVALID_BUDGET_INVOICE_EXCEPTION_CURSOR' });
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [winner.id, billedSnapshot]);
  const december = await getBudgetPeriodUsage(db, manager, { period: budgetRef.period });
  assert.deepEqual(december.currencies, [{ currency: 'BRL', budgetCount: '1', approvedMinor: '100',
    reservedMinor: '0', committedMinor: String(winner.totalMinor), releasedMinor: '0',
    availableMinor: String(100 - winner.totalMinor), invoicedMinor: '40', paidMinor: '15',
    blockedInvoiceMinor: '30', openPayableMinor: '25', mismatchCount: '0' }]);
  const approvedDossier = await dossier({ ...manager, role: 'controller' });
  assert.deepEqual(approvedDossier, {
    budget: usage.budget,
    allocation: { ...usage.allocations[0], reservedBy: requester.id, reservedAt: reserved.allocation.reservedAt,
      committedBy: requester.id, committedAt: approvedDossier.allocation.committedAt,
      releasedBy: null, releasedAt: null, releaseAction: null },
  });
  assert.ok(Date.parse(approvedDossier.allocation.committedAt) >= Date.parse(reserved.allocation.reservedAt));
  assert.deepEqual(await exportBudgetAllocationDossier(db, approver, draft.id, winner.id, 1), { schemaVersion: 1, ...approvedDossier });
  assert.deepEqual(JSON.parse(JSON.stringify(await exportBudgetUsage(db, approver, draft.id))),
    JSON.parse(JSON.stringify({ schemaVersion: 1, ...usage })));
  await db.query('UPDATE erp_purchase SET snapshot = $2 WHERE id = $1', [winner.id, { ...billedSnapshot, revision: 2 }]);
  const mismatch = await getBudgetUsage(db, manager, draft.id);
  assert.equal(mismatch.totals.mismatchCount, 1);
  assert.equal((await getBudgetPeriodUsage(db, manager, { period: budgetRef.period })).currencies[0].mismatchCount, '1');
  assert.equal(mismatch.allocations[0].sourceMatches, false);
  const sourceFilters = { purchaseId: winner.id.toUpperCase(), sourceStatus: 'DIVERGENT', limit: '1' };
  const sourcePage = await getBudgetUsage(db, manager, draft.id, sourceFilters);
  assert.equal(sourcePage.filteredCount, '1');
  assert.deepEqual(sourcePage.totals, mismatch.totals);
  assert.deepEqual(sourcePage.allocations, mismatch.allocations);
  const sourceTail = await exportBudgetUsage(db, manager, draft.id, { ...sourceFilters, cursor: `${winner.id}/1` });
  assert.deepEqual(sourceTail.allocations, []);
  assert.equal(sourceTail.filteredCount, '1');
  assert.deepEqual(sourceTail.filters, { purchaseId: winner.id, sourceStatus: 'DIVERGENT', limit: 1, cursor: `${winner.id}/1` });
  assert.equal((await getBudgetUsage(db, manager, draft.id, { ...sourceFilters, sourceStatus: 'MATCHED' })).filteredCount, '0');
  assert.equal(mismatch.totals.invoicedMinor, '0');
  const mismatchedDossier = await dossier();
  assert.equal(mismatchedDossier.allocation.sourceMatches, false);
  assert.equal(mismatchedDossier.allocation.invoicedMinor, '0');

  const amendment = { ...winner, revision: 2, totalMinor: 30 };
  await guard(amendment, 'amend', winner);
  await guard(amendment, 'submit');
  await guard(amendment, 'reject');
  await guard(other, 'submit');
  await guard(other, 'cancel');
  assert.equal((await balance()).availableMinor, 100);
  const { rows } = await db.query(
    'SELECT revision, status, committed_by, release_action FROM erp_purchase_budget_allocation WHERE purchase_id = $1 ORDER BY revision',
    [winner.id],
  );
  assert.deepEqual(rows, [
    { revision: 1, status: 'RELEASED', committed_by: requester.id, release_action: 'amend' },
    { revision: 2, status: 'RELEASED', committed_by: null, release_action: 'reject' },
  ]);
  const released = await getBudgetUsage(db, manager, draft.id);
  assert.equal(released.totals.mismatchCount, 0);
  assert.equal(released.totals.releasedMinor, '160');
  assert.equal(released.totals.invoicedMinor, '0');
  const exactAllocation = { minAmountMinor: '30', maxAmountMinor: '30', status: 'RELEASED', limit: 1, filteredSummary: '1' };
  const exactPage = await getBudgetUsage(db, manager, draft.id, exactAllocation);
  assert.deepEqual(exactPage.allocations.map(row => [row.purchaseId, row.revision, row.amountMinor]), [[winner.id, 2, '30']]);
  assert.equal(exactPage.filteredCount, '1');
  assert.equal(exactPage.truncated, false);
  assert.deepEqual(exactPage.totals, released.totals);
  assert.deepEqual(exactPage.filteredSummary, [{ status: 'RELEASED', allocationCount: '1', amountMinor: '30', mismatchCount: '0' }]);
  assert.deepEqual(await exportBudgetUsage(db, manager, draft.id, exactAllocation), { schemaVersion: 1, filters: exactAllocation, ...exactPage });
  assert.equal((await getBudgetUsage(db, manager, draft.id, { maxAmountMinor: '29' })).filteredCount, '0');
  for (const selection of [{ minAmountMinor: 1 }, { minAmountMinor: '01' }, { maxAmountMinor: '1e2' },
    { maxAmountMinor: '-1' }, { minAmountMinor: '2', maxAmountMinor: '1' }]) {
    await assert.rejects(getBudgetUsage(null, manager, draft.id, selection), { code: 'INVALID_BUDGET_USAGE_AMOUNT' });
  }
  const releasedDossier = await dossier();
  assert.equal(releasedDossier.allocation.sourceMatches, null);
  assert.equal(releasedDossier.allocation.committedBy, requester.id);
  assert.equal(releasedDossier.allocation.releasedBy, requester.id);
  assert.equal(releasedDossier.allocation.releaseAction, 'amend');
  assert.ok(Date.parse(releasedDossier.allocation.releasedAt) >= Date.parse(releasedDossier.allocation.committedAt));
  assert.equal((await dossier(manager, 2)).allocation.releaseAction, 'reject');

  const large = Number.MAX_SAFE_INTEGER;
  const largeBudget = await limit(manager, { ...budgetRef, period: '2026-11', amountMinor: large });
  await approve(approver, largeBudget.id);
  const largePurchase = { ...(await purchase(0)), totalMinor: large, budget: { ...budgetRef, period: '2026-11' } };
  await db.query(`INSERT INTO erp_purchase_budget_allocation
      (purchase_id, revision, company_id, branch_id, budget_id, amount_minor, status, reserved_by,
       released_by, released_at, release_action)
      SELECT $1, revision, 'co', 'main', $2, $3, 'RELEASED', 'req', 'req', clock_timestamp(), 'amend'
      FROM generate_series(1, 101) revision`, [largePurchase.id, largeBudget.id, large]);
  const paged = await getBudgetUsage(db, manager, largeBudget.id);
  assert.equal(paged.totals.releasedMinor, (BigInt(large) * 101n).toString());
  assert.equal(paged.totals.allocationCount, 101);
  assert.equal(paged.allocations.length, 100);
  assert.equal(paged.truncated, true);
  assert.ok(paged.allocations.every(row => row.revision !== 1));
  assert.equal(paged.nextCursor, `${largePurchase.id}/2`);
  const pageSelection = { status: 'RELEASED', cursor: paged.nextCursor, limit: '1' };
  const lastPage = await getBudgetUsage(db, manager, largeBudget.id, pageSelection);
  assert.deepEqual(lastPage.allocations.map(row => [row.purchaseId, row.revision]), [[largePurchase.id, 1]]);
  assert.deepEqual(lastPage.totals, paged.totals);
  assert.equal(lastPage.truncated, false);
  assert.equal(lastPage.nextCursor, undefined);
  assert.deepEqual(await exportBudgetUsage(db, manager, largeBudget.id, pageSelection), {
    schemaVersion: 1, filters: { ...pageSelection, limit: 1 }, ...lastPage,
  });
  const summarySelection = { status: 'RELEASED', limit: '1', filteredSummary: '1', sourceStatus: 'NOT_APPLICABLE',
    minAmountMinor: String(large), maxAmountMinor: String(large) };
  const firstSummaryPage = await getBudgetUsage(db, manager, largeBudget.id, summarySelection);
  assert.equal(firstSummaryPage.filteredCount, '101');
  assert.deepEqual(firstSummaryPage.filteredSummary, [{ status: 'RELEASED', allocationCount: '101',
    amountMinor: (BigInt(large) * 101n).toString(), mismatchCount: '0' }]);
  const nextSummaryPage = await exportBudgetUsage(db, manager, largeBudget.id, { ...summarySelection, cursor: firstSummaryPage.nextCursor });
  assert.equal(nextSummaryPage.filters.filteredSummary, '1');
  assert.deepEqual(nextSummaryPage.filteredSummary, firstSummaryPage.filteredSummary);
  assert.deepEqual(nextSummaryPage.totals, paged.totals);
  const emptySummary = await getBudgetUsage(db, manager, largeBudget.id, { status: 'COMMITTED', filteredSummary: '1' });
  assert.equal(emptySummary.filteredCount, '0');
  assert.deepEqual(emptySummary.filteredSummary, []);
  await assert.rejects(getBudgetUsage(null, manager, largeBudget.id, { filteredSummary: '0' }),
    { code: 'INVALID_BUDGET_USAGE_FILTERED_SUMMARY' });
  const committedPage = await getBudgetUsage(db, manager, largeBudget.id, { status: 'COMMITTED' });
  assert.deepEqual(committedPage.allocations, []);
  assert.deepEqual(committedPage.totals, paged.totals);
  await assert.rejects(getBudgetUsage(null, manager, largeBudget.id, { cursor: `${largePurchase.id}/2147483648` }), { code: 'INVALID_BUDGET_USAGE_CURSOR' });
  await assert.rejects(getBudgetUsage(null, manager, largeBudget.id, { status: 'UNKNOWN' }), { code: 'INVALID_BUDGET_USAGE_STATUS' });
  await assert.rejects(getBudgetUsage(null, manager, largeBudget.id, { limit: '101' }), { code: 'INVALID_BUDGET_USAGE_LIMIT' });
  await assert.rejects(getBudgetUsage(db, remote, largeBudget.id, pageSelection), { code: 'BUDGET_NOT_FOUND' });
  const olderRevision = await getBudgetAllocationDossier(db, manager, largeBudget.id, largePurchase.id, '1');
  assert.equal(olderRevision.allocation.amountMinor, String(large));
  assert.equal(olderRevision.allocation.revision, 1);
  await assert.rejects(getBudgetAllocationDossier(db, manager, draft.id, largePurchase.id, '1'), { code: 'BUDGET_ALLOCATION_NOT_FOUND' });
  const exported = await exportBudgetUsage(db, manager, largeBudget.id);
  assert.deepEqual(JSON.parse(JSON.stringify(exported)), JSON.parse(JSON.stringify({ schemaVersion: 1, ...paged })));
  const registry = await exportBudgetRegistry(db, approver);
  assert.deepEqual(registry, { schemaVersion: 1, ...await listBudgetRegistry(db, approver) });
  assert.equal(registry.budgets.find(row => row.id === largeBudget.id).availableMinor, large);
  await assert.rejects(exportBudgetUsage(db, requester, largeBudget.id), { code: 'BUDGET_ACCESS_DENIED' });
  await assert.rejects(exportBudgetUsage(db, remote, largeBudget.id), { code: 'BUDGET_NOT_FOUND' });
  await assert.rejects(exportBudgetUsage(db, external, largeBudget.id), { code: 'BUDGET_NOT_FOUND' });

  await db.query(`INSERT INTO erp_budget_limit (id, company_id, branch_id, cost_center_id, period, currency, amount_minor, status, created_by)
    SELECT gen_random_uuid(), 'co', 'main', $1, month, 'BRL', 100, 'DRAFT', 'manager'
    FROM generate_series(date '2028-01-01', date '2036-05-01', interval '1 month') month`, [center.id]);
  const approvedRegistry = await listBudgetRegistry(db, approver, { status: 'APPROVED' });
  assert.ok(approvedRegistry.budgets.some(row => row.id === largeBudget.id));
  assert.ok(approvedRegistry.budgets.every(row => row.status === 'APPROVED'));
  assert.ok((await listBudgetRegistry(db, approver)).budgets.every(row => row.status === 'DRAFT'));
  const budgetPage = await listBudgetRegistry(db, approver, { status: 'DRAFT', limit: '2' });
  assert.equal(budgetPage.total, '101');
  assert.deepEqual(budgetPage.budgets.map(row => row.period), ['2036-05', '2036-04']);
  const nextBudgets = { status: 'DRAFT', limit: '2', cursor: budgetPage.nextCursor };
  const budgetSecondPage = await listBudgetRegistry(db, approver, nextBudgets);
  assert.deepEqual(budgetSecondPage.budgets.map(row => row.period), ['2036-03', '2036-02']);
  assert.equal(budgetSecondPage.total, '101');
  assert.deepEqual(await exportBudgetRegistry(db, approver, nextBudgets), {
    schemaVersion: 1, filters: { ...nextBudgets, limit: 2 }, ...budgetSecondPage,
  });
  const exactLimitSelection = { status: 'DRAFT', minLimitMinor: '100', maxLimitMinor: '100', limit: '2' };
  const exactLimitPage = await listBudgetRegistry(db, approver, exactLimitSelection);
  assert.deepEqual(exactLimitPage, budgetPage);
  assert.deepEqual(await listBudgetRegistry(db, approver, { ...exactLimitSelection, cursor: exactLimitPage.nextCursor }), budgetSecondPage);
  const largeLimitSelection = { status: 'APPROVED', currency: largeBudget.currency, minLimitMinor: String(largeBudget.amountMinor),
    maxLimitMinor: String(largeBudget.amountMinor), limit: 1 };
  const largeLimitPage = await listBudgetRegistry(db, approver, largeLimitSelection);
  assert.equal(largeLimitPage.total, '1');
  assert.deepEqual(largeLimitPage.budgets.map(row => row.id), [largeBudget.id]);
  assert.deepEqual(await exportBudgetRegistry(db, approver, largeLimitSelection),
    { schemaVersion: 1, filters: largeLimitSelection, ...largeLimitPage });
  await assert.rejects(listBudgetRegistry(null, approver, { minLimitMinor: '2', maxLimitMinor: '1' }),
    { code: 'INVALID_BUDGET_REGISTRY_AMOUNT' });
  await assert.rejects(listBudgetRegistry(db, remote, nextBudgets), { code: 'INVALID_BUDGET_REGISTRY_CURSOR' });
  assert.deepEqual(await exportBudgetRegistry(db, approver, { status: 'APPROVED' }),
    { schemaVersion: 1, filters: { status: 'APPROVED' }, ...approvedRegistry });
  const budgetSelection = { costCenterCode: ` ${center.code.toLowerCase()} `, period: largeBudget.period, currency: largeBudget.currency };
  const selectedBudget = await listBudgetRegistry(db, approver, budgetSelection);
  assert.deepEqual(selectedBudget.centers, [center]);
  assert.deepEqual(selectedBudget.budgets.map(row => row.id), [largeBudget.id]);
  assert.deepEqual(await exportBudgetRegistry(db, approver, budgetSelection), {
    schemaVersion: 1, filters: { ...budgetSelection, costCenterCode: center.code }, ...selectedBudget,
  });
  assert.deepEqual(await listBudgetRegistry(db, approver, { ...budgetSelection, costCenterCode: 'NAO-EXISTE' }), { centers: [], budgets: [] });
  assert.deepEqual(await listBudgetRegistry(db, remote, budgetSelection), { centers: [], budgets: [] });
  assert.deepEqual((await listBudgetRegistry(db, approver, { ...budgetSelection, currency: 'JPY' })).budgets, []);
  await assert.rejects(listBudgetRegistry(db, approver, { period: `${largeBudget.period}\n` }), { code: 'INVALID_BUDGET_PERIOD' });
  assert.deepEqual(await listBudgetRegistry(db, remote, { status: 'APPROVED' }), { centers: [], budgets: [] });
  const auxiliaryCenter = await transaction(db, client => createCostCenter(client, manager, { code: 'APOIO', name: 'Apoio' }));
  const auxiliaryLimit = await limit(manager, { costCenterId: auxiliaryCenter.id, period: largeBudget.period, amountMinor: large });
  const usdLimit = await limit(manager, { ...budgetRef, period: largeBudget.period, currency: 'USD', amountMinor: 10 });
  await limit(manager, { ...budgetRef, period: largeBudget.period, currency: 'JPY', amountMinor: 100 });
  await approve(approver, auxiliaryLimit.id);
  await approve(approver, usdLimit.id);
  const period = largeBudget.period;
  const portfolio = await getBudgetPeriodUsage(db, approver, { period });
  assert.deepEqual(portfolio.currencies.map(row => [row.currency, row.budgetCount, row.approvedMinor, row.availableMinor, row.releasedMinor]),
    [['BRL', '2', String(2n * BigInt(large)), String(2n * BigInt(large)), String(101n * BigInt(large))], ['USD', '1', '10', '10', '0']]);
  assert.deepEqual(await getBudgetPeriodUsage(db, approver, { period, currency: 'USD' }),
    { period, currency: 'USD', currencies: [portfolio.currencies[1]] });
  const byCenter = await getBudgetPeriodUsage(db, approver, { period, byCenter: '1' });
  assert.deepEqual(byCenter.currencies, portfolio.currencies);
  assert.equal(byCenter.centers.length, 3);
  const support = await getBudgetPeriodUsage(db, approver, { period, costCenterCode: ' apoio ', byCenter: '1' });
  assert.equal(support.costCenterCode, 'APOIO');
  assert.equal(support.centers.length, 1);
  const [{ costCenterCode, costCenterName, ...supportTotals }] = support.centers;
  assert.deepEqual([costCenterCode, costCenterName, supportTotals.approvedMinor, supportTotals.releasedMinor], ['APOIO', 'Apoio', String(large), '0']);
  assert.deepEqual(support.currencies, [supportTotals]);
  const compareTo = '2026-10';
  const baselineBrl = await limit(manager, { ...budgetRef, period: compareTo, amountMinor: 50 });
  const baselineEur = await limit(manager, { ...budgetRef, period: compareTo, currency: 'EUR', amountMinor: 5 });
  await approve(approver, baselineBrl.id);
  await approve(approver, baselineEur.id);
  const compared = await getBudgetPeriodUsage(db, approver, { period, compareTo, byCenter: '1' });
  assert.deepEqual(compared.currencies, portfolio.currencies);
  assert.deepEqual(compared.centers, byCenter.centers);
  assert.equal(compared.comparison.period, compareTo);
  assert.deepEqual(compared.comparison.currencies.map(row => [row.currency, row.approvedMinor]), [['BRL', '50'], ['EUR', '5']]);
  assert.deepEqual(compared.comparison.differences.map(row => [row.currency, row.approvedMinor, row.budgetCount]),
    [['BRL', String(2n * BigInt(large) - 50n), '1'], ['EUR', '-5', '-1'], ['USD', '10', '1']]);
  assert.deepEqual(compared.comparison.centers.map(row => [row.costCenterCode, row.currency, row.approvedMinor]),
    [[center.code, 'BRL', '50'], [center.code, 'EUR', '5']]);
  const changesByCenter = new Map(compared.comparison.centerDifferences.map(row => [
    `${row.costCenterCode}/${row.currency}`, [row.approvedMinor, row.budgetCount, row.availableMinor],
  ]));
  assert.equal(changesByCenter.size, 4);
  const changedAmount = String(BigInt(large) - 50n);
  assert.deepEqual(changesByCenter.get(`${center.code}/BRL`), [changedAmount, '0', changedAmount]);
  assert.deepEqual(changesByCenter.get('APOIO/BRL'), [String(large), '1', String(large)]);
  assert.deepEqual(changesByCenter.get(`${center.code}/EUR`), ['-5', '-1', '-5']);
  assert.deepEqual(changesByCenter.get(`${center.code}/USD`), ['10', '1', '10']);
  const comparedSupport = await getBudgetPeriodUsage(db, approver, { period, compareTo, costCenterCode: 'APOIO', currency: 'BRL' });
  assert.deepEqual(comparedSupport.comparison.currencies, []);
  assert.deepEqual(comparedSupport.comparison.differences, [supportTotals]);
  const isolatedComparison = await getBudgetPeriodUsage(db, remote, { period, compareTo });
  assert.deepEqual(isolatedComparison.comparison, { period: compareTo, currencies: [], differences: [] });
  assert.deepEqual((await getBudgetPeriodUsage(db, remote, { period, compareTo, byCenter: '1' })).comparison,
    { ...isolatedComparison.comparison, centers: [], centerDifferences: [] });
  await assert.rejects(getBudgetPeriodUsage(null, approver, { period, compareTo: period }), { code: 'INVALID_BUDGET_COMPARISON_PERIOD' });
  await assert.rejects(getBudgetPeriodUsage(null, approver, { period, compareTo: '2026-13' }), { code: 'INVALID_BUDGET_PERIOD' });
  assert.deepEqual(await getBudgetPeriodUsage(db, remote, { period, byCenter: '1' }), { period, currency: null, currencies: [], centers: [] });
  await assert.rejects(getBudgetPeriodUsage(null, approver, { period, byCenter: '0' }), { code: 'INVALID_BUDGET_PERIOD_DETAIL' });
  assert.deepEqual(await getBudgetPeriodUsage(db, remote, { period }), { period, currency: null, currencies: [] });
  assert.deepEqual(await getBudgetPeriodUsage(db, external, { period }), { period, currency: null, currencies: [] });
  await assert.rejects(getBudgetPeriodUsage(null, requester, { period }), { code: 'BUDGET_ACCESS_DENIED' });
  await assert.rejects(getBudgetPeriodUsage(null, manager, {}), { code: 'INVALID_BUDGET_PERIOD' });
});
