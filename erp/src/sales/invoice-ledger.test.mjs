import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { postJournalDelta } from '../accounting/index.mjs';
import { transaction } from '../platform/store.mjs';
import { inspectSalesInvoiceLedger } from './invoice-ledger.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;

test('conferência contábil distingue partidas e origens no escopo da fatura', { skip: !url }, async t => {
  const schema = `erp_sale_invoice_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql']) {
      await client.query(await readFile(new URL(path, import.meta.url), 'utf8'));
    }
    await client.query(`INSERT INTO erp_company VALUES ('a','Empresa A'),('b','Empresa B');
      INSERT INTO erp_branch VALUES ('a','sp','São Paulo','BR-SP'),('a','mg','Minas Gerais','BR-MG'),('b','sp','Externa','BR-SP')`);
    await client.query(await readFile(new URL('../accounting/004-accounting.sql', import.meta.url), 'utf8'));
  });
  const actor = { companyId: 'a', branchId: 'sp', id: 'controller', role: 'controller' };
  const journalEntry = (id, kind, reference, amount) => ({
    id, kind, reference, currency: 'BRL', occurredAt: '2026-05-01T01:00:00.000Z',
    lines: [{ account: 'AR', debitMinor: amount, creditMinor: 0 }, { account: 'SALES', debitMinor: 0, creditMinor: amount }],
  });
  const invoice = journalEntry('J-1', 'INVOICE', 'FAT-1', Number.MAX_SAFE_INTEGER);
  const collection = journalEntry('J-2', 'COLLECTION', 'REC-1', 20);
  const refund = journalEntry('J-3', 'REFUND', 'REEMB-1', 15);
  const anotherInvoice = journalEntry('J-4', 'INVOICE', 'FAT-2', 200);
  const order = { id: randomUUID(), currency: 'BRL', invoices: [{ id: 'FAT-1', items: [] }, { id: 'FAT-2', items: [] }],
    receipts: [{ id: 'REC-1', invoiceId: 'FAT-1' }], returns: [{ id: 'DEV-1', invoiceId: 'FAT-1' }],
    refunds: [{ id: 'REEMB-1', invoiceId: 'FAT-1' }], journal: [invoice, collection, refund, anotherInvoice] };
  const post = (scope, entries) => transaction(db, client => postJournalDelta(client, scope, {
    module: 'sales', documentId: order.id, entries,
  }));
  const extra = journalEntry('J-9', 'INVOICE', 'FAT-1', 12);
  await post(actor, [invoice, journalEntry('J-2', 'COLLECTION', 'REC-1', 22), anotherInvoice, extra]);
  await post({ ...actor, branchId: 'mg' }, [refund]);
  await post({ ...actor, companyId: 'b' }, [refund]);

  const report = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1');
  assert.equal(report.status, 'DIVERGENT');
  assert.deepEqual(report.summary, { matched: 1, missing: 1, extra: 1, mismatched: 1 });
  assert.deepEqual(report.unmappedOrigins, [{ kind: 'RETURN', reference: 'DEV-1' }]);
  assert.deepEqual(report.entries.map(row => [row.sourceEntryId, row.status]), [
    ['J-1', 'MATCHED'], ['J-2', 'MISMATCH'], ['J-3', 'MISSING'], ['J-9', 'EXTRA'],
  ]);
  assert.equal(report.entries[0].ledger.period, '2026-04');
  assert.equal(report.entries[0].ledger.lines[0].debitMinor, '9007199254740991');
  assert.equal(report.entries[1].expected.lines[0].debitMinor, '20');
  assert.equal(report.entries[1].ledger.lines[0].debitMinor, '22');
  assert.equal(report.entries[2].ledger, null);
  assert.equal(report.entries[3].expected, null);
  const first = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { kind: 'INVOICE', limit: '1' });
  assert.deepEqual(first.entries, [report.entries[0]]);
  assert.equal(first.filteredCount, 2);
  assert.equal(first.nextCursor, 'J-1');
  const next = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { kind: 'INVOICE', cursor: first.nextCursor, limit: 1 });
  assert.deepEqual(next.entries, [report.entries[3]]);
  assert.equal(next.nextCursor, null);
  assert.equal(next.filteredCount, first.filteredCount);
  assert.deepEqual(next.summary, report.summary);
  assert.deepEqual(next.unmappedOrigins, report.unmappedOrigins);
  const amountQuery = { currency: 'BRL', minDebitMinor: '15', maxDebitMinor: '22', limit: '1' };
  const firstAmount = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', amountQuery);
  assert.deepEqual(firstAmount.entries, [report.entries[1]]);
  assert.equal(firstAmount.filteredCount, 2);
  assert.equal(firstAmount.filters.minDebitMinor, '15');
  const nextAmount = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { ...amountQuery, cursor: firstAmount.nextCursor });
  assert.deepEqual(nextAmount.entries, [report.entries[2]]);
  assert.equal(nextAmount.filters.maxDebitMinor, '22');
  assert.deepEqual(nextAmount.summary, report.summary);
  const exactDebit = { currency: 'BRL', minDebitMinor: '22', maxDebitMinor: '22' };
  assert.deepEqual((await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { ...exactDebit, evidenceSide: 'LEDGER' })).entries,
    [report.entries[1]]);
  assert.deepEqual((await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { ...exactDebit, evidenceSide: 'EXPECTED' })).entries, []);
  assert.deepEqual((await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { ...exactDebit, currency: 'USD' })).entries, []);
  assert.deepEqual((await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { currency: 'BRL',
    minDebitMinor: '9007199254740991', maxDebitMinor: '9007199254740991' })).entries, [report.entries[0]]);
  await assert.rejects(inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { ...amountQuery, cursor: 'J-1' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_CURSOR' });
  await assert.rejects(inspectSalesInvoiceLedger(null, actor, order, 'FAT-1', { minDebitMinor: '15' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_CURRENCY' });
  await assert.rejects(inspectSalesInvoiceLedger(null, actor, order, 'FAT-1', { ...amountQuery, maxDebitMinor: '10' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_DEBIT_RANGE' });
  const kindBreakdown = { kind: 'INVOICE', limit: '1', kindBreakdown: '1' };
  const byKind = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', kindBreakdown);
  assert.deepEqual(byKind.entries, first.entries);
  assert.equal(byKind.filteredCount, 2);
  assert.equal(byKind.filters.kindBreakdown, '1');
  assert.deepEqual(byKind.kindSummary, [
    { kind: 'INVOICE', matched: 1, missing: 0, extra: 1, mismatched: 0, unmapped: 0 },
    { kind: 'COLLECTION', matched: 0, missing: 0, extra: 0, mismatched: 1, unmapped: 0 },
    { kind: 'RETURN', matched: 0, missing: 0, extra: 0, mismatched: 0, unmapped: 1 },
    { kind: 'REFUND', matched: 0, missing: 1, extra: 0, mismatched: 0, unmapped: 0 },
  ]);
  const byKindNext = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { ...kindBreakdown, cursor: byKind.nextCursor });
  assert.deepEqual(byKindNext.entries, next.entries);
  assert.deepEqual(byKindNext.kindSummary, byKind.kindSummary);
  assert.deepEqual((await inspectSalesInvoiceLedger(db, actor, order, 'FAT-2', { kindBreakdown: '1' })).kindSummary.map(row =>
    [row.kind, row.matched, row.unmapped]), [['INVOICE', 1, 0], ['COLLECTION', 0, 0], ['RETURN', 0, 0], ['REFUND', 0, 0]]);
  const missing = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { entryStatus: 'MISSING' });
  assert.deepEqual(missing.entries, [report.entries[2]]);
  assert.ok(report.entries.every(row => !Object.hasOwn(row, 'mismatchFields')));
  const detailed = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { detail: '1' });
  assert.deepEqual(detailed.entries.map(row => row.mismatchFields), [[], ['lines'], [], []]);
  const byLine = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { lineDetail: '1' });
  assert.equal(byLine.lineDetail, '1');
  assert.deepEqual(byLine.summary, report.summary);
  assert.deepEqual(byLine.entries.map(row => row.lineDifferences.map(line => [line.number, line.status, line.fields])), [
    [], [[1, 'MISMATCH', ['debitMinor']], [2, 'MISMATCH', ['creditMinor']]],
    [[1, 'MISSING', undefined], [2, 'MISSING', undefined]], [[1, 'EXTRA', undefined], [2, 'EXTRA', undefined]],
  ]);
  assert.equal(byLine.entries[1].lineDifferences[0].expected.debitMinor, '20');
  assert.equal(byLine.entries[1].lineDifferences[0].ledger.debitMinor, '22');
  assert.equal(byLine.entries[2].lineDifferences[0].ledger, null);
  assert.equal(byLine.entries[3].lineDifferences[0].expected, null);
  const lineDrift = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { mismatchField: 'lines', limit: '1', detail: '1' });
  assert.deepEqual(lineDrift.entries, [detailed.entries[1]]);
  assert.deepEqual(lineDrift.summary, report.summary);
  assert.equal(lineDrift.filteredCount, 1);
  assert.equal(lineDrift.nextCursor, null);
  assert.deepEqual(lineDrift.filters, { entryStatus: null, kind: null, cursor: null, limit: 1, mismatchField: 'lines', detail: '1' });
  const currencyDrift = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { mismatchField: 'currency' });
  assert.deepEqual(currencyDrift.entries, []);
  assert.equal(currencyDrift.filteredCount, 0);
  const firstAccount = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { period: '2026-04', account: ' ar ', limit: '1' });
  assert.equal(firstAccount.filteredCount, 4);
  assert.equal(firstAccount.nextCursor, 'J-1');
  assert.deepEqual(firstAccount.summary, report.summary);
  assert.deepEqual(firstAccount.filters, { entryStatus: null, kind: null, cursor: null, limit: 1, period: '2026-04', account: 'AR' });
  const nextAccount = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { ...firstAccount.filters, cursor: firstAccount.nextCursor,
    entryStatus: undefined, kind: undefined });
  assert.deepEqual(nextAccount.entries, [report.entries[1]]);
  assert.equal(nextAccount.filteredCount, firstAccount.filteredCount);
  const splitEntry = journalEntry('J-20', 'INVOICE', 'FAT-1', 100);
  const splitOrder = { ...order, id: randomUUID(), journal: [splitEntry] };
  await transaction(db, client => postJournalDelta(client, actor, { module: 'sales', documentId: splitOrder.id,
    entries: [{ ...splitEntry, occurredAt: '2026-05-02T00:00:00.000Z',
      lines: [{ ...splitEntry.lines[0], account: 'CLEARING' }, { account: 'FEES', debitMinor: 20, creditMinor: 0 },
        { ...splitEntry.lines[1], creditMinor: 120 }] }] }));
  for (const [period, account, count] of [['2026-04', 'AR', 1], ['2026-05', 'CLEARING', 1], ['2026-04', 'CLEARING', 0]]) {
    const selection = await inspectSalesInvoiceLedger(db, actor, splitOrder, 'FAT-1', { period, account, detail: '1' });
    assert.equal(selection.filteredCount, count);
    assert.equal(selection.summary.mismatched, 1);
    if (count) assert.deepEqual(selection.entries[0].mismatchFields, ['period', 'occurredAt', 'lines']);
  }
  const expectedDate = { occurredFrom: '2026-05-01', occurredTo: '2026-05-01', evidenceSide: 'EXPECTED' };
  const ledgerDate = { occurredFrom: '2026-05-02', occurredTo: '2026-05-02', evidenceSide: 'LEDGER' };
  const expectedSide = await inspectSalesInvoiceLedger(db, actor, splitOrder, 'FAT-1', { ...expectedDate, period: '2026-04', account: 'ar' });
  assert.equal(expectedSide.filteredCount, 1);
  assert.equal(expectedSide.filters.evidenceSide, 'EXPECTED');
  assert.equal(expectedSide.filters.occurredTo, '2026-05-01');
  const ledgerSide = await inspectSalesInvoiceLedger(db, actor, splitOrder, 'FAT-1', { ...ledgerDate, period: '2026-05', account: 'CLEARING' });
  assert.deepEqual(ledgerSide.entries, expectedSide.entries);
  const ledgerAmount = { currency: 'BRL', minDebitMinor: '120', maxDebitMinor: '120' };
  assert.deepEqual((await inspectSalesInvoiceLedger(db, actor, splitOrder, 'FAT-1', { ...ledgerAmount, account: 'CLEARING' })).entries,
    ledgerSide.entries);
  assert.equal((await inspectSalesInvoiceLedger(db, actor, splitOrder, 'FAT-1', { ...ledgerAmount, account: 'AR' })).filteredCount, 0);
  for (const filters of [{ ...expectedDate, evidenceSide: 'LEDGER' }, { ...ledgerDate, account: 'AR' },
    { occurredTo: '2026-05-01', account: 'CLEARING' }]) {
    const selection = await inspectSalesInvoiceLedger(db, actor, splitOrder, 'FAT-1', filters);
    assert.equal(selection.filteredCount, 0);
    assert.deepEqual(selection.summary, expectedSide.summary);
  }
  const expectedOnly = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { evidenceSide: 'EXPECTED', limit: '2' });
  assert.equal(expectedOnly.filteredCount, 3);
  const expectedNext = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { evidenceSide: 'EXPECTED', cursor: expectedOnly.nextCursor });
  assert.deepEqual(expectedNext.entries, [report.entries[2]]);
  const ledgerOnly = await inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { evidenceSide: 'LEDGER', entryStatus: 'MISSING' });
  assert.equal(ledgerOnly.filteredCount, 0);
  await assert.rejects(inspectSalesInvoiceLedger(null, actor, order, 'FAT-1', { occurredFrom: '2026-02-30' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_OCCURRENCE_RANGE' });
  await assert.rejects(inspectSalesInvoiceLedger(null, actor, order, 'FAT-1', { evidenceSide: 'BOTH' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_EVIDENCE_SIDE' });
  await assert.rejects(inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { period: '2026-13' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_PERIOD' });
  await assert.rejects(inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { account: 'AR\0' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_ACCOUNT' });
  await assert.rejects(inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { mismatchField: 'unknown' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_MISMATCH_FIELD' });
  await assert.rejects(inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { detail: '0' }), { code: 'INVALID_SALES_INVOICE_LEDGER_DETAIL' });
  await assert.rejects(inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { lineDetail: '0' }), { code: 'INVALID_SALES_INVOICE_LEDGER_LINE_DETAIL' });
  await assert.rejects(inspectSalesInvoiceLedger(null, actor, order, 'FAT-1', { kindBreakdown: '0' }),
    { code: 'INVALID_SALES_INVOICE_LEDGER_KIND_BREAKDOWN' });
  await assert.rejects(inspectSalesInvoiceLedger(db, actor, order, 'FAT-1', { cursor: 'J-4' }), { code: 'INVALID_SALES_INVOICE_LEDGER_CURSOR' });
  assert.deepEqual((await inspectSalesInvoiceLedger(db, actor, order, 'FAT-2')).summary,
    { matched: 1, missing: 0, extra: 0, mismatched: 0 });
  await assert.rejects(inspectSalesInvoiceLedger(db, { ...actor, role: 'treasury' }, order, 'FAT-1'),
    { code: 'SALES_INVOICE_LEDGER_ACCESS_DENIED' });
});
