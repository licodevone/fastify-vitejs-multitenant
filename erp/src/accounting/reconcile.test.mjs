import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate, transaction } from '../platform/store.mjs';
import { postJournalDelta } from './index.mjs';
import { exportLedgerReconciliation, reconcileLedger } from './reconcile.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const actor = { id: 'controller', companyId: 'horizonte', branchId: 'horizonte-sp', role: 'controller' };

function entry(id, lines = [{ account: 'A', debitMinor: 20, creditMinor: 0 }, { account: 'B', debitMinor: 0, creditMinor: 20 }]) {
  return { id, currency: 'BRL', sourceType: 'receipt', sourceId: 'rec-1', occurredAt: '2026-05-01T01:00:00.000Z', lines };
}

test('reconciliação valida perfil e período antes de consultar o banco', async () => {
  await assert.rejects(reconcileLedger(null, { ...actor, role: 'requester' }, { period: '2026-04' }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(reconcileLedger(null, actor, { period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(exportLedgerReconciliation(null, { ...actor, role: 'requester' }, { period: '2026-04' }),
    { code: 'ACCOUNTING_ACCESS_DENIED' });
  await assert.rejects(exportLedgerReconciliation(null, actor, { period: '2026-13' }), { code: 'INVALID_ACCOUNTING_PERIOD' });
  await assert.rejects(reconcileLedger(null, actor, { period: '2026-04', status: 'UNKNOWN' }),
    { code: 'INVALID_LEDGER_DIFFERENCE_STATUS' });
});

test('reconcilia os dois módulos e aponta registros ausentes, órfãos e divergentes por filial', { skip: !testUrl }, async t => {
  const schema = `erp_rec_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);

  async function seed({ source = [], posted = [], assignee = actor, module = 'purchase' }) {
    const documentId = randomUUID();
    await transaction(db, async client => {
      const table = module === 'purchase' ? 'erp_purchase' : 'erp_sales_order';
      await client.query(`INSERT INTO ${table} (id, company_id, branch_id, snapshot) VALUES ($1,$2,$3,$4)`,
        [documentId, assignee.companyId, assignee.branchId, { journal: source }]);
      await postJournalDelta(client, assignee, { module, documentId, entries: posted });
    });
    return documentId;
  }

  const match = entry('J-MATCH');
  const sale = { ...entry('J-SALE'), sourceType: undefined, sourceId: undefined, kind: 'invoice', reference: 'INV-1' };
  await seed({ source: [match], posted: [match] });
  await seed({ source: [sale], posted: [sale], module: 'sales' });
  const initial = await reconcileLedger(db, actor, { period: '2026-04' });
  assert.equal(initial.balanced, true);
  assert.deepEqual(initial.summary, { sourceEntries: 2, ledgerEntries: 2, matched: 2, missing: 0, extra: 0, mismatched: 0 });
  assert.deepEqual(initial.differences, []);
  assert.deepEqual(await exportLedgerReconciliation(db, actor, { period: '2026-04' }), { schemaVersion: 1, ...initial });

  const missing = await seed({ source: [entry('J-MISSING')] });
  const extra = await seed({ posted: [entry('J-EXTRA')] });
  const driftSource = entry('J-DRIFT', [
    { account: 'A', debitMinor: 30, creditMinor: 0 },
    { account: 'B', debitMinor: 0, creditMinor: 20 },
    { account: 'C', debitMinor: 0, creditMinor: '9007199254741001' },
  ]);
  const drift = await seed({ source: [driftSource], posted: [entry('J-DRIFT')] });
  await db.query(
    `INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
     SELECT id, 4, 'D', 1, 0 FROM erp_ledger_entry WHERE document_id = $1`, [drift],
  );
  const period = await seed({ source: [entry('J-PERIOD')], posted: [
    { ...entry('J-PERIOD'), occurredAt: '2026-05-01T12:00:00.000Z' },
  ] });
  await seed({ source: [entry('J-PRIVATE')], assignee: { ...actor, branchId: 'horizonte-mg' } });
  await seed({ source: [entry('J-OTHER')], assignee: { ...actor, companyId: 'vertice', branchId: 'vertice-pr' } });

  const reported = await reconcileLedger(db, actor, { period: '2026-04' });
  assert.equal(reported.balanced, false);
  assert.equal(reported.truncated, false);
  assert.deepEqual(reported.summary, { sourceEntries: 5, ledgerEntries: 5, matched: 2, missing: 1, extra: 1, mismatched: 2 });
  const diffs = new Map(reported.differences.map(item => [item.documentId, item]));
  assert.equal(diffs.get(missing).status, 'MISSING');
  assert.equal(diffs.get(extra).status, 'EXTRA');
  assert.deepEqual(diffs.get(period).fields, ['period', 'occurredAt']);
  assert.deepEqual(diffs.get(period).fieldDifferences, [
    { field: 'period', source: '2026-04', ledger: '2026-05' },
    { field: 'occurredAt', source: '2026-05-01T01:00:00.000000Z', ledger: '2026-05-01T12:00:00.000000Z' },
  ]);
  assert.deepEqual(diffs.get(period).lineDifferences, []);
  assert.deepEqual(diffs.get(drift).fields, ['lines']);
  assert.deepEqual(diffs.get(drift).fieldDifferences, []);
  assert.deepEqual(diffs.get(drift).lineDifferences, [
    { number: 1, status: 'MISMATCH', fields: ['debitMinor'],
      source: { account: 'A', currency: 'BRL', debitMinor: '30', creditMinor: '0' },
      ledger: { account: 'A', currency: 'BRL', debitMinor: '20', creditMinor: '0' } },
    { number: 3, status: 'MISSING', fields: [],
      source: { account: 'C', currency: 'BRL', debitMinor: '0', creditMinor: '9007199254741001' }, ledger: null },
    { number: 4, status: 'EXTRA', fields: [],
      source: null, ledger: { account: 'D', currency: 'BRL', debitMinor: '1', creditMinor: '0' } },
  ]);
  assert.equal((await reconcileLedger(db, { ...actor, branchId: 'horizonte-mg' }, { period: '2026-04' })).summary.missing, 1);
  const following = await reconcileLedger(db, actor, { period: '2026-05' });
  assert.equal(following.summary.extra, 1);
  assert.equal(following.differences[0].documentId, period);

  assert.deepEqual(await exportLedgerReconciliation(db, actor, { period: '2026-04' }), { schemaVersion: 1, ...reported });
  await seed({ source: Array.from({ length: 101 }, (_, index) => entry(`J-LIMITE-${index}`)) });
  const limited = await reconcileLedger(db, actor, { period: '2026-04' });
  const exported = await exportLedgerReconciliation(db, actor, { period: '2026-04' });
  assert.deepEqual(exported, { schemaVersion: 1, ...limited });
  assert.equal(exported.differences.length, 100);
  assert.equal(exported.summary.missing, 102);
  assert.equal(exported.truncated, true);
  const purchaseMissing = await reconcileLedger(db, actor,
    { period: '2026-04', module: ' PURCHASE ', status: 'MISSING', offset: 100, includeModuleSummary: true, includeAmountSummary: true });
  assert.deepEqual(purchaseMissing.summary, limited.summary);
  assert.equal(purchaseMissing.filteredCount, 102);
  assert.equal(purchaseMissing.differences.length, 2);
  assert.ok(purchaseMissing.differences.every(item => item.module === 'purchase' && item.status === 'MISSING'));
  assert.deepEqual(purchaseMissing.moduleSummary, [{ module: 'purchase', missing: 102, extra: 0, mismatched: 0 }]);
  assert.deepEqual(purchaseMissing.amountSummary, [{ currency: 'BRL', sourceDebitMinor: '2040', sourceCreditMinor: '2040',
    ledgerDebitMinor: '0', ledgerCreditMinor: '0', incompleteSourceLines: '0', incompleteLedgerLines: '0' }]);
  const emptyModule = await reconcileLedger(db, actor, { period: '2026-04', module: 'none', includeModuleSummary: true });
  assert.equal(emptyModule.filteredCount, 0);
  assert.deepEqual(emptyModule.moduleSummary, []);
  await assert.rejects(reconcileLedger(null, actor, { period: '2026-04', module: 'x%' }),
    { code: 'INVALID_LEDGER_DIFFERENCE_MODULE' });
  const mismatches = await reconcileLedger(db, actor, { period: '2026-04', status: 'MISMATCH' });
  assert.deepEqual(mismatches.summary, limited.summary);
  assert.equal(mismatches.filteredCount, 2);
  assert.equal(mismatches.truncated, false);
  assert.deepEqual(mismatches.differences, reported.differences.filter(item => item.status === 'MISMATCH'));
  const periodMismatch = await reconcileLedger(db, actor, { period: '2026-04', mismatchField: 'period', includeModuleSummary: true });
  assert.deepEqual(periodMismatch.summary, limited.summary);
  assert.equal(periodMismatch.filteredCount, 1);
  assert.deepEqual(periodMismatch.differences, [diffs.get(period)]);
  assert.deepEqual(periodMismatch.moduleSummary, [{ module: 'purchase', missing: 0, extra: 0, mismatched: 1 }]);
  const fieldSummary = [{ field: 'lines', count: '1' }, { field: 'occurredAt', count: '1' }, { field: 'period', count: '1' }];
  const fieldsOnEmptyPage = await reconcileLedger(db, actor,
    { period: '2026-04', mismatchField: 'period', offset: 1, includeFieldSummary: true });
  assert.deepEqual(fieldsOnEmptyPage.differences, []);
  assert.equal(fieldsOnEmptyPage.filteredCount, 1);
  assert.deepEqual(fieldsOnEmptyPage.fieldSummary, fieldSummary);
  assert.deepEqual((await reconcileLedger(db, actor,
    { period: '2026-04', account: 'D', includeFieldSummary: true })).fieldSummary, [fieldSummary[0]]);
  assert.deepEqual((await reconcileLedger(db, actor,
    { period: '2026-04', status: 'MISSING', includeFieldSummary: true })).fieldSummary, []);
  const lineMismatch = await reconcileLedger(db, actor, { period: '2026-04', mismatchField: 'lines', account: 'D' });
  assert.deepEqual(lineMismatch.differences, [diffs.get(drift)]);
  assert.equal((await reconcileLedger(db, actor, { period: '2026-04', mismatchField: 'lines', status: 'MISSING' })).filteredCount, 0);
  await assert.rejects(reconcileLedger(null, actor, { period: '2026-04', mismatchField: 'unknown' }),
    { code: 'INVALID_LEDGER_MISMATCH_FIELD' });
  const selected = await reconcileLedger(db, actor, { period: '2026-04', account: ' c ', currency: 'brl' });
  assert.deepEqual(selected.summary, limited.summary);
  assert.equal(selected.filteredCount, 1);
  assert.deepEqual(selected.differences, [diffs.get(drift)]);
  const driftAmounts = await reconcileLedger(db, actor, { period: '2026-04', documentId: drift, includeAmountSummary: true });
  assert.deepEqual(driftAmounts.amountSummary, [{ currency: 'BRL', sourceDebitMinor: '30', sourceCreditMinor: '9007199254741021',
    ledgerDebitMinor: '21', ledgerCreditMinor: '20', incompleteSourceLines: '0', incompleteLedgerLines: '0' }]);
  const driftByAccount = await reconcileLedger(db, actor, { period: '2026-04', documentId: drift,
    account: 'C', includeAccountSummary: true, offset: 100 });
  assert.deepEqual(driftByAccount.differences, []);
  assert.deepEqual(driftByAccount.accountSummary.map(row =>
    [row.account, row.currency, row.sourceDebitMinor, row.sourceCreditMinor, row.ledgerDebitMinor, row.ledgerCreditMinor]), [
    ['A', 'BRL', '30', '0', '20', '0'], ['B', 'BRL', '0', '20', '0', '20'],
    ['C', 'BRL', '0', '9007199254741001', '0', '0'], ['D', 'BRL', '0', '0', '1', '0'],
  ]);
  const postedOnly = await reconcileLedger(db, actor, { period: '2026-04', account: 'D' });
  assert.deepEqual(postedOnly.differences, [diffs.get(drift)]);
  const crossed = await seed({ source: [entry('J-CROSS', [
    { account: 'C', debitMinor: 20, creditMinor: 0 }, { account: 'B', debitMinor: 0, creditMinor: 20 },
  ])], posted: [{ ...entry('J-CROSS'), currency: 'EUR', occurredAt: '2026-05-02T00:00:00.000Z' }] });
  assert.deepEqual((await reconcileLedger(db, actor, { period: '2026-04', documentId: crossed, account: 'C', currency: 'EUR' })).differences, []);
  assert.equal((await reconcileLedger(db, actor, { period: '2026-04', documentId: crossed, account: 'A', currency: 'EUR' })).filteredCount, 1);
  const onlySourceDay = { period: '2026-04', documentId: crossed, occurredFrom: '2026-05-01', occurredTo: '2026-05-01' };
  const datedSource = await reconcileLedger(db, actor, { ...onlySourceDay, account: 'C', currency: 'BRL' });
  assert.equal(datedSource.filteredCount, 1);
  assert.deepEqual(datedSource.occurrenceWindow, { fromUtc: '2026-05-01', toUtc: '2026-05-01' });
  assert.equal((await reconcileLedger(db, actor, { ...onlySourceDay, account: 'A', currency: 'EUR' })).filteredCount, 0);
  const onlyLedgerDay = { ...onlySourceDay, occurredFrom: '2026-05-02', occurredTo: '2026-05-02', account: 'A', currency: 'EUR' };
  const datedLedger = await reconcileLedger(db, actor, onlyLedgerDay);
  assert.deepEqual(datedLedger.differences, datedSource.differences);
  assert.deepEqual(await exportLedgerReconciliation(db, actor, onlyLedgerDay), { schemaVersion: 1, ...datedLedger });
  const outOfWindow = await reconcileLedger(db, actor, { period: '2026-04', occurredTo: '2026-04-30' });
  assert.deepEqual(outOfWindow.differences, []);
  assert.equal(outOfWindow.balanced, false);
  await assert.rejects(reconcileLedger(null, actor, { ...onlySourceDay, occurredTo: '2026-04-30' }),
    { code: 'INVALID_LEDGER_DIFFERENCE_OCCURRENCE_RANGE' });
  const crossedAmounts = await reconcileLedger(db, actor, { period: '2026-04', documentId: crossed,
    includeAmountSummary: true, includeAccountSummary: true });
  assert.deepEqual(crossedAmounts.amountSummary, [
    { currency: 'BRL', sourceDebitMinor: '20', sourceCreditMinor: '20', ledgerDebitMinor: '0', ledgerCreditMinor: '0',
      incompleteSourceLines: '0', incompleteLedgerLines: '0' },
    { currency: 'EUR', sourceDebitMinor: '0', sourceCreditMinor: '0', ledgerDebitMinor: '20', ledgerCreditMinor: '20',
      incompleteSourceLines: '0', incompleteLedgerLines: '0' },
  ]);
  assert.deepEqual(crossedAmounts.accountSummary.map(row => [row.currency, row.account]), [
    ['BRL', 'B'], ['BRL', 'C'], ['EUR', 'A'], ['EUR', 'B'],
  ]);
  const incomplete = await seed({ source: [entry('J-INCOMPLETE', [{ account: 'A', debitMinor: 'invalid', creditMinor: 12 }])] });
  const incompleteAmounts = await reconcileLedger(db, actor, { period: '2026-04', documentId: incomplete,
    includeAmountSummary: true, includeAccountSummary: true });
  assert.deepEqual(incompleteAmounts.amountSummary, [{ currency: 'BRL', sourceDebitMinor: '0', sourceCreditMinor: '12',
    ledgerDebitMinor: '0', ledgerCreditMinor: '0', incompleteSourceLines: '1', incompleteLedgerLines: '0' }]);
  assert.deepEqual(incompleteAmounts.accountSummary, [{ ...incompleteAmounts.amountSummary[0], account: 'A' }]);
  await assert.rejects(reconcileLedger(null, actor, { period: '2026-04', currency: 'EURO' }), { code: 'INVALID_LEDGER_DIFFERENCE_ACCOUNT_FILTER' });
});
