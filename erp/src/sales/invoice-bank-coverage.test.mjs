import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { inspectSalesInvoiceBankCoverage } from './invoice-bank-coverage.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('confronta vínculos da fatura com o extrato vigente e preserva totais exatos', { skip: !url }, async t => {
  const schema = `erp_sale_bank_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql',
    '../bank/022-bank-statement.sql', '../bank/034-sale-bank-reconciliation.sql', '../bank/109-sale-refund-bank-reconciliation.sql']) {
    await db.query(await readFile(new URL(path, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('a','Empresa A');
    INSERT INTO erp_branch VALUES ('a','sp','São Paulo','BR-SP'),('a','mg','Minas Gerais','BR-MG')`);
  const actor = { companyId: 'a', branchId: 'sp', id: 'treasury', role: 'treasury' };
  const [orderId, accountId, remoteAccountId, matchedId, divergentId, remoteId, bankOnlyId] = Array.from({ length: 7 }, () => randomUUID());
  await db.query("INSERT INTO erp_sales_order (id,company_id,branch_id,snapshot) VALUES ($1,'a','sp','{}')", [orderId]);
  await db.query(`INSERT INTO erp_bank_statement_account (id,company_id,branch_id,code,label,registered_by)
    VALUES ($1,'a','sp','SP','Conta SP','treasury'),($2,'a','mg','MG','Conta MG','treasury')`, [accountId, remoteAccountId]);
  await db.query(`INSERT INTO erp_bank_statement_entry
    (id,company_id,branch_id,account_id,reference,posted_on,currency,direction,amount_minor,imported_by,matched_sale_id,
      matched_receipt_id,matched_refund_id,sale_matched_by,sale_matched_at)
    VALUES ($1,'a','sp',$5,'REC-1','2026-12-20','BRL','CREDIT',20,'treasury',$6,'REC-1',NULL,'treasury',now()),
      ($2,'a','sp',$5,'REC-2','2026-12-20','USD','CREDIT',99,'treasury',$6,'REC-2',NULL,'treasury',now()),
      ($3,'a','mg',$7,'REC-3','2026-12-20','BRL','CREDIT',20,'treasury',NULL,NULL,NULL,NULL,NULL),
      ($4,'a','sp',$5,'REF-1','2026-12-21','BRL','DEBIT',15,'treasury',$6,NULL,'REF-1','treasury',now())`,
  [matchedId, divergentId, remoteId, bankOnlyId, accountId, orderId, remoteAccountId]);
  const receipt = (id, amountMinor, statementEntryId, invoiceId = 'FAT-1') => ({
    id, invoiceId, amountMinor, ...(statementEntryId ? { reconciliation: { statementEntryId } } : {}),
  });
  const order = { id: orderId, companyId: 'a', branchId: 'sp', currency: 'BRL', invoices: [{ id: 'FAT-1' }, { id: 'FAT-2' }],
    receipts: [receipt('REC-1', 20, matchedId), receipt('REC-2', 40, divergentId), receipt('REC-3', 20, remoteId),
      receipt('REC-4', Number.MAX_SAFE_INTEGER), receipt('REC-5', Number.MAX_SAFE_INTEGER), receipt('OTHER', 20, null, 'FAT-2')],
    refunds: [{ id: 'REF-1', invoiceId: 'FAT-1', amountMinor: 15 }] };
  const report = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1');
  assert.deepEqual(report.records.map(row => [row.id, row.status, row.issues]), [
    ['REC-1', 'MATCHED', []], ['REC-2', 'DIVERGENT', ['AMOUNT_MISMATCH', 'CURRENCY_MISMATCH']],
    ['REC-3', 'DIVERGENT', ['STATEMENT_MISSING']], ['REC-4', 'UNMATCHED', []], ['REC-5', 'UNMATCHED', []],
    ['REF-1', 'DIVERGENT', ['LINK_MISMATCH']],
  ]);
  assert.equal(report.records[2].statement, null);
  assert.equal(report.records.at(-1).linkedStatementId, bankOnlyId);
  const exactRefund = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', {
    kind: 'REFUND', recordId: 'REF-1', statementEntryId: bankOnlyId.toUpperCase(), filteredSummary: '1', limit: '1',
  });
  assert.deepEqual(exactRefund.records.map(row => [row.id, row.issues]), [['REF-1', ['LINK_MISMATCH']]]);
  assert.deepEqual(exactRefund.filteredSummary, [{ kind: 'REFUND', status: 'DIVERGENT', count: 1, amountMinor: '15' }]);
  assert.equal(exactRefund.filteredCount, 1);
  assert.equal(exactRefund.nextCursor, null);
  assert.equal(exactRefund.filters.statementEntryId, bankOnlyId);
  assert.equal(exactRefund.filters.recordId, 'REF-1');
  assert.deepEqual(exactRefund.summary, report.summary);
  const missing = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { statementEntryId: remoteId });
  assert.deepEqual(missing.records.map(row => [row.id, row.statement, row.issues]), [['REC-3', null, ['STATEMENT_MISSING']]]);
  assert.deepEqual((await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { recordId: 'OTHER' })).records, []);
  assert.deepEqual((await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { recordId: 'REC' })).records, []);
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', { recordId: ' REF-1' }),
    { code: 'INVALID_SALES_INVOICE_BANK_RECORD_ID' });
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', { statementEntryId: 'REC-1' }),
    { code: 'INVALID_SALES_INVOICE_BANK_STATEMENT_ID' });
  const accountSelection = { statementAccountCode: 'SP', filteredSummary: '1', limit: '2' };
  const accountPage = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', accountSelection);
  assert.deepEqual(accountPage.records.map(row => [row.id, row.statement.accountCode]), [['REC-1', 'SP'], ['REC-2', 'SP']]);
  assert.equal(accountPage.filteredCount, 3);
  assert.deepEqual(accountPage.summary, report.summary);
  const nextAccountPage = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { ...accountSelection, cursor: accountPage.nextCursor });
  assert.deepEqual(nextAccountPage.records.map(row => row.id), ['REF-1']);
  assert.deepEqual(nextAccountPage.filteredSummary, accountPage.filteredSummary);
  assert.deepEqual((await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { statementAccountCode: 'MG' })).records, []);
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', { statementAccountCode: 'SP\n' }),
    { code: 'INVALID_SALES_INVOICE_BANK_ACCOUNT' });
  assert.deepEqual(report.summary.find(row => row.status === 'UNMATCHED'), {
    kind: 'RECEIPT', status: 'UNMATCHED', count: 2, amountMinor: '18014398509481982',
  });
  const filters = { recordStatus: 'DIVERGENT', kind: 'RECEIPT', limit: '1' };
  const first = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', filters);
  assert.deepEqual(first.records.map(row => row.id), ['REC-2']);
  assert.deepEqual(first.summary, report.summary);
  assert.equal(first.filteredCount, 2);
  assert.deepEqual(first.issueSummary.filter(row => row.count > 0), [
    { issue: 'STATEMENT_MISSING', count: 1 }, { issue: 'LINK_MISMATCH', count: 1 },
    { issue: 'AMOUNT_MISMATCH', count: 1 }, { issue: 'CURRENCY_MISMATCH', count: 1 },
  ]);
  assert.deepEqual(first.records[0].statement, { id: divergentId, amountMinor: '99', currency: 'USD', direction: 'CREDIT', postedOn: '2026-12-20' });
  const next = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { ...filters, cursor: first.nextCursor });
  assert.deepEqual(next.records.map(row => row.id), ['REC-3']);
  assert.equal(next.nextCursor, null);
  assert.equal(next.filteredCount, first.filteredCount);
  assert.deepEqual(next.issueSummary, first.issueSummary);
  assert.deepEqual(next.filters, { ...filters, issue: null, cursor: first.nextCursor, limit: 1 });
  const filteredSelection = { recordStatus: 'UNMATCHED', kind: 'RECEIPT', filteredSummary: '1', limit: '1' };
  const filteredFirst = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', filteredSelection);
  const filteredNext = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { ...filteredSelection, cursor: filteredFirst.nextCursor });
  assert.deepEqual([filteredFirst.records[0].id, filteredNext.records[0].id], ['REC-4', 'REC-5']);
  assert.deepEqual(filteredFirst.filteredSummary, [{ kind: 'RECEIPT', status: 'UNMATCHED', count: 2, amountMinor: '18014398509481982' }]);
  assert.deepEqual(filteredNext.filteredSummary, filteredFirst.filteredSummary);
  assert.deepEqual(filteredNext.summary, report.summary);
  const amounts = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { ...filters, issue: 'AMOUNT_MISMATCH' });
  assert.deepEqual(amounts.records.map(row => row.id), ['REC-2']);
  assert.equal(amounts.filteredCount, 1);
  const empty = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { kind: 'REFUND', issue: 'CURRENCY_MISMATCH' });
  assert.deepEqual(empty.records, []);
  assert.equal(empty.filteredCount, 0);
  assert.deepEqual(empty.summary, report.summary);
  const postedFilters = { postedFrom: '2026-12-20', postedTo: '2026-12-20', limit: '1' };
  const posted = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', postedFilters);
  assert.deepEqual(posted.records.map(row => row.id), ['REC-1']);
  assert.equal(posted.filteredCount, 2);
  assert.deepEqual(posted.summary, report.summary);
  assert.equal(posted.filters.postedFrom, postedFilters.postedFrom);
  assert.equal(posted.filters.postedTo, postedFilters.postedTo);
  const postedNext = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { ...postedFilters, cursor: posted.nextCursor });
  assert.deepEqual(postedNext.records.map(row => row.id), ['REC-2']);
  assert.equal(postedNext.filteredCount, 2);
  assert.equal(postedNext.nextCursor, null);
  const datedSummary = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { ...postedFilters, filteredSummary: '1' });
  assert.deepEqual(datedSummary.filteredSummary, [
    { kind: 'RECEIPT', status: 'MATCHED', count: 1, amountMinor: '20' },
    { kind: 'RECEIPT', status: 'DIVERGENT', count: 1, amountMinor: '40' },
  ]);
  const amountSelection = { ...postedFilters, minAmountMinor: '40', maxAmountMinor: '40', filteredSummary: '1' };
  const exactAmount = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', amountSelection);
  assert.deepEqual(exactAmount.records.map(row => row.id), ['REC-2']);
  assert.equal(exactAmount.records[0].statement.amountMinor, '99');
  assert.equal(exactAmount.filters.maxAmountMinor, '40');
  assert.deepEqual(exactAmount.filteredSummary, [{ kind: 'RECEIPT', status: 'DIVERGENT', count: 1, amountMinor: '40' }]);
  assert.deepEqual(exactAmount.summary, report.summary);
  assert.deepEqual(exactAmount.issueSummary, first.issueSummary);
  const largeSelection = { ...filteredSelection, minAmountMinor: '9007199254740991', maxAmountMinor: '9007199254740991' };
  const largeFirst = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', largeSelection);
  const largeNext = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { ...largeSelection, cursor: largeFirst.nextCursor });
  assert.deepEqual(largeFirst.filteredSummary, largeNext.filteredSummary);
  assert.deepEqual(largeNext.records.map(row => row.id), ['REC-5']);
  assert.equal((await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { minAmountMinor: '9007199254740992' })).filteredCount, 0);
  for (const invalid of [{ minAmountMinor: '1\n' }, { maxAmountMinor: 20 }, { minAmountMinor: '20', maxAmountMinor: '10' }]) {
    await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', invalid),
      { code: 'INVALID_SALES_INVOICE_BANK_AMOUNT_RANGE' });
  }
  assert.deepEqual((await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { kind: 'REFUND', issue: 'CURRENCY_MISMATCH',
    filteredSummary: '1' })).filteredSummary, []);
  const after = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { postedFrom: '2026-12-21' });
  assert.deepEqual(after.records.map(row => row.id), ['REF-1']);
  assert.equal(after.filteredCount, 1);
  const before = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { postedTo: '2026-12-19' });
  assert.equal(before.filteredCount, 0);
  assert.deepEqual(before.records, []);
  order.receipts[0].occurredAt = '2026-12-19T21:00:00-03:00';
  order.receipts[3].occurredAt = '2026-12-20T23:59:59.999999Z';
  order.receipts[4].occurredAt = '2026-12-21T00:00:00Z';
  order.refunds[0].occurredAt = '2026-12-20T15:00:00Z';
  const occurredSelection = { occurredFrom: '2026-12-20', occurredTo: '2026-12-20', limit: '1', filteredSummary: '1' };
  const occurred = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', occurredSelection);
  assert.deepEqual(occurred.records.map(row => [row.id, row.occurredOn]), [['REC-1', '2026-12-20']]);
  assert.equal(occurred.filteredCount, 3);
  assert.deepEqual(occurred.summary, report.summary);
  const occurredNext = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', { ...occurredSelection, cursor: occurred.nextCursor });
  assert.deepEqual(occurredNext.records.map(row => [row.id, row.occurredOn, row.status, row.statement]),
    [['REC-4', '2026-12-20', 'UNMATCHED', null]]);
  assert.deepEqual(occurredNext.filteredSummary, occurred.filteredSummary);
  const combinedDates = await inspectSalesInvoiceBankCoverage(db, actor, order, 'FAT-1', {
    ...occurredSelection, postedFrom: '2026-12-21',
  });
  assert.deepEqual(combinedDates.records.map(row => [row.id, row.occurredOn, row.statement.postedOn]), [['REF-1', '2026-12-20', '2026-12-21']]);
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', { occurredFrom: '2026-02-29' }),
    { code: 'INVALID_SALES_INVOICE_BANK_OCCURRENCE_RANGE' });
  for (const invalid of [{ postedTo: '2026-02-29' }, { postedFrom: '2026-12-21', postedTo: '2026-12-20' }]) {
    await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', invalid),
      { code: 'INVALID_SALES_INVOICE_BANK_DATE_RANGE' });
  }
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-2', { cursor: first.nextCursor }),
    { code: 'INVALID_SALES_INVOICE_BANK_CURSOR' });
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', { issue: 'INVALID' }),
    { code: 'INVALID_SALES_INVOICE_BANK_FILTER' });
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', { limit: '101' }),
    { code: 'INVALID_SALES_INVOICE_BANK_LIMIT' });
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, actor, order, 'FAT-1', { filteredSummary: '0' }),
    { code: 'INVALID_SALES_INVOICE_BANK_FILTERED_SUMMARY' });
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, { ...actor, branchId: 'mg' }, order, 'FAT-1'), { code: 'SALES_ORDER_NOT_FOUND' });
  await assert.rejects(inspectSalesInvoiceBankCoverage(null, { ...actor, role: 'billing' }, order, 'FAT-1'), { code: 'SALES_INVOICE_BANK_ACCESS_DENIED' });
});
